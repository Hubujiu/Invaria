"""Evidence for a file-backed reader returned from a privately held array."""
from collections import defaultdict

from package_flow import unwrap
from package_go import arguments
from package_java import INPUTS, STREAMS, handle
from package_types import java_name, java_owner, modifiers
from resource_operands import operand
from syntax import field, first, text, walk


def indexed(n):
    parent = n.parent
    if parent.type == 'array_access' and field(parent, 'array') == n:
        return parent


def store(index):
    parent = index.parent
    if parent.type == 'assignment_expression' and field(parent, 'left') == index:
        return parent


def length(n):
    parent = n.parent
    return parent.type == 'field_access' and field(parent, 'object') == n and text(field(parent, 'field')) == 'length'


def reader_array(uses, decl):
    typ = field(decl, 'type')
    element = first(typ, 'type_identifier', 'scoped_type_identifier') if typ and typ.type == 'array_type' else None
    return element and java_name(element, uses.imports, uses.hidden) in INPUTS


def retain(uses, holder, ctor, var, name, construction):
    """One direct constructor store, no whole-array escape or element mutation."""
    assignments = []
    for statement in field(ctor, 'body').named_children:
        if statement.type == 'expression_statement' and (assignment := first(statement, 'assignment_expression')):
            lhs = field(assignment, 'left')
            if lhs.type == 'field_access' and text(field(lhs, 'object')) == 'this' and text(field(lhs, 'field')) == name:
                assignments.append(assignment)
    if len(assignments) != 1:
        return
    assignment = assignments[0]
    value = unwrap(field(assignment, 'right'))
    if not value or value.type != 'identifier' or text(field(assignment, 'operator')) != '=':
        return
    params = [p for p in field(ctor, 'parameters').named_children if 'comment' not in p.type]
    matches = [i for i, p in enumerate(params) if text(field(p, 'name')) == text(value)]
    if len(matches) != 1 or any(p.type == 'spread_parameter' for p in params) or \
            not reader_array(uses, params[matches[0]]) or not reader_array(uses, var.parent):
        return
    key = matches[0]
    param = field(params[key], 'name')
    root = holder
    while root.parent:
        root = root.parent
    class_name = text(field(holder, 'name'))
    # Private fields can still be accessed by another member of this nest.
    for n in walk(root):
        if n.type == 'object_creation_expression' and n != construction:
            cls = text(field(n, 'type')).partition('<')[0].rpartition('.')[2]
            if cls == class_name:
                return  # Another constructor argument could be memory-backed.
        if n.type == 'method_reference' and n.named_children and \
                text(n.named_children[0]).rpartition('.')[2] == class_name and text(n).endswith('new'):
            return
        if n.type == 'field_access' and text(field(n, 'field')) == name:
            if n == field(assignment, 'left'):
                continue
        elif n.type == 'identifier' and holder.start_byte <= n.start_byte < holder.end_byte:
            if n in (param, value, field(var, 'name')):
                continue
            if ctor.start_byte <= n.start_byte < ctor.end_byte and text(n) == text(value) and field(n.parent, 'field') != n:
                return
            if text(n) != name or field(n.parent, 'field') == n:
                continue
        else:
            continue
        if length(n) or n.parent.type == 'enhanced_for_statement' and field(n.parent, 'value') == n:
            continue
        index = indexed(n)
        if not index or store(index):
            return
    return key, len(params)


def source(creator, argument):
    """Require a fresh local array with a unique file-backed element store."""
    if not argument or argument.type != 'identifier':
        return
    name = text(argument)
    binding = creator.local(name, argument)
    if not binding:
        return
    var = creator.java_scope.locals.get((None, binding.offset, name))
    if not var or var.type != 'variable_declarator':
        return
    initial = unwrap(field(var, 'value'))
    if not initial or initial.type != 'array_creation_expression' or first(initial, 'array_initializer'):
        return
    stores = []
    for n in walk(field(creator.fn, 'body')):
        if n.type != 'identifier' or text(n) != name or n in (argument, field(var, 'name')) or length(n):
            continue
        index = indexed(n)
        if not index:
            return  # Includes passing, aliasing and replacing the array.
        if assignment := store(index):
            if assignment.end_byte > argument.start_byte or text(field(assignment, 'operator')) != '=':
                return
            # An allocation inside a deferred callback or another branch
            # need not run on the path that constructs this holder.
            parent = assignment.parent
            while parent and parent != field(creator.fn, 'body'):
                if parent.type not in ('block', 'expression_statement', 'for_statement', 'while_statement',
                                        'enhanced_for_statement', 'do_statement', 'try_statement',
                                        'try_with_resources_statement'):
                    return
                parent = parent.parent
            stores.append((field(index, 'index'), unwrap(field(assignment, 'right'))))
    if len(stores) != 1:
        return
    key, allocation = stores[0]
    if not key or not allocation or allocation.type != 'object_creation_expression':
        return
    ref = creator.operand(allocation)
    if STREAMS.get(handle(ref)) not in ('input', 'reader') or ref.alternatives or not (
            ref.value.get('symbol') or ref.value.get('result')):
        return
    return key, allocation, ref


class ReaderHandoffs:
    def __init__(self):
        self.returns = defaultdict(list)
        self.readers = []

    def observe(self, uses, value):
        if value.type == 'object_creation_expression' and not first(value, 'class_body'):
            owner = uses.java_scope.declared_type(field(value, 'type'))
            if owner:
                self.returns[owner].append((uses, value))

    def seal(self, g, definitions):
        emitted = set()
        for uses, value, name in self.readers:
            array = unwrap(field(value, 'array'))
            if not array:
                continue
            scope = uses.java_scope
            owner, var = scope.member(array)
            if not owner or owner != scope.frames[0].key or len(self.returns.get(owner, ())) != 1:
                continue
            field_name = text(field(var, 'name'))
            member = uses.members.get(field_name)
            if uses.shapes.get(member) != ('array',) or not {'private', 'final'} <= modifiers(var.parent):
                continue
            holder = scope.frames[0].node
            declarations = [c for c in field(holder, 'body').named_children if c.type == 'constructor_declaration']
            targets = definitions.get(owner+'.'+java_owner(holder)+'.<init>', ())
            if len(targets) != 1 or len(declarations) != 1 or 'private' not in modifiers(declarations[0]):
                continue
            creator, construction = self.returns[owner][0]
            args = arguments(construction)
            binding = retain(uses, holder, declarations[0], var, field_name, construction)
            if not binding or binding[1] != len(args):
                continue
            stored = source(creator, unwrap(args[binding[0]]))
            if not stored:
                continue
            key, allocation, ref = stored
            selection = unwrap(field(value, 'index'))
            if selection and selection.type == key.type == 'decimal_integer_literal' and text(key) != text(selection):
                continue
            for dep in (member, creator.caller, targets[0][0]):
                g.depend(uses.caller, dep)
            uses.send(value, ref, 'read', name+'.<return>', False, argument=array, resource='file',
                      operand=operand('file', 'contents'))
            if allocation not in emitted:
                emitted.add(allocation)
                g.depend(creator.caller, member)
                g.depend(creator.caller, targets[0][0])
                creator.send(allocation, ref, 'read', handle(ref)+'.<init>', False,
                             argument=arguments(allocation)[0], resource='file', operand=operand('file', 'contents'))
