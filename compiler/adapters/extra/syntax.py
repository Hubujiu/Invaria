"""Shared Tree-sitter parse, diagnostics and byte to source position conversion."""
from importlib import import_module
from importlib.metadata import version
import re
from tree_sitter import Language, Parser
from graph import Graph


def walk(node):
    stack = [node]
    while stack:
        n = stack.pop()
        yield n
        stack.extend(reversed(n.named_children))


def first(n, *types):
    return next((c for c in n.named_children if c.type in types), None)


def field(n, name):
    return n.child_by_field_name(name)


def text(n):
    return n.text.decode() if n else ""


def header(node, body):
    """CST declaration tokens only. Keep literal spelling and omit trivia."""
    if not body:
        return None
    stack, parts = [node], []
    while stack:
        n = stack.pop()
        if n.start_byte >= body.start_byte or 'comment' in n.type:
            continue
        if n.child_count and not ('string' in n.type or n.type.endswith('_literal')):
            stack.extend(reversed(n.children))
        elif n.end_byte <= body.start_byte and n.end_byte > n.start_byte:
            parts.append(text(n))
    return ' '.join(parts)


def comment(node):
    prev = node.prev_named_sibling
    # In Ruby the comment on the first method can be attached to the
    # module, just before the body_statement that contains the method.
    if prev is None and node.parent and node.parent.type == 'body_statement':
        candidate = node.parent.prev_named_sibling
        if candidate and candidate.type == 'comment' and candidate.end_point.row + 1 == node.start_point.row:
            before = candidate.prev_named_sibling
            if not before or before.end_point.row < candidate.start_point.row:
                prev = candidate
    while prev and prev.type == 'attribute_item':
        prev = prev.prev_named_sibling
    if prev and 'comment' in prev.type:
        # The Lua grammar exposes the content without line or block
        # delimiters. Keep an intentional minus sign in the comment.
        body = field(prev, 'content')
        if body and body.type == 'comment_content':
            return text(body).removeprefix('- ').strip()
        return text(prev).strip().lstrip('/*# ').rstrip('*/ ').strip()
    return ""


def extract(profile, files):
    key = 'tree_sitter_' + ('c_sharp' if profile == 'csharp' else profile)
    package = import_module(key)
    language = Language(package.language_php() if profile == "php" else package.language())
    parser = Parser(language)
    engine = 'tree-sitter@' + version('tree-sitter') + '/' + profile + '@' + version(key)
    g = Graph(files, engine)
    roots = {}
    for file, data in g.sources.items():
        tree = parser.parse(data)
        # Kotlin grammar 1.1 can treat a comment before an indexed assignment
        # as an infix continuation of the previous val. Only mask spans the
        # grammar itself identified as comments. Preserve newlines and offsets.
        if profile == 'kotlin' and tree.root_node.has_error:
            clean = bytearray(data)
            for node in walk(tree.root_node):
                if node.type == 'block_comment':
                    clean[node.start_byte:node.end_byte] = re.sub(rb'[^\r\n]', b' ', node.text)
            if clean != data:
                retry = parser.parse(bytes(clean))
                if not retry.root_node.has_error:
                    tree = retry
        if tree.root_node.has_error:
            stack = [tree.root_node]
            while stack:
                n = stack.pop()
                if n.is_error or n.is_missing:
                    g.problem(g.loc(file, n.start_byte), profile + " parse error: " + n.type)
                else:
                    stack.extend(c for c in n.children if c.has_error)
        else:
            roots[file] = tree.root_node
    if profile == 'rust':
        from rust import analyze
        from rust_macros import expand
        analyze(g, roots, profile, *expand(g,roots,parser))
        if target:=g.data.pop('platform',None):
            for binding in g.data['provides']+g.data['requires']:
                binding['platform']=target
    else:
        from profiles import analyze
        analyze(g, roots, profile)
    return g.data
