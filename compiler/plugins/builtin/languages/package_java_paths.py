"""Preserve a proven Java file operand at the boundary of a static helper."""
from collections import defaultdict

from package_types import modifiers
from syntax import field, text


def final_fields(index):
    for owner, declarations in index.types.items():
        if len(declarations) != 1:
            continue
        body = declarations[0][3]
        if not body:
            continue
        for decl in body.named_children:
            if decl.type != 'field_declaration' or 'final' not in modifiers(decl):
                continue
            for var in decl.children_by_field_name('declarator'):
                target = index.members[owner].get(text(field(var, 'name')))
                if target:
                    yield target


def path_value(g, target, root, allocation):
    # A computed sibling has no declared field. Its path is a lexical
    # value at this allocation, not a reference to the parent directory.
    # Only a later I/O operation may project a resource from that value.
    site = g.loc(g.ids[target]['file'], allocation.start_byte, allocation.end_byte)
    name = target.partition('#')[2]+'.<path>'
    identity = g.symbol(site, name, 'value', False, node=allocation)
    if identity:
        g.depend(identity, target)
        g.depend(identity, root)
        return dict(symbol=identity, declared=True)


def factory_inputs(g, projected):
    # The original result edge carried the factory's lexical dependencies,
    # including a field used to compose the name or a formatter it calls.
    # Preserve these immediate inputs when the operand becomes a symbol.
    inputs = {target: set(g.data['dependencies'].get(target, ())) for target in projected}
    for table in ('calls', 'accesses', 'references'):
        for row in g.data[table]:
            if row['from'] in inputs:
                inputs[row['from']].add(row.get('to') or row.get('binding'))
    for row in g.data.get('flow', ()):
        if row['from'] in inputs and (source := row['value'].get('symbol')):
            inputs[row['from']].add(source)
    return inputs


def project_paths(g, index):
    # Wait for the declaration's own scope to resolve its root. A caller
    # can have different imports, type parameters and same-named fields.
    fixed = {target: spec for target, (_, spec) in index.factories.items() if spec and spec.allocation}
    if not fixed:
        return
    roots = set(final_fields(index))
    rows = g.data.get('flow', ())
    results = defaultdict(list)
    for row in rows:
        if row['kind'] == 'result' and row['from'] in fixed:
            results[row['from']].append(row)
    projected = {}
    suppressed = set()
    for target, spec in fixed.items():
        matches = results.get(target, ())
        value = matches[0]['value'] if len(matches) == 1 else {}
        root = value.get('symbol')
        if root in roots and value.get('resourceKind') == 'directory':
            if spec.separate:
                value = path_value(g, target, root, spec.allocation)
                if value:
                    matches[0]['value'] = value
            if value:
                projected[target] = value
        if spec.separate and target not in projected:
            suppressed.add(target)  # Never let a sibling borrow the parent.
    if suppressed:
        g.data['flow'] = [r for r in rows if r['kind'] != 'result' or r['from'] not in suppressed]
    inputs = factory_inputs(g, projected)
    for row in rows:
        if row['kind'] != 'argument' or not row.get('to') or row.get('declared'):
            continue
        value = row['value']
        if len(value) == 1 and (target := value.get('result')) in projected:
            g.depend(row['from'], target)
            for dependency in inputs[target]:
                if dependency in g.ids:
                    g.depend(row['from'], dependency)
            row['value'] = projected[target]
