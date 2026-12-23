"""Callable boundaries and lexical bindings for the Java and Go CSTs."""
from collections import defaultdict
from typing import NamedTuple

from package_flow import emit, interface_method, method_owner, unwrap
from syntax import field, first, text


LITERALS = ('lambda_expression', 'func_literal')
LOCAL_TYPES = ('class_declaration', 'record_declaration', 'enum_declaration')
SHADOWS = ('range_clause', 'receive_statement', 'type_switch_statement', 'enhanced_for_statement',
           'catch_formal_parameter', 'instanceof_expression', 'type_pattern', 'record_pattern_component')


class Binding(NamedTuple):
    block: object
    offset: int
    shape: dict | None = None
    value: dict | None = None
    method: str | None = None
    receiver_alias: bool = False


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
        if parent:
            self.instance, self.owner = parent.instance, parent.owner
        else:
            receiver, self.owner = method_owner(fn) if not java else (None, None)
            self.instance = Binding(self.body, 0)
            if receiver:
                self.locals[receiver].append(self.instance)

    def lookup(self, name, node):
        scope = self
        while scope:
            for row in reversed(scope.locals.get(name, ())):
                block, offset = row.block, row.offset
                if offset <= node.start_byte and block.start_byte <= node.start_byte < block.end_byte:
                    return row
            scope = scope.parent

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
                value = None if 'variadic' in p.type else dict(owner=self.caller, index=index)
                method = interface_method(p, imports) if self.java else None
                self.locals[text(name)].append(Binding(self.body, 0, value=value, method=method))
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
            for identifier in names.named_children:
                if identifier.type == 'identifier':
                    name = text(identifier)
                    row = self.lookup(name, n)
                    scope = row.block if row and any(c.type == '=' for c in n.children) else block
                    self.locals[name].append(Binding(scope, offset))
        else:
            pattern = n.type in ('type_pattern', 'record_pattern_component')
            name = first(n, 'identifier') if pattern else field(n, 'name')
            if name:
                # A pattern variable can remain in scope after a negated guard.
                block = self.body if pattern or n.type == 'instanceof_expression' else field(n, 'body') or n.parent
                self.locals[text(name)].append(Binding(block, name.start_byte))
