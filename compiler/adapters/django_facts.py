"""Static Django model/manager facts. No application imports, registry or connection."""
import ast
from collections import Counter
from facts_python import dotted

# All other manager/instance operations require review. In particular raw SQL,
# reflection and custom QuerySet methods are never inferred to be reads.
ORM_NAMES = {'django.db': {'models', 'transaction'},
             'django.db.models': {'Model', 'F', 'Q', 'Count', 'Sum', 'Max', 'Min', 'Avg',
                                  'Exists', 'OuterRef', 'Prefetch', 'Value'}}
CHAINS = {'all', 'none', 'filter', 'exclude', 'order_by', 'distinct', 'select_for_update',
          'select_related', 'prefetch_related', 'only', 'defer', 'annotate', 'using',
          'alias', 'reverse', 'values', 'values_list'}
READS = {'aggregate', 'count', 'exists', 'contains', 'explain'}
ROWS = {'get', 'first', 'last', 'earliest', 'latest'}
WRITES = {'update', 'delete', 'create', 'get_or_create', 'update_or_create', 'bulk_create', 'bulk_update'}
INSTANCE = {'save', 'save_base', 'delete'}
ASYNC = {'a' + name: name for name in (READS | ROWS | WRITES | INSTANCE)}


def model_declaration(scope, node, shadowed):
    if shadowed or not isinstance(node, ast.ClassDef):
        return False
    for base in node.bases:
        name = dotted(base)
        if name and scope.lookup(name) == ('import', ['django.db.models.Model']):
            return True
    return False


class Managers:
    def __init__(self, models, parents, graph, at):
        self.models = models
        self.parents = parents
        self.graph = graph
        self.at = at
        self.handles = {}
        self.counts = {}

    def assign(self, scope, value, stmt, key, kind):
        if stmt not in scope.direct or getattr(stmt, 'value', None) is not value:
            return False
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
            target = stmt.targets[0]
        elif isinstance(stmt, ast.AnnAssign):
            target = stmt.target
        else:
            return False
        if kind == 'created-pair':
            if not isinstance(target, (ast.List, ast.Tuple)) or len(target.elts) != 2:
                return False
            target, kind = target.elts[0], 'row'
        if (not isinstance(target, ast.Name) or target.id in scope.parameters or
                len(scope.names[target.id]) != 1):
            return False
        if scope not in self.counts:
            self.counts[scope] = Counter(n.id for s in scope.statements for n in ast.walk(s)
                                         if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)))
        if self.counts[scope][target.id] != 1:
            return False
        # A module-level handle could escape through an import or re-export.
        if not scope.parent:
            return False
        self.handles[scope, target.id] = (key, kind)
        return True

    def parameters(self, scope, node, project, problem):
        """Only simple annotated local rows have a definite model identity."""
        if not self.models:
            return
        for name in sorted(scope.parameters):
            for origin, type_name in sorted(scope.names[name]):
                if origin != 'type':
                    continue
                source, paths = scope.parent.lookup(type_name)
                if source not in ('local', 'import'):
                    continue
                targets = {s for p in paths for s in project.targets(p)}
                if not targets.intersection(self.models):
                    continue
                if len(targets) != 1 or len(scope.names[name]) != 1:
                    problem(scope.src, node, 'Ambiguous Django row parameter '+name)
                    continue
                self.handles[scope, name] = (next(iter(targets)), 'row')

    def use(self, scope, caller, node, key):
        if not self.models:
            return False
        if key in self.models:
            kind = 'class'
        elif isinstance(node, ast.Name):
            if not isinstance(node.ctx, ast.Load):
                return False
            cur = scope
            while cur and node.id not in cur.names:
                cur = cur.parent
            if not cur:
                return False
            handle = self.handles.get((cur, node.id))
            if handle:
                key, kind = handle
            else:
                origin, keys = cur.lookup(node.id)
                if origin != 'self' or len(keys) != 1 or keys[0] not in self.models:
                    return False
                key, kind = keys[0], 'row'
        else:
            return False
        src = scope.src
        parents = self.parents

        def emit(operation, method, where):
            site = self.at(src, where)
            # A chained update can start several lines after the manager.
            if isinstance(where, ast.Attribute) and where.attr.isascii() and 'proof' not in site:
                line = where.end_lineno
                prefix = src.lines[line-1][:where.end_col_offset-len(where.attr)]
                site.update(line=line, end=line, column=len(prefix.decode().encode('utf-16-le'))//2+1)
            self.graph['accesses'].append(dict(**site, binding=key.replace('::', '#'), kind=operation,
                                               method=method, **{'from':caller}))
            return True

        x = node
        parent = parents.get(x)
        if kind == 'class':
            # Type hints alone are not database access.
            hint = x
            while isinstance(parents.get(hint), (ast.Subscript, ast.BinOp, ast.Tuple)):
                hint = parents[hint]
            outer = parents.get(hint)
            if hint in (getattr(outer, 'annotation', None), getattr(outer, 'returns', None)):
                return True
            if isinstance(parent, ast.Attribute) and parent.value is x and parent.attr == 'objects':
                kind, x = 'manager', parent
            elif isinstance(parent, ast.Call) and parent.func is x:
                kind, x = 'row', parent
            elif isinstance(parent, ast.Attribute) and parent.attr in ('DoesNotExist', 'MultipleObjectsReturned'):
                return True
            else:
                return emit('unknown', 'model reference', node)
        created = False
        while True:
            p = parents.get(x)
            if isinstance(p, ast.Await):
                x = p
                continue
            if kind == 'created-pair':
                if isinstance(p, ast.Subscript) and isinstance(p.slice, ast.Constant) and p.slice.value == 0:
                    kind, x = 'row', p
                    continue
                if isinstance(p, ast.Expr) or self.assign(scope, x, p, key, kind):
                    return True
                return emit('unknown', 'escaped '+kind, x)
            if isinstance(p, ast.Attribute) and p.value is x:
                call = parents.get(p)
                name = ASYNC.get(p.attr, p.attr)
                if not isinstance(call, ast.Call) or call.func is not p:
                    if kind == 'row' and not p.attr.startswith('_') and name not in INSTANCE:
                        if isinstance(call, (ast.Call, ast.Attribute, ast.Subscript)) and getattr(call, 'value', None) is p:
                            return emit('unknown', p.attr, p)
                        return emit('read' if isinstance(p.ctx, ast.Load) else 'write', p.attr, p)
                    return emit('unknown', p.attr, p)
                if kind == 'row':
                    return emit('write' if name in INSTANCE else 'unknown', p.attr, p)
                if kind == 'manager' and name == 'delete':
                    # Django deliberately exposes delete only on QuerySet.
                    return emit('unknown', p.attr, p)
                if name in WRITES:
                    emit('write', p.attr, p)
                    # The returned instance still carries write authority.
                    if name in ('create', 'update_or_create', 'get_or_create'):
                        kind = 'row' if name == 'create' else 'created-pair'
                        x, created = call, True
                        continue
                    if name == 'bulk_create' and not isinstance(parents.get(call), ast.Expr):
                        return emit('unknown', 'escaped created rows', call)
                    return True
                if name in READS:
                    return emit('read', p.attr, p)
                if name in ROWS:
                    kind, x = 'row', call
                    continue
                if name in CHAINS:
                    kind, x = 'query', call
                    continue
                return emit('unknown', p.attr, p)
            if self.assign(scope, x, p, key, kind):
                return True
            if isinstance(p, ast.Expr) and created:
                return True
            if isinstance(p, ast.Expr) and kind == 'query':
                return emit('read', 'query', x)
            return emit('unknown', 'escaped '+kind, x)
