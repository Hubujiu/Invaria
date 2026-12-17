"""Optional Tree-sitter front end for Invaria's statement and outcome analysis.

Only the named UTF-8 files are read. Grammar selection is a fixed allowlist.
Neither the target's language runtime nor its build or import system is used.
"""
from collections import Counter
from functools import cache
from pathlib import Path, PurePosixPath
import json
import re

from facts_native import guard, project
from facts_universal_links import resolve
from syntax_tree import COMMENT, children, field, line, parser_for, pinned_versions, span, text, unwrap, walk

EXTENSIONS = {
    ".py": "python", ".go": "go", ".java": "java", ".cs": "csharp", ".rs": "rust",
    ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
    ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
}
WEB = {"javascript", "typescript"}
FUNCTION = {
    "function_definition", "function_declaration", "method_definition", "method_declaration",
    "constructor_declaration", "compact_constructor_declaration", "function_item", "local_function_statement",
    "generator_function_declaration", "function_expression", "arrow_function",
    "lambda", "lambda_expression", "func_literal", "closure_expression",
}
OWNER = {"class_definition", "class_declaration", "struct_declaration", "record_declaration",
         "interface_declaration", "enum_declaration", "impl_item", "trait_item", "mod_item"}
CALL = {"call", "call_expression", "method_invocation", "invocation_expression",
        "new_expression", "object_creation_expression"}
LOOP = {"for_statement", "enhanced_for_statement", "for_in_statement", "foreach_statement",
        "for_expression", "while_statement", "while_expression", "loop_expression", "do_statement"}
IF = {"if_statement", "elif_clause", "if_expression", "ternary_expression", "conditional_expression"}
SWITCH = {"switch_statement", "switch_expression", "expression_switch_statement",
          "match_statement", "match_expression"}
BLOCK = {"block", "statement_block", "statement_list", "constructor_body"}
THROW = {"throw_statement", "throw_expression", "raise_statement"}
TRY = {"try_statement", "try_with_resources_statement"}
AWAIT = {"await", "await_expression"}
BIND = {"assignment", "assignment_statement", "short_var_declaration", "assignment_expression",
        "variable_declarator", "let_declaration", "var_spec"}
STRINGS = {"string", "string_literal", "interpreted_string_literal", "raw_string_literal", "template_string"}
FRAGMENTS = {"string_fragment", "string_content", "string_literal_content",
             "interpreted_string_literal_content", "raw_string_literal_content"}

# Collect declarations and lexical containers in one pass over the existing CST.
# The pinned grammars expose different node kinds, even for JS and TS.
MODULE = {"package_clause", "package_declaration", "file_scoped_namespace_declaration",
          "import_statement", "import_from_statement", "import_declaration", "export_statement"}
WRITES = BIND | {"augmented_assignment", "augmented_assignment_expression", "type_spec", "type_alias",
                 "delete_statement", "const_spec", "field_definition", "public_field_definition",
                 "update_expression"}


@cache
def declaration_query(language, need_writes):
    from tree_sitter import Query
    patterns = []
    for role, kinds in (("scope", OWNER | FUNCTION), ("module", MODULE), ("write", WRITES if need_writes else ())):
        for kind in sorted(kinds):
            if language.id_for_node_kind(kind, True) is not None:
                patterns.append(f"({kind}) @{role}")
    return Query(language, "\n".join(patterns))


def declarations(parser, root, lang):
    from tree_sitter import QueryCursor
    cursor = QueryCursor(declaration_query(parser.language, lang in WEB or lang in {"python", "go"}))
    captures = cursor.captures(root)
    if cursor.did_exceed_match_limit:
        raise ValueError("Tree-sitter 声明查询超出限制")
    scopes = sorted(captures.get("scope", ()), key=lambda n: (n.start_byte, -n.end_byte))
    module = sorted((n for n in captures.get("module", ()) if n.parent == root and not n.has_error),
                    key=lambda n: n.start_byte)
    return scopes, module, captures.get("write", ())


def token(node, kind):
    return node is not None and any(c.type == kind for c in node.children)


def operator(node):
    op = field(node, "operator")
    if op:
        return op.type
    if node and node.type == "comparison_operator":
        ops = node.children_by_field_name("operators")
        if len(ops) == 1:
            return ops[0].type
    return ""


def boolean(node):
    node = unwrap(node)
    if node and node.type in {"true", "false", "boolean_literal"}:
        return text(node).lower() == "true"


def literal(node):
    """Keep a comparison key only for complete, static literal nodes."""
    node = unwrap(node)
    raw = text(node)
    if not node or node.has_error:
        return raw, ""
    if node.type in STRINGS and node.end_byte - node.start_byte <= 512:
        # Reject interpolations and non-string prefixes. Delimiters and escapes
        # have grammar nodes, so a literal containing ${...} can still be static.
        pieces = [p for p in children(node) if p.type not in {"string_start", "string_end"}]
        start = node.child(0)
        if start and start.type == "string_start" and text(start) not in {'"', "'"}:
            return raw, ""
        if all(p.type in FRAGMENTS and not p.named_child_count for p in pieces):
            value = "".join(map(text, pieces))
            return value, "string:" + value
        if text(start) == '"' and all(p.type in FRAGMENTS | {"escape_sequence"} for p in pieces):
            try:
                value = json.loads(raw)
                value.encode("utf8")
                return value, "string:" + value
            except (ValueError, UnicodeError):
                pass
    if boolean(node) is not None:
        return raw, "bool:" + raw.lower()
    negative = node.type in {"unary_operator", "unary_expression", "prefix_unary_expression",
                             "case_pattern", "negative_literal"} and token(node, "-")
    parts = children(node) if negative else []
    number = parts[0] if len(parts) == 1 else node
    if number.type in {"integer", "number", "integer_literal", "int_literal", "decimal_integer_literal"}:
        digits = text(number)
        if (digits.isascii() and digits.isdecimal() and len(digits) <= 15 and
                (len(digits) == 1 or digits[0] != "0")):
            signed = ("-" if negative and digits != "0" else "") + digits
            return signed, "int:" + signed
    return raw, ""


def selector(node):
    node = unwrap(unwrap(node), AWAIT)
    if node and node.type == "identifier":
        return "variable:" + text(node)
    if node and (node.type in CALL or node.type == "type_conversion_expression"):
        return "call:" + str(node.start_byte)
    return ""


def predicate(node):
    """Expose only direct name-to-literal tests to the shared argument filter."""
    node = unwrap(node)
    if not node or node.type not in {"binary_expression", "comparison_operator"}:
        return None
    parts = children(node)
    op = operator(node)
    reverse = {"<": ">", ">": "<", "<=": ">=", ">=": "<=", "==": "==", "===": "===",
               "!=": "!=", "!==": "!=="}
    if len(parts) != 2 or op not in reverse:
        return None
    left, right = map(unwrap, parts)
    if right.type == "identifier":
        left, right, op = right, left, reverse[op]
    if left.type == "identifier" and (key := literal(right)[1]):
        return dict(param=text(left), op=op, key=key)


def arguments(node):
    args = ([field(node, "operand")] if node.type == "type_conversion_expression"
            else children(field(node, "arguments")))
    if any(n.type in {"keyword_argument", "list_splat", "dictionary_splat", "spread_element",
                      "variadic_argument"} or (n.type == "argument" and field(n, "name")) for n in args):
        return ["?"]
    return [literal(n)[1] or ("" if unwrap(n).type == "identifier" else "?") for n in args]


def comparison(node):
    """Recognize only positive comparisons against the same unmodified selector."""
    node = unwrap(node)
    parts = children(node)
    if not node:
        return "", []
    if node.type in {"binary_expression", "comparison_operator", "boolean_operator"} and len(parts) == 2:
        op = operator(node)
        if op in {"||", "or"}:
            lhs, left = comparison(parts[0])
            rhs, right = comparison(parts[1])
            return (lhs, left + right) if lhs and lhs == rhs else ("", [])
        if op == "in" and parts[1].type in {"list", "tuple", "set"}:
            return selector(parts[0]), [literal(n)[1] for n in children(parts[1])]
        if op not in {"==", "==="}:
            return "", []
    elif node.type in {"method_invocation", "invocation_expression"}:
        method = field(node, "function") or node
        args = children(field(node, "arguments"))
        if text(field(method, "name")) not in {"equals", "Equals"} or len(args) != 1:
            return "", []
        parts = [field(method, "object", "expression"), unwrap(args[0])]
    else:
        return "", []
    for left, right in (parts, parts[::-1]):
        if (key := literal(right)[1]) and (binding := selector(left)):
            return binding, [key]
    return "", []


def assignment(node):
    """Return a simple name and its direct RHS, never an arbitrary nested call."""
    if node.type not in BIND:
        return None, None
    lhs = unwrap(field(node, "left", "name", "pattern"))
    rhs = unwrap(field(node, "right", "value"))
    if node.type == "variable_declarator" and not rhs and len(children(node)) == 2:  # C#
        rhs = children(node)[-1]
    if not lhs or lhs.type not in {"identifier", "field_identifier", "property_identifier"}:
        return None, None
    return text(lhs), unwrap(rhs, AWAIT)


def direct_binding(node):
    """A conditional or nested assignment cannot establish the next statement's selector."""
    while node.type in {"expression_statement", "lexical_declaration", "variable_declaration",
                        "local_declaration_statement", "local_variable_declaration", "var_declaration"}:
        entries = [n for n in children(node) if n.type in BIND | {"variable_declaration"}]
        if len(entries) != 1:
            return None, None
        node = entries[0]
    return assignment(node)


def table_key(node):
    if node and node.type == "property_identifier" and not node.named_child_count:
        return text(node)
    value, key = literal(node)
    return value if key.startswith("string:") else None


def table_literal(node):
    node = unwrap(node)
    if not node or node.type not in {"object", "dictionary"}:
        return None
    keys, dynamic = [], False
    for pair in children(node):
        key = table_key(field(pair, "key"))
        if key is None or (node.type == "object" and key == "__proto__"):
            dynamic = True
            continue
        keys.append(key)
        if not literal(field(pair, "value"))[1]:
            dynamic = True
    return dict(keys=keys, dynamic=dynamic, line=line(node))


def table_action(node):
    name, value = direct_binding(node)
    if name and value:
        if info := table_literal(value):
            return dict(name="variable:" + name, **info)
        if value.type == "identifier":
            return dict(name="variable:" + name, alias=selector(value))
    lhs = field(node, "left")
    if node.type in {"assignment", "assignment_expression"} and lhs:
        if lhs.type in {"subscript", "subscript_expression", "member_expression"}:
            key = table_key(field(lhs, "index", "subscript", "property"))
            return dict(write=selector(field(lhs, "object", "value")), key=key)
    if node.type in CALL:
        receiver = field(node, "function")
        args = children(field(node, "arguments"))
        if reference(receiver) == ("Object", "assign") and args:
            target, args = args[0], args[1:]
        elif text(field(receiver, "attribute")) == "update":
            target = field(receiver, "object")
        else:
            return
        patch = table_literal(args[0]) if len(args) == 1 else None
        return dict(write=selector(target), patch=patch["keys"] if patch else [],
                    dynamic=not patch or patch["dynamic"])


def table_lookup(node, lang):
    node = unwrap(node)
    if not node:
        return
    default = False
    missing = "KeyError" if lang == "python" else "undefined"
    if lang in WEB and node.type == "binary_expression" and operator(node) in {"??", "||"}:
        node, default = unwrap(field(node, "left")), True
    if lang == "python" and node.type == "boolean_operator" and operator(node) == "or":
        node = unwrap(field(node, "left"))
        default = node.type == "call"
    if node.type in {"subscript_expression", "subscript"}:
        table, key = field(node, "object", "value"), field(node, "index", "subscript")
    elif lang == "python" and node.type == "call" and text(field(field(node, "function"), "attribute")) == "get":
        args = children(field(node, "arguments"))
        if len(args) not in (1, 2):
            return
        table, key = field(field(node, "function"), "object"), args[0]
        default, missing = default or len(args) == 2, "None"
    else:
        return
    return dict(table=selector(table), inline=table_literal(table), selector=selector(key), line=line(node),
                condition=text(node), default=default, missing=missing)


def parameters(node):
    params = field(node, "parameters", "parameter")
    if not params:
        return []
    result = []
    for part in [params] if params.type == "identifier" else children(params):
        names = part.children_by_field_name("name")
        if names:
            result.extend(text(n) for n in names)
        elif part.type == "self_parameter":
            result.append("self")
        elif part.type not in {"keyword_separator", "positional_separator", "parameter_declaration"}:
            name = field(part, "left", "pattern") or part
            if name.type in {"typed_parameter", "list_splat_pattern", "dictionary_splat_pattern",
                             "rest_pattern", "spread_parameter"}:
                name = next((n for n in walk(name) if n.type == "identifier"), name)
            result.append(text(name))
    return result


def declared_name(node):
    name = field(node, "name")
    if name:
        return text(name)
    # Only an explicit assignment gives a closure a stable declaration name.
    outer = node.parent
    if outer and outer.type == "expression_list":
        outer = outer.parent
    if outer and outer.type == "public_field_definition":
        return text(field(outer, "name"))
    if outer:
        name, value = assignment(outer)
        if name and value == node:
            return name
    return ""


def public(node, lang, name):
    if lang == "python":
        return not name.startswith("_")
    if lang == "go":
        return name[0].isupper()
    modifiers = [c for c in children(node) if c.type in
                 {"modifiers", "modifier", "visibility_modifier", "accessibility_modifier"}]
    if lang in WEB:
        if node.type == "method_definition" or node.parent.type == "public_field_definition":
            member = node if node.type == "method_definition" else node.parent
            key = field(member, "name", "property")
            return bool(key and key.type != "private_property_identifier" and not any(
                token(c, "private") or token(c, "protected") for c in children(member)
                if c.type == "accessibility_modifier"))
        outer = node.parent
        while outer and outer.type in {"variable_declarator", "lexical_declaration", "variable_declaration"}:
            outer = outer.parent
        return bool(outer and outer.type == "export_statement")
    if lang == "rust":
        return any(token(c, "pub") and not token(c, "(") for c in modifiers)
    return any(token(c, "public") for c in modifiers)


# A reference is a sequence of identifier nodes, never text split on punctuation.
# Type arguments are not access steps. Calls, dynamic indices and computed
# expressions cannot supply a statically known receiver.
_NAMES = {"identifier", "property_identifier", "private_property_identifier", "field_identifier",
          "type_identifier", "package_identifier", "this", "self", "super", "crate"}
_MEMBERS = {
    "attribute": ("object", "attribute"), "member_expression": ("object", "property"),
    "selector_expression": ("operand", "field"), "field_expression": ("value", "field"),
    "member_access_expression": ("expression", "name"), "qualified_name": ("qualifier", "name"),
    "qualified_type": ("package", "name"), "method_invocation": ("object", "name"),
}


def reference(node):
    result, stack = [], [node]
    while stack:
        part = unwrap(stack.pop())
        if not part or part.has_error:
            return ()
        kind = part.type
        if kind in _NAMES:
            if part.end_byte - part.start_byte > 1024:
                return ()
            result.append(text(part))
        elif kind in _MEMBERS:
            if kind == "method_invocation" and part != node:
                return ()
            left, right = _MEMBERS[kind]
            stack.append(field(part, right))
            if kind != "method_invocation" or field(part, left):
                stack.append(field(part, left))
        elif kind in {"scoped_identifier", "scoped_type_identifier"}:
            stack.extend([field(part, "name"), field(part, "scope", "path")])
        elif kind == "generic_function":
            stack.append(field(part, "function"))
        elif kind in {"pointer_type", "generic_type", "generic_name"}:
            stack.append(field(part, "type") or next(iter(children(part)), None))
        elif kind == "dotted_name":
            stack.extend(reversed(children(part)))
        else:
            return ()
    return tuple(result)


def python_module(node):
    """Keep relative import level apart from identifier components."""
    if node and node.type == "relative_import":
        prefix = next(c for c in children(node) if c.type == "import_prefix")
        tail = next((c for c in children(node) if c.type == "dotted_name"), None)
        return sum(c.type == "." for c in prefix.children), reference(tail)
    return 0, reference(node)


def imports(declarations, lang):
    """Capture only direct module-level bindings, never type-only or re-exported values."""
    bindings, exports, package, implicit = {}, {}, "", []

    def bind(alias, module, name=""):
        if alias and module:
            item = (module, name)
            bindings[alias] = item if bindings.get(alias, item) == item else None

    for node in declarations:
        if node.type in {"package_clause", "package_declaration", "file_scoped_namespace_declaration"}:
            name = field(node, "name") or next((c for c in children(node)
                    if c.type in _NAMES | {"scoped_identifier"}), None)
            package = ".".join(reference(name))
        if lang == "python" and node.type in {"import_from_statement", "import_statement"}:
            module = field(node, "module_name")
            for item in node.children_by_field_name("name"):
                parts = reference(field(item, "name") or item)
                alias = reference(field(item, "alias")) or parts
                bind(alias, python_module(module) if module else (0, parts), ".".join(parts) if module else "")
        if lang in WEB and node.type == "import_statement" and not token(node, "type"):
            module, key = literal(field(node, "source"))
            if not key:
                continue
            for item in walk(node):
                if item.type == "import_specifier" and not token(item, "type"):
                    name = field(item, "name")
                    bind(reference(field(item, "alias") or name), module, text(name))
                elif item.type == "namespace_import":
                    bind(reference(next((c for c in children(item) if c.type == "identifier"), None)), module)
                elif item.type == "identifier" and item.parent.type == "import_clause":
                    bind(reference(item), module, "default")
        if lang in WEB and node.type == "export_statement" and not field(node, "source") and not token(node, "type"):
            value = field(node, "value")
            if value and value.type == "identifier" and token(node, "default"):
                exports.setdefault(text(value), []).append("default")
            for clause in (n for n in children(node) if n.type == "export_clause"):
                for spec in children(clause):
                    name = field(spec, "name")
                    if spec.type == "export_specifier" and not token(spec, "type") and name:
                        exports.setdefault(text(name), []).append(text(field(spec, "alias") or name))
        if lang == "go" and node.type == "import_declaration":
            for spec in (n for n in walk(node) if n.type == "import_spec"):
                path, key = literal(field(spec, "path"))
                alias = field(spec, "name")
                if key and alias:
                    bind(reference(alias), path)
                elif key:
                    implicit.append(path)
    return dict(imports=bindings, exports=exports, package=package, implicit=implicit)


def call_reference(node):
    callee = node if node.type == "method_invocation" else field(node, "function", "constructor", "type")
    path = reference(callee)
    if not path:
        leaf = ()
        if callee and callee.type in _MEMBERS:
            leaf = reference(field(callee, _MEMBERS[callee.type][1]))
        if node.type == "method_invocation" and leaf:
            return text(field(node, "object")) + "." + leaf[-1], (), leaf[-1]
        return text(callee), (), leaf[-1] if leaf else ""
    delimiter = "::" if any(n.type == "scoped_identifier" for n in walk(callee, stop={"method_invocation"})) else "."
    return delimiter.join(path), path, path[-1]


def bound_names(pattern):
    """Visit binding positions only, excluding object keys, type annotations and initializers."""
    if not pattern:
        return
    stack = [pattern]
    while stack:
        node = stack.pop()
        if node.type in {"identifier", "shorthand_property_identifier_pattern"}:
            yield text(node)
        elif node.type in {"pair_pattern", "field_pattern"}:
            if value := field(node, "value", "pattern"):
                stack.append(value)
        elif node.type in {"assignment_pattern", "object_assignment_pattern", "default_parameter"}:
            if left := field(node, "left", "name"):
                stack.append(left)
        elif node.type in {"array_pattern", "object_pattern", "tuple_pattern", "rest_pattern", "list_pattern",
                            "pattern_list", "expression_list", "tuple", "list", "tuple_struct_pattern"}:
            stack.extend(children(node))


def module_scope(node):
    parent = node.parent
    while parent and parent.type in {"expression_statement", "lexical_declaration", "variable_declaration",
                                     "export_statement", "type_declaration", "var_declaration", "const_declaration"}:
        parent = parent.parent
    return parent and parent.parent is None


def block_shadow(node, name, lang):
    """A catch parameter or range variable is local to its body, including nested callbacks."""
    if lang not in WEB and lang != "go":
        return False
    child, scope = node, node.parent
    while scope:
        if scope.type == "catch_clause" and child == field(scope, "body"):
            if name in bound_names(field(scope, "parameter")):
                return True
        if lang == "go" and scope.type == "for_statement" and child == field(scope, "body"):
            clause = next((n for n in children(scope) if n.type == "range_clause"), None)
            if name in bound_names(field(clause, "left")):
                return True
        child, scope = scope, scope.parent
    return False


def changed_exports(writes):
    """A live export follows assignments to the module binding, not to shadowing locals."""
    declared, changed = {}, set()
    for node in writes:
        if node.type != "variable_declarator":
            continue
        scope = node.parent.parent
        if node.parent.type == "variable_declaration":  # var is function-scoped.
            while scope.parent and scope.type not in FUNCTION:
                scope = scope.parent
        if scope.parent:
            declared.setdefault(scope.id, set()).update(bound_names(field(node, "name")))
    for node in writes:
        if node.type in {"assignment_expression", "augmented_assignment_expression", "update_expression"}:
            names = set(bound_names(field(node, "left", "argument")))
            scope = node.parent
            while names and scope:
                names.difference_update(declared.get(scope.id, ()))
                if scope.type in FUNCTION:
                    names.difference_update(parameters(scope))
                elif scope.type == "catch_clause":
                    names.difference_update(bound_names(field(scope, "parameter")))
                scope = scope.parent
            changed.update(names)
    return changed


def blocked_names(scopes, writes, lang):
    """Collect contradictory declaration and assignment evidence by identifier path."""
    blocked = set()
    if lang == "go":
        for node in writes:
            if module_scope(node):
                blocked.update((text(name),) for name in node.children_by_field_name("name"))
    elif lang in WEB or lang == "python":
        names = Counter(text(field(n, "name")) for n in scopes if module_scope(n) and field(n, "name"))
        blocked.update((name,) for name, count in names.items() if count > 1 or name == "staticmethod")
        for node in writes:
            left = field(node, "left", "name", "property", "pattern")
            if node.type == "delete_statement":
                left = next(iter(children(node)), None)
            if not left:
                continue
            key = reference(left)
            if len(key) > 1:
                blocked.add(key)
            elif left.type in {"subscript", "subscript_expression"}:
                blocked.add(reference(field(left, "value", "object")))
            elif module_scope(node):
                blocked.update((name,) for name in bound_names(left))
            else:
                parent = node.parent
                if parent and parent.type == "expression_statement":
                    parent = parent.parent
                container = parent.parent if parent else None
                if container and container.type in {"class_definition", "class_declaration"}:
                    blocked.add((text(field(container, "name")), text(left)))
    return blocked


def static_member(node, lang):
    """Only direct, explicitly static members of an unwrapped top-level class."""
    member = node
    if lang == "python" and node.parent.type == "decorated_definition":
        member = node.parent
        decorators = [d for d in children(member) if d.type == "decorator"]
        if len(decorators) != 1 or reference(decorators[0].named_child(0)) != ("staticmethod",):
            return False
    elif lang in WEB and node.type == "method_definition" and token(node, "static"):
        if token(node, "get") or token(node, "set") or token(node, "decorator"):
            return False
    else:
        return False
    cls = member.parent.parent if member.parent else None
    return bool(cls and cls.type in {"class_definition", "class_declaration"} and module_scope(cls) and
                not field(cls, "superclasses") and not token(cls, "class_heritage") and not token(cls, "decorator"))


def go_generic_arity(node):
    """Type arity for a package function accepting a single non-variadic argument."""
    if node.type != "function_declaration":
        return 0
    params = children(field(node, "parameters"))
    if (len(params) != 1 or params[0].type != "parameter_declaration" or
            len(params[0].children_by_field_name("name")) > 1):
        return 0
    return sum(len(p.children_by_field_name("name")) for p in children(field(node, "type_parameters")))


def conversion_arity(node):
    # Go's single-argument instantiation shares the CST of a type conversion.
    # It stays provisional until the resolver has seen every package declaration.
    if node.type == "type_conversion_expression":
        target = field(node, "type")
        if target.type == "generic_type" and field(target, "type").type == "type_identifier":
            return len(children(field(target, "type_arguments")))
    return 0


def branch_parts(node):
    if node.type == "conditional_expression" and not field(node, "condition"):  # Python a if x else b
        yes, cond, no = children(node)
        return cond, yes, [no]
    return field(node, "condition"), field(node, "consequence"), node.children_by_field_name("alternative")


def expressions(node, branches):
    """Keep a nested caller's short-circuit guards, without entering child functions."""
    stack = [(node, "")]
    while stack:
        part, incoming = stack.pop()
        if part.type in FUNCTION or part.type in OWNER:
            continue
        yield part, incoming
        parts = children(part)
        guarded = {}
        if part.type in {"ternary_expression", "conditional_expression"}:
            cond, yes, no = branch_parts(part)
            label = text(cond)
            branches.append(dict(kind="ternary", condition=label, **span(cond)))
            guarded = {yes: label, no[0]: f"!({label})"}
        elif part.type in {"binary_expression", "boolean_operator"} and len(parts) == 2:
            op = operator(part)
            if op in {"&&", "||", "??", "and", "or"}:
                label = text(parts[0])
                if op in {"||", "or"}:
                    label = f"!({label})"
                elif op == "??":
                    label += " == null"
                branches.append(dict(kind=op, condition=label, **span(parts[0])))
                guarded = {parts[1]: label}
        stack.extend((n, guard(incoming, guarded[n]) if n in guarded else incoming) for n in reversed(parts))


def arm_parts(node):
    """Normalize switch arms without treating a guarded pattern as an exhaustive case."""
    parts = children(node)
    kind = node.type
    if kind in {"switch_case", "switch_default", "expression_case", "default_case"}:
        value = field(node, "value")
        if value:
            return (children(value) if value.type == "expression_list" else [value]), parts[1:], False
        return [], parts, True
    if kind in {"switch_block_statement_group", "switch_rule"}:  # Java
        return children(parts[0]), parts[1:], token(parts[0], "default")
    if kind == "switch_section":  # C#
        if node.child(0).type == "default":
            return [], parts, True
        return [unwrap(parts[0], {"constant_pattern"})], parts[1:], False
    if kind in {"match_arm", "case_clause", "switch_expression_arm"}:
        pattern = field(node, "pattern") or parts[0]
        if token(pattern, "_") or pattern.type == "discard":
            return [], [parts[-1]], True
        if pattern.type in {"match_pattern", "case_pattern", "constant_pattern"} and not token(pattern, "-"):
            pattern = next((c for c in children(pattern) if c != field(pattern, "condition")), pattern)
        values = children(pattern) if pattern.type in {"union_pattern", "or_pattern"} else [pattern]
        return values, [parts[-1]], False
    raise ValueError("未识别的分流语法 " + kind)


class Lower:
    """Translate one lexical function into the statement IR shared with native parsers."""

    def __init__(self, fn):
        self.fn = fn
        self.lang = fn["language"]

    def unsupported(self, reason):
        self.fn.setdefault("unsupported", reason)

    def statement(self, node, kind, scans=(), **extra):
        item = dict(kind=kind, text=text(node), **span(node), **extra)
        if self.lang in WEB or self.lang == "python":
            if kind == "return" and len(scans) == 1:
                item["_lookup"] = table_lookup(scans[0], self.lang)
            if kind == "step":
                item["_table"] = table_action(node)
        if item.get("constant") is None:
            item.pop("constant", None)
        if kind in {"if", "switch", "loop", "catch"}:
            item["text"] = item["condition"]
            item["end"] = max([item["line"]] + [span(n)["end"] for n in scans if n])
        calls, branches = [], []
        for scan in scans:
            if not scan:
                continue
            bound, origin = direct_binding(scan)
            for part, condition in expressions(scan, branches):
                typ = part.type
                name, rhs = assignment(part)
                if typ in BIND and (not rhs or rhs.type not in FUNCTION):
                    self.fn["_locals"].update(bound_names(field(part, "left", "name", "pattern")))
                if typ in {"type_spec", "type_alias", "var_spec", "const_spec"}:
                    self.fn["_locals"].update(text(n) for n in part.children_by_field_name("name"))
                if self.lang == "python" and typ in {"import_statement", "import_from_statement"}:
                    self.fn["_locals"].update(a[0] for a in imports([part], self.lang)["imports"])
                arity = conversion_arity(part) if self.lang == "go" else 0
                if typ in CALL or arity:
                    name, path, leaf = call_reference(part)
                    if not name:
                        continue
                    call = dict(name=name, **span(part), candidates=[], _path=path, _leaf=leaf,
                                _bind="variable:" + bound if part == origin and bound else selector(part),
                                _arguments=arguments(part))
                    if path and block_shadow(part, path[0], self.lang):
                        call["_shadowed"] = True
                    if arity:
                        call["_typeArity"] = arity
                    if condition:
                        call["condition"] = condition
                    if part.parent.type in AWAIT:
                        call["awaited"] = True
                    if self.lang in WEB and (token(part, "optional_chain") or token(part, "?.") or
                            any(n.type == "optional_chain" for n in walk(field(part, "function") or part,
                                                                        stop=CALL | FUNCTION))):
                        call.update(optional=True, _bind="")
                    if self.lang == "go" and (call["_bind"] == "variable:_" or
                                              part.parent.type == "expression_statement"):
                        call["_discarded"] = True
                    if part.parent.type in {"defer_statement", "go_statement"}:
                        call["mode"] = part.parent.type.split("_")[0]
                        self.unsupported("异步或延迟调用的执行顺序需复核")
                    if self.lang in {"java", "csharp"} and len(path) == 2:
                        receiver = path[0]
                        ancestor = part.parent
                        while ancestor and ancestor.type not in FUNCTION:
                            if (ancestor.type in {"enhanced_for_statement", "foreach_statement"} and
                                    text(field(ancestor, "name", "left")) == receiver and
                                    field(ancestor, "body").start_byte <= part.start_byte):
                                call["_receiver"] = ".".join(reference(field(ancestor, "type")))
                                break
                            ancestor = ancestor.parent
                    if ((self.lang in WEB and path and
                         (path[0] == "assert" or path in {("expect",), ("strictEqual",)})) or
                            (self.lang == "go" and self.fn["file"].endswith("_test.go") and len(path) > 1 and
                             leaf in {"Fatal", "Fatalf", "Error", "Errorf", "Fail", "FailNow"})):
                        self.fn["assertions"].append(dict(text=text(part), **span(part)))
                    calls.append(call)
                    self.fn["_calls"].append((call, calls))
                elif typ == "assert_statement" or (typ == "macro_invocation" and
                        text(field(part, "macro")) in {"assert", "assert_eq", "assert_ne", "debug_assert"}):
                    self.fn["assertions"].append(dict(text=text(part), **span(part)))
                elif typ in {"yield", "yield_expression", "yield_statement", "try_expression",
                             "await_for_expression", "goto_statement", "labeled_statement"}:
                    self.unsupported(f"含 {typ}，跳转或隐式退出需复核")
        if calls:
            item["calls"] = calls
        if branches:
            item["extraBranches"] = branches
        return item

    def sequence(self, nodes, result=False):
        out = []
        for i, node in enumerate(nodes):
            out.extend(self.lower(node, result and i == len(nodes) - 1))
        return out

    def lower(self, node, result=False):
        if node and node.type in OWNER and field(node, "name"):
            self.fn["_locals"].add(text(field(node, "name")))
        if not node or node.type in FUNCTION | OWNER | COMMENT:
            return []
        typ = node.type
        parts = children(node)
        if typ in BLOCK:
            return self.sequence(parts, result)
        if typ in {"expression_statement", "arrow_expression_clause", "else_clause"} and len(parts) == 1:
            return self.lower(parts[0], result and not (self.lang == "rust" and token(node, ";")))
        if typ in {"return_statement", "return_expression"}:
            value = unwrap(parts[0]) if len(parts) == 1 else None
            if value and value.type in IF | SWITCH | THROW:
                return self.lower(value, True)
            raw, key = literal(value)
            if len(parts) > 1:
                raw = ", ".join(map(text, parts))
            return [self.statement(node, "return", parts, value=(raw if parts else self.fn["_implicit"]), key=key)]
        if typ in THROW or (self.lang == "go" and typ == "call_expression" and reference(field(node, "function")) == ("panic",)):
            value = text(parts[0]) if typ in THROW and parts else text(node)
            return [self.statement(node, "raise", parts, value=value)]
        if typ in IF:
            return [self.condition(node, result)]
        if typ in SWITCH:
            return [self.switch(node, result)]
        if typ in LOOP:
            return self.loop(node)
        if typ in {"break_statement", "continue_statement", "break_expression", "continue_expression"}:
            if parts:
                self.unsupported("带标签的循环跳转需复核")
            return [self.statement(node, typ.split("_")[0])]
        if typ in TRY:
            if self.lang == "java" and typ == "try_statement" and (view := self.java_try(node, parts)):
                return [view]
            self.unsupported("异常捕获与清理顺序需复核")
            out = []
            for child in parts:
                if child.type in {"catch_clause", "except_clause", "finally_clause", "else_clause"}:
                    sub = children(child)
                    label = "finally" if child.type == "finally_clause" else "catch"
                    cond = " ".join(map(text, sub[:-1])) or child.type.split("_")[0]
                    out.append(self.statement(child, "catch", sub[:-1], branch=label, condition=cond,
                                              yes=self.lower(sub[-1])))
                else:
                    out.append(self.statement(child, "scope", yes=self.lower(child)))
            return out
        if typ in {"with_statement", "synchronized_statement", "lock_statement", "using_statement"}:
            self.unsupported("作用域退出时的清理和异常传播需复核")
            return [self.statement(node, "scope", parts[:-1], yes=self.lower(parts[-1]))]
        if result and typ not in {"let_declaration", "empty_statement"}:
            value, key = literal(unwrap(node))
            return [self.statement(node, "return", [node], value=value, key=key)]
        return [self.statement(node, "step", [node])]

    def java_try(self, node, parts):
        """Only a straight call sequence and a single handler that cannot fall through."""
        if len(parts) != 2 or parts[1].type != "catch_clause" or "_candidateCatch" in self.fn:
            return
        body, handler = parts
        steps = children(body)
        if not steps or not all(s.type == "expression_statement" and
                                [c.type for c in children(s)] == ["method_invocation"] for s in steps):
            return
        param = next((n for n in children(handler) if n.type == "catch_formal_parameter"), None)
        caught = next((n for n in children(param) if n.type == "catch_type"), None)
        statements = children(field(handler, "body"))
        if (len(children(caught)) != 1 or not statements or
                statements[-1].type not in {"return_statement", "throw_statement"}):
            return
        excluded = TRY | LOOP | SWITCH | {"break_statement", "continue_statement", "synchronized_statement"}
        if any(part.type in excluded for part in walk(handler, stop=FUNCTION | OWNER)):
            return
        self.fn["_candidateCatch"] = line(node)
        catch = self.statement(handler, "catch", [param], condition=f"catch ({text(param)})",
                               yes=self.sequence(statements))
        return dict(kind="try", line=line(node), end=line(node), text="try",
                    yes=self.sequence(steps), no=[catch])

    def loop(self, node):
        body = field(node, "body")
        header = next((n for n in children(node) if n.type == "for_clause"), node)
        init = field(header, "initializer", "init")
        updates = header.children_by_field_name("update") or header.children_by_field_name("increment")
        test = unwrap(field(header, "condition"))
        alt = field(node, "alternative")
        if alt:
            self.unsupported("循环 else 与提前跳出需复核")
        rest = [n for n in children(header) if n not in (body, alt, init) and n not in updates]
        cond = text(test) or " ".join(map(text, rest))
        binding = field(node, "left", "pattern", "name")
        iterable = field(node, "right", "value")
        if binding and iterable:
            op = ":" if node.type == "enhanced_for_statement" else "in"
            if node.type == "for_in_statement" and any(c.type == "of" for c in node.children):
                op = "of"
            cond = f"{text(binding)} {op} {text(iterable)}"
            self.fn["_locals"].update(bound_names(binding))
        loop = self.statement(node, "loop", [test] if test else rest,
                              branch="while" if node.type.startswith("while") else "for",
                              condition=cond or "true", infinite=not cond, constant=boolean(test),
                              doWhile=node.type == "do_statement", post=self.sequence(updates), yes=self.lower(body))
        return [*self.lower(init), loop, *self.lower(alt)]

    def condition(self, node, result, alternatives=None):
        cond, yes, no = branch_parts(node)
        no = no if alternatives is None else alternatives
        body = []
        fallback = False
        if no:
            child = unwrap(no[0], {"else_clause"})
            if child.type in IF:
                rest = no[1:] if child.type == "elif_clause" else None
                body = [self.condition(child, result, rest)]
                fallback = body[0]["fallback"]
            else:
                body = self.lower(child, result)
                fallback = True
        name, keys = comparison(cond)
        raw = text(unwrap(cond))
        return self.statement(node, "if", [field(node, "initializer"), cond],
                              condition=raw, selector=name, keys=keys, constant=boolean(cond),
                              coercive=self.lang == "python" or (self.lang in WEB and
                                  any(operator(n) == "==" for n in walk(cond, stop=CALL | FUNCTION))),
                              _predicate=predicate(cond),
                              fallback=fallback, yes=self.lower(yes, result), no=body)

    def switch(self, node, result):
        body = field(node, "body") or node
        value = unwrap(field(node, "value", "condition", "subject"))
        if node.type == "switch_expression" and self.lang == "csharp":
            value = children(node)[0]
        arms, dynamic = [], []
        for case in children(body):
            if case == value or case == field(node, "initializer"):
                continue
            labels, statements, default = arm_parts(case)
            for label in labels:
                if any(part.type in CALL for part in walk(label)):
                    dynamic.append(label)
                    self.unsupported("分流标签包含动态调用")
            guard_node = (field(case, "guard") or field(field(case, "pattern"), "condition") or
                          next((p for p in children(case) if p.type == "when_clause"), None))
            if guard_node:
                default = False
                dynamic.append(guard_node)
                statements = [n for n in statements if n != guard_node]
                self.unsupported("带条件的模式匹配需复核")
            values = [literal(n) for n in labels]
            fallthrough = case.type in {"switch_case", "switch_default", "switch_block_statement_group"}
            if self.lang == "go" and statements and "fallthrough_statement" in {p.type for p in children(statements[-1])}:
                fallthrough = True
            if case.type == "switch_section" and not statements:
                fallthrough = True
            arms.append(dict(default=default, labels=[text(n) for n in labels],
                             values=[v for v, _ in values], keys=[k for _, k in values],
                             operator="===" if self.lang in WEB else "==",
                             body=self.sequence(statements, result), fallthrough=fallthrough))
        return self.statement(node, "switch", [field(node, "initializer"), value, *dynamic],
                              branch="match" if node.type.startswith("match") else "switch",
                              condition=text(value) or "true", selector=selector(value), arms=arms,
                              _parameter=text(value) if value and value.type == "identifier" else "")


def functions(scopes, path, lang, diagnostics, exports, java_methods):
    counts = Counter()
    stack = []
    for node in scopes:
        while stack and stack[-1][0] <= node.start_byte:
            stack.pop()
        owner = stack[-1][1] if stack else ""
        if owner is None:
            continue
        if node.type in OWNER:
            name = ".".join(reference(field(node, "name", "type")))
            owner = ".".join(filter(None, (owner, name)))
        if node.type in FUNCTION and (body := field(node, "body")):
            name = declared_name(node)
            anonymous = not name
            if anonymous:
                name = f"<callback@{line(node)}:{node.start_point.column + 1}>"
            if node.has_error:
                diagnostics.append(dict(file=path, line=line(node), message=f"{name} 含语法错误，跳过此声明"))
                stack.append((node.end_byte, None))
                continue
            receiver = field(node, "receiver")
            self_name = ""
            if receiver and children(receiver):  # Go receiver belongs to the method, not its formal args.
                param = children(receiver)[0]
                self_name = text(field(param, "name"))
                owner = ".".join(reference(field(param, "type")))
            symbol = ".".join(filter(None, (owner, name)))
            counts[symbol] += 1
            if counts[symbol] > 1:
                symbol += "#" + str(counts[symbol])
            implicit = {"python": "None", "javascript": "undefined", "typescript": "undefined", "rust": "()"}
            fn = dict(id=path + "::" + symbol, file=path, symbol=symbol, language=lang,
                      public=not anonymous and public(node, lang, name), params=parameters(node), assertions=[],
                      _implicit=implicit.get(lang, "void"), _name=name, _owner=owner, _self=self_name,
                      _error=text(field(node, "result")) == "error", _locals=set(), _calls=[], **span(node))
            if static_member(node, lang):
                fn["_static"] = True
            if lang == "go":
                fn["_typeArity"] = go_generic_arity(node)
                for param in children(field(node, "type_parameters")):
                    fn["_locals"].update(text(n) for n in param.children_by_field_name("name"))
            for param in children(field(node, "parameters")):
                pattern = field(param, "pattern") or param
                if pattern.type in {"array_pattern", "object_pattern", "assignment_pattern", "tuple_pattern"}:
                    fn["_locals"].update(bound_names(pattern))
            if method := java_methods.get((node.start_byte, node.end_byte)):
                from java_index import method_signature
                if signature := method_signature(method):
                    fn["javaSignature"] = signature
                if method.get("guards"):
                    fn["guards"] = method["guards"]
                fn["_static"] = "static" in method["modifiers"]
                if missing := method.get("incompleteOverloads"):
                    # Keep the skipped declarations attached to their surviving
                    # sibling until all files, including callers, have been read.
                    fn["_overloads"] = dict(missing=missing, constructor=method["constructor"],
                                            arity=len(method["parameters"]), varargs=method.get("varargs", False))
            if any(c.type == "async" for c in node.children):
                fn["async"] = True
            if anonymous:
                fn["anonymous"] = True
                diagnostics.append(dict(file=path, line=line(node), message="匿名回调单独列出，调用时机需复核"))
            if lang in WEB and not owner:
                aliases = set(exports.get(name, ()))
                if node.parent.type == "export_statement" and token(node.parent, "default"):
                    aliases.add("default")
                elif fn["public"]:
                    aliases.add(name)
                fn["_exports"] = sorted(aliases)
                fn["public"] = bool(aliases) and not anonymous
            lower = Lower(fn)
            try:
                if node.type == "generator_function_declaration" or node.parent.type == "decorated_definition":
                    lower.unsupported("生成器或装饰器可能改变公开返回值")
                returns_value = lang == "rust" or body.type not in BLOCK
                if body.type == "arrow_expression_clause" and text(field(node, "returns")) == "void":
                    returns_value = False
                fn["body"] = lower.lower(body, returns_value)
                yield fn
            except (RecursionError, ValueError, IndexError) as exc:
                diagnostics.append(dict(file=path, line=line(node), message=f"{symbol} 暂不支持此语法，跳过声明 ({type(exc).__name__})"))
            owner = symbol
        stack.append((node.end_byte, owner))


def syntax_errors(root, path, last_line):
    stack = [root]
    while stack:
        node = stack.pop()
        if node.is_error or node.is_missing:
            yield dict(file=path, line=min(line(node), last_line), message="语法不完整，静态索引可能缺少声明")
        elif node.has_error:
            stack.extend(n for n in node.children if n.has_error)


def analyze(root: Path, paths: list[str]) -> dict:
    """Parse one snapshot, resolve only its declarations, then project normal flow."""
    root = Path(root).resolve()
    doc = dict(language="mixed", engine="tree-sitter", versions={}, functions=[], findings=[],
               diagnostics=[], _confidence="candidate")
    parsers, files, languages, go_modules = {}, {}, set(), {}
    for name in sorted(set(paths)):
        path = root / name
        if (PurePosixPath(name).is_absolute() or Path(name).is_absolute() or "\\" in name or
                not path.is_relative_to(root) or path.resolve() != path or not path.is_file()):
            raise ValueError(f"路径不在快照内或包含链接: {name}")
        if path.name == "go.mod":
            # Only the module declaration matters. Never run go, read replacements or fetch deps.
            manifest = path.read_text("utf-8-sig", errors="replace")
            entries = re.findall(r'^[ \t]*module[ \t]+(?:"([^"\s]+)"|([^"\s]+))[ \t]*(?://[^\n]*)?$',
                                 manifest, re.MULTILINE)
            if len(entries) == 1:
                quoted, plain = entries[0]
                go_modules[name[:-len("go.mod")]] = quoted or plain
            else:
                doc["diagnostics"].append(dict(file=name, line=1, message="未识别 Go 模块路径"))
            continue
        suffix = path.suffix.lower()
        lang = EXTENSIONS.get(suffix)
        if not lang:
            doc["diagnostics"].append(dict(file=name, line=1, message="通用语法树未支持该文件类型"))
            continue
        languages.add(lang)
        grammar = "tsx" if suffix == ".tsx" else lang
        if grammar not in parsers:
            parsers[grammar] = parser_for(grammar, doc["versions"])
        source = path.read_bytes()
        try:
            source.decode("utf8")
        except UnicodeDecodeError:
            doc["diagnostics"].append(dict(file=name, line=1, message="文件不是 UTF-8，未解析"))
            continue
        tree = parsers[grammar].parse(source)
        top = tree.root_node
        if top.has_error:
            doc["diagnostics"].extend(syntax_errors(top, name, max(1, len(source.splitlines()))))
        scopes, module, writes = declarations(parsers[grammar], top, lang)
        files[name] = imports(module, lang)
        files[name]["blocked"] = blocked_names(scopes, writes, lang)
        files[name]["changed"] = changed_exports(writes) if lang in WEB else set()
        java_methods = {}
        if lang == "java":
            from java_index import index_java_tree
            # A synchronized declaration belongs to this exact half-open byte span.
            # Never transfer guards to a caller or guess an overload by its name.
            try:
                java_methods, warnings = index_java_tree(top, name)
                doc["diagnostics"].extend(w for w in warnings if not w["message"].startswith("已隔离局部类"))
            except RecursionError:
                doc["diagnostics"].append(dict(file=name, line=1, message="Java 语法嵌套过深，跳过并发证据"))
        doc["functions"].extend(functions(scopes, name, lang, doc["diagnostics"], files[name]["exports"], java_methods))
    if len(languages) == 1:
        doc["language"] = languages.pop()
    resolve(doc, files, go_modules)
    return project(doc)
