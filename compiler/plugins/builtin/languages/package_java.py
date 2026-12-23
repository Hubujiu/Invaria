"""Lexically bound Java file handles, method candidates and delayed iterators."""
from collections import defaultdict, deque
from typing import NamedTuple

from graph import cst_fingerprint
from package_flow import unwrap
from package_go import arguments
from package_java_tasks import CALLABLE, POOLS, RUNNABLE
from package_paths import derived, qualified_call
from package_types import Origin, collection_imports, java_family, java_name, modifiers, qualified
from resource_operands import entry_transfer, joined, operand
from syntax import field, first, text


FILE = 'java.io.File'
LANG_TYPES = ('String', 'Object', 'Integer', 'Long', 'Double', 'Float', 'Byte', 'Short', 'Character', 'Boolean')
RANDOM = 'java.io.RandomAccessFile'
INPUT = 'java.io.FileInputStream'
OUTPUT = 'java.io.FileOutputStream'
READER = 'java.io.FileReader'
WRITER = 'java.io.FileWriter'
CHANNEL = 'java.nio.channels.FileChannel'
HANDLES = {FILE, RANDOM, INPUT, OUTPUT, READER, WRITER, CHANNEL}
ITERATORS = {'java.util.Iterator', 'java.util.ListIterator'}
ITERABLE = 'java.lang.Iterable'
PIPELINES = {'java.util.stream.' + name for name in ('Stream', 'IntStream', 'LongStream', 'DoubleStream', 'BaseStream')}
INPUTS = {INPUT, READER, 'java.io.InputStream', 'java.io.Reader'}
OUTPUTS = {OUTPUT, WRITER, 'java.io.OutputStream', 'java.io.Writer'}
MEMORY_STREAMS = {'java.io.'+name for name in ('ByteArrayInputStream', 'ByteArrayOutputStream',
                                              'StringReader', 'StringWriter', 'CharArrayReader', 'CharArrayWriter')}
# The wrapper types alone say nothing about their backing store. Follow only
# an explicit allocation over a handle whose origin is already known.
WRAPPERS = {
    'java.io.BufferedInputStream': ('input', (1, 2)), 'java.io.DataInputStream': ('input', (1,)),
    'java.io.BufferedOutputStream': ('output', (1, 2)), 'java.io.DataOutputStream': ('output', (1,)),
    'java.io.InputStreamReader': ('input', (1, 2)), 'java.io.OutputStreamWriter': ('output', (1, 2)),
    'java.io.BufferedReader': ('reader', (1, 2)), 'java.io.BufferedWriter': ('writer', (1, 2))
}
STREAMS = {
    INPUT: 'input', OUTPUT: 'output', READER: 'reader', WRITER: 'writer',
    'java.io.BufferedInputStream': 'input', 'java.io.DataInputStream': 'input',
    'java.io.BufferedOutputStream': 'output', 'java.io.DataOutputStream': 'output',
    'java.io.InputStreamReader': 'reader', 'java.io.OutputStreamWriter': 'writer',
    'java.io.BufferedReader': 'reader', 'java.io.BufferedWriter': 'writer'
}
CONSTRUCTORS = {FILE: (1,), RANDOM: (2,), INPUT: (1,), OUTPUT: (1, 2), READER: (1, 2), WRITER: (1, 2, 3)}


def java_imports(imports, wildcards, package_types):
    wildcards = set(wildcards) - {'java.lang'}
    if wildcards - {'java.io', 'java.nio.channels', 'java.util', 'java.util.concurrent', 'java.nio.file',
                    'java.util.stream'}:
        return imports
    collection_imports(imports, wildcards - {'java.io', 'java.nio.channels', 'java.util.stream'}, package_types)
    if 'Runnable' not in package_types:
        imports.setdefault('Runnable', RUNNABLE)
    if 'Iterable' not in package_types:
        imports.setdefault('Iterable', ITERABLE)
    for name in sorted(HANDLES | ITERATORS | PIPELINES | INPUTS | OUTPUTS | MEMORY_STREAMS |
                       WRAPPERS.keys() | POOLS.keys() | {CALLABLE}):
        namespace, _, short = name.rpartition('.')
        if namespace in wildcards and short not in package_types:
            imports.setdefault(short, name)
    # Extra type-only bindings support overload checks. They cannot shadow
    # a method or static import with the same spelling in ordinary lookup.
    types = dict(imports)
    for short in (*LANG_TYPES, 'System'):
        if short not in package_types:
            types.setdefault(short, 'java.lang.' + short)
    if 'java.util' in wildcards:
        for short in ('Arrays', 'Collections'):
            if short not in package_types:
                types.setdefault(short, 'java.util.' + short)
    return types


def inherited_names(roots):
    """A member type inherited from a local base can hide a JDK import."""
    declarations = {'class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration'}
    derived_types, hidden = defaultdict(set), defaultdict(set)
    pending = deque()
    for root in roots.values():
        pkg = first(root, 'package_declaration')
        package = text(pkg.named_children[-1]) if pkg else ''
        explicit, wildcards = {}, set()
        for imp in root.named_children:
            if imp.type == 'import_declaration':
                name = text(imp.named_children[0])
                if first(imp, 'asterisk'):
                    wildcards.add(name)
                else:
                    explicit[name.rpartition('.')[2]] = name
        stack = [(root, package)]
        while stack:
            body, scope = stack.pop()
            for cls in body.named_children:
                if cls.type not in declarations or not (nested := field(cls, 'body')):
                    continue
                name = text(field(cls, 'name'))
                owner = qualified(scope, name)
                stack.append((nested, owner))
                if scope != package and 'private' not in modifiers(cls):
                    pending.append((scope, name))
                for clause in (field(cls, 'superclass'), field(cls, 'interfaces'), first(cls, 'extends_interfaces')):
                    if not clause:
                        continue
                    for base in (first(clause, 'type_list') or clause).named_children:
                        raw = text(base.named_children[0] if base.type == 'generic_type' else base)
                        head, dot, tail = raw.partition('.')
                        if dot:
                            derived_types[raw].add(owner)
                        if head in explicit:
                            derived_types[explicit[head]+dot+tail].add(owner)
                        for namespace in wildcards:
                            derived_types[qualified(namespace, raw)].add(owner)
                        prefix = scope
                        while True:
                            derived_types[qualified(prefix, raw)].add(owner)
                            if prefix == package:
                                break
                            prefix = prefix.rpartition('.')[0]
    # Suppress a contract on any matching source-visible base. This is
    # only a shadow check; it never grants a type or an invocation.
    while pending:
        base, name = pending.popleft()
        for child in derived_types.get(base, ()):
            if name not in hidden[child]:
                hidden[child].add(name)
                pending.append((child, name))
    return hidden


def java_shape(decl, name, imports, hidden):
    category = java_family(decl, name, imports, hidden)
    if category == 'collection' and java_name(field(decl, 'type'), imports, hidden).endswith('Set'):
        return 'collection', 'set'
    if category == 'map' and name.parent.type == 'variable_declarator' and 'final' in modifiers(decl):
        init = unwrap(field(name.parent, 'value'))
        if init and init.type == 'object_creation_expression' and not first(init, 'class_body') and \
                java_name(field(init, 'type'), imports, hidden) == 'java.util.LinkedHashMap':
            args = arguments(init)
            if len(args) == 3 and (order := unwrap(args[2])) and order.type == 'true':
                return 'map', 'access_order'
    if category == 'reference' and (typ := field(decl, 'type')):
        cls = java_name(typ, imports, hidden)
        if cls in HANDLES:
            # Keep the carrier as a value slot. Only an operation projects
            # ::file or ::directory, so assigning a field is not file I/O.
            return 'stream', cls
    return category,


def handle(ref):
    if ref and ref.category == 'stream' and len(ref.shape) == 2:
        return ref.shape[1]


def java_alias(origin):
    # A constructor with a dynamic path keeps its receiver type but has
    # no transfer value. After a branch, keep any identifiable paths and
    # never tag an empty placeholder as a derived file or directory.
    if not origin.alternatives:
        return origin
    values = [v for v in origin.values if v]
    values.sort(key=lambda v: bool(v.get('literal')))
    return origin._replace(value=values[0] if values else {}, alternatives=tuple(values[1:]))


class Factory(NamedTuple):
    index: int | None
    source: tuple | None
    relation: str | None = None
    path: tuple | None = None
    variant: tuple | None = None
    allocation: object = None
    separate: bool = False


def child_path(fn, allocation, root, child, index=None, source=None):
    # Keep apart distinct templates sharing a parent and a dynamic name.
    # A constant prefix/suffix added to another factory's complete path
    # makes a separate sibling, regardless of the literal's spelling.
    child = unwrap(child)
    if not child:
        return
    key = (fn.parent, cst_fingerprint(root), cst_fingerprint(field(fn, 'parameters')))
    variant = None
    if child.type == 'binary_expression' and text(field(child, 'operator')) == '+':
        left, right = (unwrap(field(child, side)) for side in ('left', 'right'))
        if left and right:
            for literal, base in ((left, right), (right, left)):
                if literal.type == 'string_literal' and text(literal) != '""':
                    variant = (*key, cst_fingerprint(base))
    # A virtual override may select a different root or naming convention.
    owner = fn.parent.parent
    exact = owner.type == 'class_declaration' and ('final' in modifiers(owner) or
            bool({'private', 'final', 'static'} & modifiers(fn)))
    return Factory(index, source, joined([child]) or 'derived', (*key, cst_fingerprint(child)), variant,
                   allocation if exact and index is None and not fn.has_error else None)


def separate_paths(g, factories):
    known = defaultdict(list)
    for target, (_, spec) in factories.items():
        if spec and spec.path:
            known[spec.path].append(target)
    for target, (shape, spec) in factories.items():
        if spec and spec.variant in known:
            for sibling in known[spec.variant]:
                g.depend(target, sibling)
            # A fixed factory may provide a separate path value. A virtual
            # factory only establishes the receiver type and an open call.
            factories[target] = shape, spec._replace(separate=True) if spec.allocation else None


def factory_parameter(fn, shape, imports, hidden):
    # Project a single return of an unchanged parameter at the call site.
    # The union of every caller's paths would conflate unrelated opens.
    body = [c for c in field(fn, 'body').named_children if 'comment' not in c.type]
    if len(body) != 1 or body[0].type != 'return_statement' or body[0].named_child_count != 1:
        return
    expr = unwrap(body[0].named_children[0])
    if not expr or fn.has_error:
        return
    parent_path, relation = False, None
    expected = (shape,)
    if expr.type == 'object_creation_expression':
        name = java_name(field(expr, 'type'), imports, hidden)
        args = arguments(expr)
        parent_path = name == FILE and len(args) == 2
        valid = parent_path or len(args) in CONSTRUCTORS.get(name, ())
        if shape != ('stream', name) or not valid or first(expr, 'class_body'):
            return
        allocation = expr
        expr = unwrap(args[0])
        expected = (('string',),) if name == FILE and not parent_path else (('string',), ('stream', FILE))
    elif expr.type == 'method_invocation':
        method, args = text(field(expr, 'name')), arguments(expr)
        if shape == ('stream', CHANNEL) and method == 'getChannel' and not args:
            expected = tuple(('stream', name) for name in (RANDOM, INPUT, OUTPUT))
        elif 'static' not in modifiers(fn):
            return
        elif shape == ('file',) and method == 'toPath' and not args:
            expected = (('stream', FILE),)
        elif shape == ('stream', FILE) and method == 'toFile' and not args:
            expected = (('file',),)
        elif shape == ('file',) and method in ('normalize', 'toAbsolutePath', 'resolve', 'getParent') and \
                len(args) == int(method == 'resolve'):
            if method == 'resolve':
                relation = joined(args, resets=True) or 'derived'
            elif method == 'getParent':
                relation = 'parent'
        else:
            return
        expr = unwrap(field(expr, 'object'))
    if not expr or expr.type not in ('identifier', 'field_access'):
        return
    params = [p for p in field(fn, 'parameters').named_children if 'comment' not in p.type]
    for i, p in enumerate(params):
        name = field(p, 'name')
        if text(name) == text(expr):
            if (source := java_shape(p, name, imports, hidden)) in expected:
                return child_path(fn, allocation, expr, args[1], i, source) if parent_path else Factory(i, source, relation)
            return
    # A single expression under a receiver field is independent of the
    # child name. Keep the result edge so an edit to the root invalidates
    # the caller, and let lexical lookup prove the actual binding.
    if parent_path:
        return child_path(fn, allocation, expr, args[1])


def factory_origin(uses, target, n, depth):
    shape, spec = uses.factories[target]
    if spec and spec.index is None:
        uses.g.depend(uses.caller, target)
        return Origin(dict(result=target), shape)
    if spec:
        base = uses.operand(arguments(n)[spec.index], depth+1)
        if base and base.value and (base.shape == spec.source or
                                    spec.source == ('file',) and base.shape == ('path',)):
            uses.g.depend(uses.caller, target)
            if shape == ('file',):
                return derived(base, 'file', 'directory' if spec.relation else 'file', spec.relation)
            if spec.relation:
                base = derived(base, 'stream', 'directory', spec.relation)
            return base.project(shape)
    # The method still returns a handle. A factory with unknown semantics
    # does not authorize reusing the paths supplied to other calls.
    return Origin({}, shape)


def java_origin(uses, n, depth):
    args = arguments(n)
    if n.type == 'object_creation_expression':
        name = java_name(field(n, 'type'), uses.imports, uses.hidden)
        if not args or first(n, 'class_body') or uses.local(text(field(n, 'type')).partition('.')[0], n):
            return
        if name in WRAPPERS:
            expected, arities = WRAPPERS[name]
            if len(args) not in arities:
                return
            base = uses.operand(args[0], depth+1)
            if STREAMS.get(handle(base)) == expected:
                return base.project(('stream', name))
        elif name == FILE and len(args) == 2:
            parent = uses.operand(args[0], depth+1)
            if not parent and (root := unwrap(args[0])) and (target := uses.java_scope.outer_field(root)):
                uses.g.depend(uses.caller, target)
                parent = Origin(dict(symbol=target, declared=True), uses.shapes[target])
            if parent and parent.value and (parent.category == 'string' or handle(parent) == FILE):
                return derived(parent, 'stream', 'directory', joined(args[1:])).project(('stream', FILE))
            return Origin({}, ('stream', FILE))
        elif len(args) in CONSTRUCTORS.get(name, ()):
            base = uses.operand(args[0], depth+1)
            if base and (base.category == 'string' or name != FILE and handle(base) == FILE):
                return base.project(('stream', name))
            # A dynamic pathname still gives a typed receiver, e.g. for
            # renameTo(destination). It cannot identify a source location.
            return Origin({}, ('stream', name))
        return
    obj, method = field(n, 'object'), text(field(n, 'name'))
    if method == 'open' and args and qualified_call(uses, obj, method) == CHANNEL + '.open':
        base = uses.operand(args[0], depth+1)
        if base and base.category in ('file', 'path'):
            return base.project(('stream', CHANNEL))
    if not obj or args or method not in ('getChannel', 'toPath', 'toFile', 'getPath', 'getAbsolutePath',
                                        'getAbsoluteFile', 'getParent', 'getParentFile'):
        return
    base = uses.operand(obj, depth+1)
    if not base or not base.value:
        return
    if method == 'getChannel' and handle(base) in (RANDOM, INPUT, OUTPUT):
        return base.project(('stream', CHANNEL))
    if method == 'toPath' and handle(base) == FILE:
        # A later Path parameter can hide its Java File carrier. Preserve
        # the storage domain so an I/O operation cannot target the value slot.
        return derived(base, 'path', 'file')
    if handle(base) == FILE and method in ('getPath', 'getAbsolutePath', 'getAbsoluteFile'):
        return base.project(base.shape if method == 'getAbsoluteFile' else ('string',))
    if handle(base) == FILE and method in ('getParent', 'getParentFile'):
        shape = base.shape if method == 'getParentFile' else ('string',)
        return derived(base, shape[0], 'directory', 'parent').project(shape)
    if method == 'toFile' and base and base.category in ('file', 'path'):
        return base.project(('stream', FILE))


def methods(names, *arities):
    return dict.fromkeys(names.split(), arities)


DATA_READS = {**methods('readBoolean readByte readUnsignedByte readShort readUnsignedShort readChar '
                        'readInt readLong readFloat readDouble readLine readUTF', 0), 'readFully': (1, 3)}
DATA_WRITES = methods('writeBoolean writeByte writeShort writeChar writeInt writeLong writeFloat writeDouble '
                      'writeBytes writeChars writeUTF', 1)
READS = {
    FILE: methods('exists isFile canRead canWrite canExecute lastModified length', 0),
    RANDOM: {**DATA_READS, 'read': (0, 1, 3), 'length': (0,)},
    CHANNEL: {'read': (1, 2, 3), 'size': (0,)},
    'input': {'read': (0, 1, 3), 'readNBytes': (1, 3), 'readAllBytes': (0,), 'transferTo': (1,)},
    'reader': {'read': (0, 1, 3), 'transferTo': (1,)}
}
WRITES = {
    FILE: {**methods('createNewFile delete setReadOnly', 0), **methods('setReadable setWritable setExecutable', 1, 2),
           **methods('setLastModified renameTo', 1)},
    RANDOM: {**DATA_WRITES, 'setLength': (1,), 'write': (1, 3)},
    CHANNEL: {'write': (1, 2, 3), 'truncate': (1,)},
    'output': {'write': (1, 3)}, 'writer': {'write': (1, 3), 'append': (1, 3)}
}
DIRECTORIES = {**methods('isDirectory mkdir mkdirs', 0), 'list': (0, 1), 'listFiles': (0, 1)}


def handle_operand(name, method, receiver, effect):
    if name == FILE:
        if method in DIRECTORIES:
            action = 'entries' if method in ('list', 'listFiles') else 'ancestors' if method == 'mkdirs' else 'node'
            return operand('directory', action)
        if method == 'renameTo':
            return operand('path', 'node', 'source' if receiver else 'destination')
        return operand('file' if method in ('createNewFile', 'isFile') else 'path')
    role = None
    if method in ('transferTo', 'transferFrom'):
        role = 'source' if effect == 'read' else 'destination'
    return operand('file', 'node' if method in ('size', 'length') else 'contents', role)


def java_effects(uses, n, obj, method, ref):
    if ref and ref.shape == ('map', 'access_order') and len(arguments(n)) == {'get': 1, 'getOrDefault': 2}.get(method):
        # A successful access moves the entry to the end of this exact
        # LinkedHashMap. A miss (or accessing the last entry) need not.
        # Keep the ordinary lookup evidence independently of this write.
        uses.send(n, ref, 'write', 'java.util.LinkedHashMap.'+method, False,
                  contract=dict(basis='protocol', role='receiver'))
    name = handle(ref)
    if not name:
        return
    args = arguments(n)
    role = STREAMS.get(name, name)
    moving = [] if name == FILE and method == 'renameTo' else None

    def report(value, arg, effect, domain='file'):
        # A handle over a child path designates its parent directory. A
        # branch can merge that handle with a direct file handle, and the
        # designation still matters when no caller supplies a known root.
        for source in value.values:
            if source:
                kind = 'directory' if source.get('resourceKind') == 'directory' else domain
                ref = value._replace(value=source, alternatives=())
                operation = uses.send(n, ref, effect, name+'.'+method, False, argument=arg, resource=kind,
                                      operand=handle_operand(name, method, arg == obj, effect))
                if moving is not None:
                    moving.append(operation)

    if name == FILE and len(args) in DIRECTORIES.get(method, ()):
        report(ref, obj, 'write' if method in ('mkdir', 'mkdirs') else 'read', 'directory')
    elif name == CHANNEL and len(args) == 3 and method in ('transferTo', 'transferFrom'):
        sending = method == 'transferTo'
        arg = args[2 if sending else 0]
        other = uses.operand(arg)
        report(ref, obj, 'read' if sending else 'write')
        if handle(other) == CHANNEL:
            report(other, arg, 'write' if sending else 'read')
    elif len(args) in READS.get(role, {}).get(method, ()) or \
            name == 'java.io.DataInputStream' and len(args) in DATA_READS.get(method, ()) or \
            name == 'java.io.BufferedReader' and method == 'readLine' and not args:
        report(ref, obj, 'read')
        if method == 'transferTo':
            other = uses.operand(args[0])
            if STREAMS.get(handle(other)) == ('writer' if role == 'reader' else 'output'):
                report(other, args[0], 'write')
    elif len(args) in WRITES.get(role, {}).get(method, ()) or \
            name == 'java.io.DataOutputStream' and len(args) in DATA_WRITES.get(method, ()):
        report(ref, obj, 'write')
        if moving is not None:
            other = uses.operand(args[0])
            if handle(other) == FILE:
                report(other, args[0], 'write')
                entry_transfer(moving)
    else:
        return
    return True


def deferred_result(uses, n):
    if uses.fn.type != 'method_declaration' or not (typ := field(uses.fn, 'type')):
        return
    if field(uses.fn, 'dimensions'):
        return
    expressions = [c for c in n.named_children if 'comment' not in c.type]
    if len(expressions) != 1 or not (value := unwrap(expressions[0])) or value.type == 'null_literal':
        return
    handoffs = uses.java_scope.index.handoffs
    handoffs.observe(uses, value)
    name = java_name(typ, uses.imports, uses.hidden)
    if name in ITERATORS or name == ITERABLE:
        message = 'Iterator consumption is deferred'
    elif name in PIPELINES:
        message = 'Stream evaluation is deferred until a terminal operation'
    elif name in INPUTS or name in OUTPUTS or name in WRAPPERS:
        # A stream may escape without being consumed here. Its declared
        # interface cannot establish backing storage or a real file access.
        if value.type == 'object_creation_expression' and not first(value, 'class_body') and \
                java_name(field(value, 'type'), uses.imports, uses.hidden) in MEMORY_STREAMS:
            return
        if value.type == 'method_invocation' and not arguments(value) and qualified_call(
                uses, field(value, 'object'), text(field(value, 'name'))) in (
                    'java.io.InputStream.nullInputStream', 'java.io.OutputStream.nullOutputStream',
                    'java.io.Reader.nullReader', 'java.io.Writer.nullWriter'):
            return
        kind = 'read' if name in INPUTS or STREAMS.get(name) in ('input', 'reader') else 'write'
        if kind == 'read' and value.type == 'array_access':
            handoffs.readers.append((uses, value, name))
        if kind == 'read' and value.type == 'object_creation_expression':
            # Opening a file and handing its reader to a caller permits
            # a later read. Neither an unused allocation nor an arbitrary
            # InputStream expression identifies a file.
            ref = uses.operand(value)
            if ref and ref.value and STREAMS.get(handle(ref)) in ('input', 'reader'):
                uses.send(value, ref, 'read', handle(ref)+'.<init>', False,
                          argument=arguments(value)[0], resource='file', operand=operand('file', 'contents'))
        message = 'Returned ' + name + ' may be used to ' + kind + ' after the method returns'
    else:
        return
    site = uses.g.loc(uses.file, n.start_byte, n.end_byte)
    uses.g.problem({**site, 'from': uses.caller}, message, 'unmodeled-boundary')
