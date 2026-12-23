"""Callable boundaries and lexical bindings for the Java and Go CSTs."""
from collections import defaultdict
from typing import NamedTuple

from package_flow import emit, interface_method, method_owner, unwrap
from package_types import Origin, SHARED
from syntax import field, first, text, walk


LITERALS = ('lambda_expression', 'func_literal')
LOCAL_TYPES = ('class_declaration', 'record_declaration', 'enum_declaration')
SHADOWS = ('range_clause', 'receive_statement', 'type_switch_statement', 'enhanced_for_statement',
           'catch_formal_parameter', 'instanceof_expression', 'type_pattern', 'record_pattern_component')


def possible_rebindings(body, java):
    """Names whose incoming values cannot exclude another candidate.

    Inspect the full lexical tree, including writes through captured names.
    A same-named shadow can suppress precision but cannot establish stability.
    Writing a map entry or array element does not rebind the container.
    """
    if body.has_error:
        return None
    changed = set()
    for n in walk(body):
        if n.type in ('assignment_expression', 'assignment_statement', 'range_clause',
                      'receive_statement', 'short_var_declaration'):
            left = field(n, 'left')
            if not left:
                continue
            # A single-name := introduces a new binding. A multi-name :=
            # may reuse one or more existing locals, including parameters.
            if n.type == 'short_var_declaration' and left.named_child_count == 1:
                continue
            stack = [left]
        elif n.type in ('inc_statement', 'dec_statement', 'update_expression'):
            stack = list(n.named_children)
        elif not java and (n.type == 'selector_expression' or
                           n.type == 'unary_expression' and text(field(n, 'operator')) == '&'):
            # A method on a named Go type can take its receiver's address
            # implicitly. Its body may replace the value through that pointer.
            stack = [field(n, 'operand')]
        else:
            continue
        while stack:
            target = stack.pop()
            if target.type == 'identifier':
                changed.add(text(target))
            elif target.type in ('parenthesized_expression', 'expression_list'):
                stack.extend(target.named_children)
    return changed


def unstable(value):
    if value and value.get('stable'):
        return {k: v for k, v in value.items() if k != 'stable'}
    return value


def falls_through(arm):
    if arm.type not in ('switch_block_statement_group', 'expression_case', 'default_case'):
        return False
    last = arm
    while last and last.type in ('switch_block_statement_group', 'expression_case', 'default_case',
                                 'block', 'statement_list'):
        last = next((n for n in reversed(last.named_children) if 'comment' not in n.type), None)
    if arm.type == 'switch_block_statement_group':
        # A traditional Java switch continues unless the arm transfers control.
        return not last or last.type not in ('break_statement', 'return_statement', 'continue_statement',
                                             'throw_statement', 'yield_statement')
    # Go requires explicit fallthrough. Select and type switches never have it.
    return last and last.type == 'fallthrough_statement'


class Binding(NamedTuple):
    block: object
    offset: int
    shape: dict | None = None
    value: dict | None = None
    method: str | None = None
    receiver_alias: bool = False
    origin: Origin | None = None
    anonymous: object | None = None
    alternatives: tuple | None = ()
    declaration: object | None = None


def literal_symbol(g, file, n, owner, number):
    name = owner.partition('#')[2] + '.<lambda>@' + str(number)
    at = g.loc(file, n.start_byte, n.end_byte)
    target = g.symbol(at, name, 'function', False, node=n)
    if target:
        g.depend(owner, target)
    return target


def initialized_closure(g, file, decl, owner, java):
    value = unwrap(field(decl, 'value'))
    if not value or value.type not in LITERALS or len(decl.children_by_field_name('name')) != 1:
        return
    target = literal_symbol(g, file, value, owner, 1)
    if target:
        # The initializer stores a function. A later invocation can follow
        # this input, along with any other observed assignment to the field.
        at = g.loc(file, value.start_byte, value.end_byte)
        emit(g, at, file+'#<module>', 'store', dict(symbol=target), to=owner)
        return Scope(value, target, java)


class Scope:
    def __init__(self, fn, caller, java, parent=None):
        self.fn, self.caller, self.parent, self.java = fn, caller, parent, java
        self.body = field(fn, 'body')
        self.locals, self.closures, self.results = defaultdict(list), {}, []
        self.joins = {}
        self.changed = parent.changed if parent else possible_rebindings(self.body, java)
        if parent:
            self.instance, self.owner = parent.instance, parent.owner
        else:
            receiver, self.owner = method_owner(fn) if not java else (None, None)
            self.instance = Binding(self.body, 0)
            if receiver:
                self.locals[receiver].append(self.instance)

    def bind(self, name, row):
        # An alias can be rebound independently of its source parameter.
        # Do not mutate the source shared by other aliases or earlier uses.
        if self.changed is None or name in self.changed:
            origin = row.origin
            if origin:
                origin = origin._replace(value=unstable(origin.value),
                                         alternatives=tuple(map(unstable, origin.alternatives)))
            choices = row.alternatives
            value = unstable(row.value)
            if choices:
                choices = ()
                for other in map(unstable, row.alternatives):
                    if other != value and other not in choices:
                        choices += (other,)
            row = row._replace(value=value, origin=origin, alternatives=choices)
        self.locals[name].append(row)

    def lookup(self, name, node):
        scope = self
        while scope:
            for row in reversed(scope.locals.get(name, ())):
                block, offset = row.block, row.offset
                if offset <= node.start_byte and block.start_byte <= node.start_byte < block.end_byte:
                    return row
            scope = scope.parent

    def captured_rebind(self, name):
        outer = self.parent
        while outer:
            if any(row.block == self.instance.block and row.offset > self.fn.start_byte
                   for row in outer.locals.get(name, ())):
                return True
            outer = outer.parent
        return False

    def merge(self, old, new, end):
        # A receiver no longer has a single direct origin. Keep resource
        # alternatives on Origin and callable alternatives on the binding.
        previous = old if old.value or old.origin or old.receiver_alias or old is self.instance else new
        origin = previous.origin
        if not origin and previous.value and (shape := self.uses.shared_type(previous.value)):
            origin = Origin(previous.value, shape)
        choices = previous.alternatives
        if origin:
            origin = origin.merge(new.origin)
        elif choices is None or new.alternatives is None:
            choices = None
        else:
            for value in (new.value, *new.alternatives):
                if value and value != previous.value and value not in choices:
                    if len(choices) == 15:
                        choices = None  # No partial set presented as an entire dispatch.
                        break
                    choices += (value,)
        return previous._replace(offset=end, shape=None, origin=origin, alternatives=choices,
                                 receiver_alias=previous is self.instance or previous.receiver_alias)

    def replace(self, name, n, old, new):
        """A branch-local assignment only dominates the rest of its own arm."""
        # A preceding assignment may be visible only in this arm. A local
        # declared here must never update an outer name after the branch.
        declaration = old.declaration or old.block
        new = new._replace(declaration=declaration)
        child, branch = n, n.parent
        while branch and branch != self.body and branch != declaration:
            conditional = (branch.type == 'if_statement' and child in
                           (field(branch, 'consequence'), field(branch, 'alternative')))
            loop = branch.type in ('for_statement', 'while_statement', 'enhanced_for_statement',
                                   'do_statement') and child == field(branch, 'body')
            case = branch.type in ('select_statement', 'expression_switch_statement', 'type_switch_statement',
                                   'switch_block') and child.type in ('expression_case', 'type_case',
                                   'default_case', 'communication_case', 'switch_rule', 'switch_block_statement_group')
            if conditional or loop or case:
                # Delay the join until after the whole conditional. Otherwise
                # the first arm would supply a value inside its sibling.
                incoming = self.lookup(name, branch)
                if not incoming:
                    break
                self.bind(name, new._replace(block=child))
                if case and falls_through(child):
                    carry = self.merge(self.lookup(name, child) or incoming, new, child.end_byte)
                    arm = child
                    while arm and falls_through(arm):
                        arm = arm.next_named_sibling
                        while arm and 'comment' in arm.type:
                            arm = arm.next_named_sibling
                        if arm:
                            self.bind(name, carry._replace(block=arm))
                key = name, branch
                new = self.merge(self.joins.get(key, incoming), new, branch.end_byte)
                self.joins[key] = new
            elif not self.java and branch.type == 'for_statement':
                self.bind(name, new._replace(block=branch))
                new = self.merge(old, new, branch.end_byte)
                break
            child, branch = branch, branch.parent
        self.bind(name, new)

    def nodes(self):
        # The literal is evaluated here. Its body belongs to another function.
        stack = [self.body]
        while stack:
            n = stack.pop()
            if n.type == 'class_body':
                continue
            yield n
            if n.type not in LITERALS and n.type not in LOCAL_TYPES:
                stack.extend(reversed(n.named_children))

    def children(self, g, file):
        # Register before reading returns, calls and assignments. A literal
        # may be the input to its parent expression in the same CST walk.
        for n in self.nodes():
            if n.type not in LITERALS:
                continue
            target = literal_symbol(g, file, n, self.caller, len(self.closures) + 1)
            if target:
                self.closures[n] = target
                yield Scope(n, target, self.java, self)

    def parameters(self, imports, uses):
        self.uses = uses
        args = field(self.fn, 'parameters')
        index = 0
        for p in (args,) if args.type == 'identifier' else args.named_children:
            if 'comment' in p.type:
                continue
            if p.type == 'spread_parameter':
                name = field(first(p, 'variable_declarator'), 'name')
                self.locals[text(name)].append(Binding(self.body, 0))
                continue
            names = (p,) if p.type == 'identifier' else p.children_by_field_name('name')
            for name in names:
                value = None if 'variadic' in p.type else dict(owner=self.caller, index=index, stable=True)
                method = interface_method(p, imports) if self.java else None
                self.bind(text(name), Binding(self.body, 0, value=value, method=method))
                uses.param(p, name, index)
                index += 1
        # Go result names are local variables, with no corresponding argument
        # slot. A bare return can pass on the value of a single named result.
        result = field(self.fn, 'result')
        if result and result.type == 'parameter_list':
            for p in result.named_children:
                for ident in p.children_by_field_name('name'):
                    name = text(ident)
                    self.results.append(name)
                    self.locals[name].append(Binding(self.body, 0))

    def shadow(self, n):
        if n.type in ('range_clause', 'receive_statement', 'type_switch_statement'):
            names = field(n, 'alias') or field(n, 'left')
            if not names:
                return
            block = n if n.type == 'type_switch_statement' else n.parent
            offset = (field(n, 'value') or n).end_byte
            source = self.uses.operand(field(n, 'right')) if n.type == 'range_clause' else None
            for i, identifier in enumerate(c for c in names.named_children if 'comment' not in c.type):
                if identifier.type == 'identifier':
                    name = text(identifier)
                    row = self.lookup(name, n)
                    assigns = any(c.type == '=' for c in n.children)
                    if assigns and not row:
                        # A range/receive assigning to a package variable
                        # introduces no new local in its body.
                        continue
                    scope = row.block if assigns else block
                    origin = None
                    if i == 1 and source and len(source.shape) > 1 and source.shape[1] in SHARED - {'array'}:
                        origin = source.project(source.shape[1:])
                    value = origin.value if origin and not origin.value.get('literal') else None
                    updated = Binding(scope, offset, value=value, origin=origin)
                    if assigns:
                        # A range may be empty and select can take another arm.
                        self.replace(name, n, row, updated)
                    else:
                        self.bind(name, updated)
        else:
            pattern = n.type in ('type_pattern', 'record_pattern_component')
            name = first(n, 'identifier') if pattern else field(n, 'name')
            if name:
                # A pattern variable can remain in scope after a negated guard.
                block = self.body if pattern or n.type == 'instanceof_expression' else field(n, 'body') or n.parent
                self.locals[text(name)].append(Binding(block, name.start_byte))
