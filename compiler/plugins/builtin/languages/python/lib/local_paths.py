"""Path inputs supplied by a local assignment or a single top-level if."""
import ast


def assignment(stmt, name):
    if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
        target = stmt.targets[0]
    elif isinstance(stmt, ast.AnnAssign) and stmt.value:
        target = stmt.target
    else:
        return
    if isinstance(target, ast.Name) and target.id == name:
        return stmt.value


def choices(flow, root, site, returned):
    """Account for every store in this scope before retaining an origin."""
    scope, node = flow.scope, flow.node
    if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) or scope.scope.star:
        return
    if not isinstance(root, ast.Name) or root.id in scope.masked or root.id in flow.outer_writes:
        return
    name = root.id
    count = len(scope.scope.names.get(name, ()))
    if count < 2 or count > 16:
        return
    initial = name in scope.scope.parameters
    if initial and (name not in scope.positions or scope.parameter_owner != scope.caller or
                    name in scope.parameter_defaults or flow.instance and scope.positions[name] == 0):
        return
    # None denotes the input before reassignment, never a constant value.
    sources = [None] if initial else []
    stores = int(initial)
    seen = conditional = False
    for stmt in node.body:
        if stmt is site or isinstance(stmt, (ast.Expr, ast.Return)) and stmt.value is site:
            seen = True
        if new := assignment(stmt, name):
            stores += 1
            if not seen:
                sources = [new]
        elif isinstance(stmt, ast.If):
            arms = [assignment(arm[0], name) if len(arm) == 1 else None for arm in (stmt.body, stmt.orelse)]
            if not any(arms):
                continue
            stores += sum(bool(arm) for arm in arms)
            if seen:
                continue
            if conditional:
                return
            conditional = True
            if isinstance(stmt.test, ast.Constant):
                selected = arms[0] if stmt.test.value else arms[1]
                if selected:
                    sources = [selected]
            elif all(arms):
                sources = arms
            elif sources:
                sources.append(next(arm for arm in arms if arm))
            else:
                return
    # Any deletion, loop, destructuring, nested store or unaccounted
    # binding leaves a mismatch. An operation needs one exact operand.
    if stores != count or not seen or not returned and len(sources) != 1:
        return
    for source in sources:
        if source is None:
            index = scope.positions[name]
            value = dict(owner=scope.caller, index=index)
            if index >= len(node.args.posonlyargs):
                value['keyword'] = name
        else:
            value = flow.value(source)
        if value and (value.get('declared') or 'registry' in value or returned and 'result' in value):
            value = None
        yield source, value
