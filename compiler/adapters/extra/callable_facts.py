"""Track immediate function values from immutable locals to a single call.

We handle a small set of exact CST shapes, not an identifier search. Resolve
the references with the normal import resolver. Ignore neither the condition
nor the arguments. Conditional alternatives are only for review.
"""

from collections import defaultdict

from syntax import field, first, text, walk


def children(n):
    return [c for c in n.named_children if 'comment' not in c.type] if n else []


def only(n):
    parts = children(n)
    if len(parts) == 1:
        return parts[0]


def fields(n, key):
    return [c for c in n.children_by_field_name(key) if c.is_named]


def binding(lang, node):
    """One local in the outer block of its function, no destructuring."""
    items = children(node)
    if (
        lang == 'kotlin'
        and node.type == 'property_declaration'
        and len(items) == 2
        and node.children[0].type == 'val'
    ):
        return only(items[0]), items[1:]
    if lang == 'scala' and node.type == 'val_definition':
        return field(node, 'pattern'), fields(node, 'value')
    if lang == 'swift' and node.type == 'property_declaration' and len(items) == 3 and text(items[0]) == 'let':
        return only(items[1]), fields(node, 'value')
    if lang == 'dart' and node.type == 'local_variable_declaration':
        v = only(node)
        if v and v.type == 'initialized_variable_definition' and first(v, 'final_builtin'):
            return field(v, 'name'), fields(v, 'value')
    if lang == 'lua' and node.type == 'variable_declaration':
        v = only(node)
        if v and v.type == 'assignment_statement':
            value = only(first(v, 'expression_list'))
            if value:
                return only(first(v, 'variable_list')), [value]
    return None, None


def alternatives(lang, expr):
    if len(expr) == 1:
        n = expr[0]
        if lang == 'kotlin' and n.type == 'if_expression' and len(children(n)) == 3:
            return [[c] for c in children(n)[1:]]
        if lang == 'swift' and n.type == 'ternary_expression':
            return [fields(n, 'if_true'), fields(n, 'if_false')]
        if (lang, n.type) in (('scala', 'if_expression'), ('dart', 'conditional_expression')):
            return [fields(n, k) for k in ('consequence', 'alternative')]
        if lang == 'lua' and n.type == 'binary_expression' and text(field(n, 'operator')) == 'or':
            left = field(n, 'left')
            if left.type == 'binary_expression' and text(field(left, 'operator')) == 'and':
                return [[field(left, 'right')], [field(n, 'right')]]
    return [expr]


def dot(path):
    if not path or path.type not in ('selector', 'navigation_suffix'):
        return
    selected = only(path)
    if selected and selected.type == 'unconditional_assignable_selector':
        selected = only(selected)
    if selected and selected.type in ('identifier', 'simple_identifier') and text(path) == '.' + text(selected):
        return text(selected)


def path_of(lang, expr):
    """Recognize non-computed members. Only Lua permits literal indexing."""
    if not expr:
        return
    n = expr[0]
    if lang == 'dart':
        if len(expr) == 2 and n.type == 'identifier' and (name := dot(expr[1])):
            return text(n), name
        return
    if len(expr) != 1:
        return
    if lang == 'kotlin' and n.type == 'callable_reference':
        name = only(n)
        if name and name.type == 'identifier' and n.children[0].type == '::':
            return (text(name),)
    if lang == 'scala' and n.type == 'method_value' and len(children(n)) == 2:
        value, wildcard = children(n)
        if wildcard.type != 'wildcard':
            return
        n = value
    expected = {
        'kotlin': 'navigation_expression',
        'swift': 'navigation_expression',
        'scala': 'field_expression',
        'lua': 'dot_index_expression',
    }
    if n.type == expected.get(lang) and len(children(n)) == 2:
        head, tail = children(n)
        if head.type not in ('simple_identifier', 'identifier'):
            return
        if lang == 'swift':
            name = dot(tail)
            if name:
                return text(head), name
        elif (
            len(n.children) == 3
            and tail.type == 'identifier'
            and n.children[1].type == ('::' if lang == 'kotlin' else '.')
        ):
            return text(head), text(tail)
    if lang == 'lua' and n.type == 'bracket_index_expression':
        source, key = field(n, 'table'), field(n, 'field')
        name = text(field(key, 'content')) if key and key.type == 'string' else ''
        if (
            source.type == 'identifier'
            and name.isidentifier()
            and text(key) in ('"' + name + '"', "'" + name + "'")
        ):
            return text(source), name


def invocation(lang, n):
    # Return the selector, last span node and actual argument list.
    if lang == 'dart':
        suffix = n.next_named_sibling
        selector = [n]
        if dot(suffix) == 'call':
            selector.append(suffix)
            suffix = suffix.next_named_sibling
        part = only(suffix)
        if part and part.type == 'argument_part' and (args := first(part, 'arguments')):
            return selector, suffix, args
        return
    selector = n
    if lang in ('kotlin', 'scala') and n.parent.type in ('navigation_expression', 'field_expression'):
        p = n.parent
        if (
            len(p.children) != 3
            or p.children[0] != n
            or p.children[1].type != '.'
            or text(p.children[-1]) != ('invoke' if lang == 'kotlin' else 'apply')
        ):
            return
        selector = p
    call = selector.parent
    if not call or call.type != ('function_call' if lang == 'lua' else 'call_expression'):
        return
    items = children(call)
    if len(items) != 2 or items[0] != selector:
        return
    args = only(items[1]) if lang == 'swift' else items[1]
    if args and args.type in ('arguments', 'value_arguments'):
        return [selector], call, args


def signature(lang, definition):
    """Reject class instances, defaults, overload-dependent and vararg calls."""
    if lang == 'kotlin':
        if definition.parent.type not in ('source_file', 'class_body'):
            return
        if definition.parent.type == 'class_body' and definition.parent.parent.type != 'object_declaration':
            return
        params = first(definition, 'function_value_parameters')
    elif lang == 'scala':
        if definition.parent.parent.type != 'object_definition' or len(fields(definition, 'parameters')) != 1:
            return
        params = field(definition, 'parameters')
    elif lang == 'swift':
        modifiers = first(definition, 'modifiers')
        if definition.parent.type != 'source_file' and not (
            modifiers and any(text(c) == 'static' for c in children(modifiers) if c.type == 'property_modifier')
        ):
            return
        return [c for c in children(definition) if c.type == 'parameter']
    elif lang == 'dart':
        if definition.parent.type != 'program':
            return
        params = first(definition, 'formal_parameter_list')
    else:
        if field(definition, 'name').type != 'dot_index_expression':
            return
        params = field(definition, 'parameters')
    if not params or any(
        c.type not in ('identifier', 'formal_parameter', 'parameter') for c in children(params)
    ):
        return
    return children(params)


def matches(lang, definition, arguments):
    params = signature(lang, definition)
    args = children(arguments)
    if params is None or len(args) != len(params):
        return False
    for p, arg in zip(params, args):
        if any(c.type in ('...', '=', 'vararg', 'repeated_parameter_type') for c in p.children):
            return False
        if lang in ('swift', 'dart', 'kotlin'):
            if arg.type not in ('argument', 'value_argument'):
                return False
            arg = only(arg)
        if not arg or arg.type not in (
            'simple_identifier',
            'identifier',
            'number',
            'number_literal',
            'integer_literal',
            'decimal_integer_literal',
            'string',
            'string_literal',
            'line_string_literal',
        ):
            return False
    return True


def immediate(n, body):
    """A closure that later calls the alias is an escape, not an invocation
    by its declaring function. Allow only directly called/returned values."""
    p = n.parent
    while p and p != body:
        if p.type not in (
            'call_expression',
            'function_call',
            'navigation_expression',
            'field_expression',
            'return_expression',
            'return_statement',
            'control_transfer_statement',
            'expression_list',
            'expression_statement',
        ):
            return False
        p = p.parent
    return p == body


def bind(resolver, fn, context, local, skip):
    u = resolver.u
    lang = u.lang
    if not fn or lang not in ('kotlin', 'scala', 'swift', 'dart', 'lua'):
        return
    body = first(fn.body, 'block', 'statements') or fn.body
    if body.type not in ('block', 'statements'):
        return
    candidates = []
    for statement in children(body):
        name, expr = binding(lang, statement)
        if name and name.type in ('identifier', 'simple_identifier') and expr:
            paths = [(path_of(lang, branch), branch) for branch in alternatives(lang, expr)]
            if all(p for p, _ in paths):
                candidates.append((statement, name, paths))
    if not candidates and lang not in ('kotlin', 'lua'):
        return
    uses = defaultdict(list)
    local_names = {text(binding.name) for binding in local}
    selectors = []
    for n in walk(body):
        if n.type in ('identifier', 'simple_identifier'):
            uses[text(n)].append(n)
        elif (lang, n.type) in (('kotlin', 'callable_reference'), ('lua', 'bracket_index_expression')):
            selectors.append(n)

    def target(path, args, at):
        if path[0] in local_names or (lang == 'lua' and path[0] not in u.imports):
            return
        symbol, _ = resolver.find(path, context, u.site(at))
        definition = resolver.methods.get(symbol) if isinstance(symbol, str) else None
        if definition and matches(lang, definition, args):
            return symbol

    def record(alias, source, dests, used, start, last):
        where = u.site(start, last)
        unique = list(dict.fromkeys(dests))
        proof = dict(kind='dispatch', detail=alias, origin=u.site(source))
        where['proof'] = proof
        if len(unique) == 1:
            resolver.g.ref(where, fn.symbol, unique[0], 'call')
        else:
            proof['candidates'] = [
                {k: resolver.g.ids[sym][k] for k in ('file', 'line', 'column', 'end', 'name')} for sym in unique
            ]
            resolver.g.problem(where, 'Runtime function selection ' + alias)
        skip.update(used)

    for statement, name, paths in candidates:
        refs = uses[text(name)]
        if (
            len(refs) == 2
            and refs[0] == name
            and refs[1].start_byte >= statement.end_byte
            and immediate(refs[1], body)
            and (call := invocation(lang, refs[1]))
        ):
            consumed, end, args = call
            dests = [target(path, args, statement) for path, _ in paths]
            if all(dests):
                record(
                    text(name),
                    statement,
                    dests,
                    consumed + [v for _, group in paths for v in group],
                    refs[1],
                    end,
                )
                continue
        # Keep all original references. A shadowed receiver would otherwise
        # disappear in the lexical pass when it isn't directly invoked.
        if any(p[0] in local_names and p[-1] in resolver.names for p, _ in paths):
            resolver.g.problem(u.site(statement), 'Unverified callback receiver ' + text(name))

    for n in selectors:
        if n in skip:
            continue
        if lang == 'kotlin':
            resolver.g.problem(u.site(n), 'Indirect Kotlin function reference')
        elif immediate(n, body) and (p := path_of(lang, [n])) and (call := invocation(lang, n)):
            consumed, end, args = call
            if dest := target(p, args, n):
                record('.'.join(p), n, [dest], consumed, n, end)
