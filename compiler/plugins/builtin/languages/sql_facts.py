"""Static SQLite syntax. Never connect, prepare, load extensions, or execute source SQL."""
import logging
import re
import sqlglot
from sqlglot import exp
from sqlglot.errors import SqlglotError
from graph import Graph, structural_digest

logging.getLogger('sqlglot').setLevel(logging.ERROR)
DML = (exp.Update, exp.Insert, exp.Delete)
LIMIT = 262144


class Unsupported(ValueError):
    pass


def positional_parameters(sql):
    # SQLite ?NNN is one bind slot. SQLGlot tokenizes it as '?' followed
    # by a number. Mask the index without changing offsets, comments or
    # literals. Never mask a template's own unverified parameter slots.
    if not re.search(r'\?[0-9]', sql):
        return sql
    tokens = sqlglot.tokenize(sql, read='sqlite')
    chars = list(sql)
    for mark, number in zip(tokens, tokens[1:]):
        if (mark.token_type.name == 'PLACEHOLDER' and mark.text == '?' and
                number.token_type.name == 'NUMBER' and number.start == mark.end + 1):
            if (not re.fullmatch('[0-9]{1,5}', number.text) or
                    not 1 <= int(number.text) <= 32766):
                raise Unsupported('Unsupported SQLite bind index')
            chars[number.start:number.end + 1] = ' ' * len(number.text)
    return ''.join(chars)


def parse(sql, *, numbered=False):
    if not sql.strip() or len(sql) > LIMIT:
        raise Unsupported('Empty or oversized SQL statement')
    try:
        if numbered:
            sql = positional_parameters(sql)
        statements = [s for s in sqlglot.parse(sql, read='sqlite')
                      if s is not None and not isinstance(s,exp.Semicolon)]
    except (SqlglotError, RecursionError, ValueError, OverflowError) as e:
        raise Unsupported('Invalid or unsupported SQL syntax') from e
    if not statements:
        raise Unsupported('Missing SQLite statement')
    return statements


def table_name(table):
    if (not isinstance(table, exp.Table) or not isinstance(table.this, exp.Identifier)
            or table.catalog or table.db.lower() not in ('', 'main') or not table.name.isidentifier()):
        raise Unsupported('Unsupported SQLite table or attached database')
    return table.name


def use_facts(statement):
    # A transaction wrapper doesn't change whether DML was attempted.
    # Don't discard an UPDATE merely because a later statement rolls it back.
    if isinstance(statement,exp.Transaction) and not statement.args.get('modes') and (
            statement.this in (None,'DEFERRED','IMMEDIATE','EXCLUSIVE')):
        return []
    if (isinstance(statement,exp.Commit) and not statement.args.get('chain') or
            isinstance(statement,exp.Rollback) and not statement.args.get('savepoint')):
        return []
    if not isinstance(statement, (*DML, exp.Select, exp.Union, exp.Intersect, exp.Except)):
        raise Unsupported('Unmodeled SQLite operation '+statement.key)
    # A WITH binding can hide a physical table. Reject CTEs, unknown UDFs,
    # extension loading and nested side effects before producing any facts.
    if any(not s.expressions for s in statement.find_all(exp.Select,exp.Update)):
        raise Unsupported('Incomplete SQLite statement')
    if statement.find(exp.CTE, exp.Anonymous, exp.Command) or any(
            node is not statement for node in statement.find_all(*DML)):
        raise Unsupported('Indirect or compound SQLite operation')
    write = None
    if isinstance(statement,DML):
        write = statement.this
        if isinstance(write,exp.Schema):
            write = write.this
        table_name(write)
    result = []
    for table in statement.find_all(exp.Table):
        result.append((table, dict(table=table_name(table), kind='write' if table is write else 'read',
                                  method=statement.key.upper() if table is write else 'SELECT')))
    if write and not any(table is write for table, _ in result):
        raise Unsupported('Missing write target')
    return result


def references(statement):
    if statement.find(exp.Command):
        raise Unsupported('Unmodeled SQLite command')
    # A SELECT from a CTE called "stock" is not evidence of real storage.
    # Ask SQLGlot for query scopes only when the statement declares CTEs.
    derived = set()
    if statement.find(exp.CTE):
        from sqlglot.optimizer.scope import Scope, traverse_scope
        try:
            for scope in traverse_scope(statement):
                for table in scope.tables:
                    if (not table.db and table.name in scope.cte_sources and
                            isinstance(scope.sources.get(table.alias_or_name), Scope)):
                        derived.add(id(table))
        except (SqlglotError, RecursionError, ValueError, KeyError) as error:
            raise Unsupported('Unverified SQLite scope') from error
    for table in statement.find_all(exp.Table):
        if id(table) not in derived:
            yield table_name(table)


def queries(batch):
    rows = []
    for request in batch:
        try:
            statements = parse(request['sql'], numbered='templateParameters' not in request)
            if request.get('referencesOnly'):
                # This is an opaque client. Even a syntactically definite DML
                # statement cannot establish its connection or execution.
                rows.append(dict(names=sorted({name for s in statements for name in references(s)})))
                continue
            if not request['multi'] and len(statements) != 1:
                raise Unsupported('Expected one prepared SQLite statement')
            if 'templateParameters' in request:
                # A value in quotes or a comment is not a bind slot.
                params = list(statements[0].find_all(exp.Placeholder))
                if (len(params) != request['templateParameters'] or any(p.this for p in params)
                        or statements[0].find(exp.Parameter)):
                    raise Unsupported('Unverified SQLite template parameter positions')
            rows.append(dict(uses=[fact for s in statements for _, fact in use_facts(s)]))
        except Unsupported as e:
            rows.append(dict(problem=str(e)))
    return rows


def extract(files):
    graph = Graph(files, 'sqlglot@'+sqlglot.__version__+'/sqlite')
    graph.data['tables'] = []
    for file, sql in files.items():
        def site(table):
            meta = table.this.meta
            if 'start' not in meta or 'end' not in meta:
                raise Unsupported('Missing SQL table position')
            return graph.loc(file,len(sql[:meta['start']].encode()),len(sql[:meta['end']+1].encode()))
        try:
            statements = parse(sql)
        except Unsupported as e:
            graph.problem(graph.loc(file,0),str(e))
            continue
        def structure(items):
            return structural_digest(repr({k: v for k, v in row.items() if k not in ('m', 'o')}).encode()
                                     for item in items for row in item.dump())

        graph.data['scopes'][file][file+'#<module>'] = structure(statements)
        for stmt in statements:
            try:
                if isinstance(stmt,exp.Create) and stmt.kind == 'TABLE':
                    if (not isinstance(stmt.this,exp.Schema) or not stmt.this.expressions or
                            stmt.expression or stmt.args.get('replace') or
                            stmt.find(exp.TemporaryProperty, exp.Anonymous, exp.Reference, exp.Select)):
                        raise Unsupported('Unsupported table definition')
                    table = stmt.this.this
                    name = table_name(table)
                    target = graph.symbol(site(table),name,'state',storage='sql-table')
                    if target:
                        graph.data['scopes'][file][target] = structure([stmt])
                    continue
                for table, fact in use_facts(stmt):
                    graph.add('tables',site(table),**fact,**{'from':file+'#<module>'})
            except Unsupported as e:
                tok = next((t for t in stmt.find_all(exp.Identifier) if 'start' in t.meta),None)
                offset = len(sql[:tok.meta['start']].encode()) if tok else 0
                graph.problem(graph.loc(file,offset),str(e))
    return graph.data


def parse_files(data, _):
    by_file = {}
    for file, text in data['files'].items():
        result = extract({file: text})
        item = dict(engine=result['engine'], symbols=result['symbols'], exports=result['exports'],
                    anchors=[], providers=[], consumers=[], parseErrors=[], uncertainties=[])
        if result['scopes'][file]:
            item['syntax'] = dict(scopes=result['scopes'][file])
        for decl in item['symbols']:
            item['providers'].append(dict(**decl, key='sql:'+decl['name'].lower()))
            item['anchors'].append({**decl, 'kind':'decl-anchor', 'from':file+'#<module>', 'symbolId':decl['id']})
        for use in result['tables']:
            item['consumers'].append(dict(**use, key='sql:'+use['table'].lower(), resourceName=use['table']))
        for row in result['problems']:
            message = row.pop('message')
            if message.startswith(('Invalid or unsupported SQL syntax','Missing SQLite statement')):
                item['parseErrors'].append(dict(site=row, code='SYNTAX', message=message))
            else:
                item['uncertainties'].append(dict(site=row, kind='dynamic-query',
                    subject=dict(kind='resource',effectBound='unknown-effect'),
                    reason=dict(code='UNSUPPORTED_SQL',summary=message),
                    evidence=dict(candidates=[],candidateSetClosed=False)))
        by_file[file] = item
    return dict(byFile=by_file)
