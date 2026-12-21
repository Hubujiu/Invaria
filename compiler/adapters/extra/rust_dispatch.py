"""Bounded proof of local Rust receiver identity, never class-hierarchy guessing."""

from collections import defaultdict
from rust_names import uses
from syntax import field, first, text, walk


def box_arguments(value):
    # Both branches must be closed. Do not mistake an if-let pattern, a
    # block with local bindings, or a wrapper function for a constructor.
    choices, pending = [], [value]
    for _ in range(64):
        if not pending:
            return choices
        node = pending.pop()
        if not node:
            return
        if node.type == 'if_expression':
            condition = field(node, 'condition')
            if not condition or any(n.type == 'let_condition' for n in walk(condition)):
                return
            pending.extend((field(node, 'consequence'), field(node, 'alternative')))
        elif node.type in ('else_clause', 'block', 'parenthesized_expression'):
            parts = [n for n in node.named_children if 'comment' not in n.type]
            if len(parts) != 1:
                return
            pending.append(parts[0])
        elif node.type == 'call_expression':
            fun = text(field(node, 'function'))
            params = field(node, 'arguments')
            if fun not in ('Box::new', 'std::boxed::Box::new', '::std::boxed::Box::new'):
                return
            if not params or params.named_child_count != 1 or len(choices) >= 16:
                return
            choices.append(params.named_children[0])
        else:
            return


def enclosure(node):
    parent = node.parent
    while parent and parent.type not in (
        'source_file',
        'impl_item',
        'trait_item',
        'mod_item',
        'function_item',
    ):
        parent = parent.parent
    return parent


def module_path(node, mod):
    path = ()
    while node:
        if node.type == 'mod_item':
            path = (text(field(node, 'name')),) + path
        node = node.parent
    return mod + path


class Methods:
    def __init__(self):
        self.types = set()
        self.traits = set()
        self.methods = defaultdict(list)
        self.names = set()
        self.functions = {}
        self.box_shadow = False
        self.other_impls = set()

    def binding(self, n):
        # Never infer the standard Box constructor from its spelling alone.
        # A possible re-export, local type or prelude override disables this
        # proof even when the conflicting item occurs in another source file.
        if self.box_shadow:
            return
        if n.type == 'use_declaration' and field(n, 'argument'):
            for path, name in uses(field(n, 'argument')):
                if name in ('Box', 'std', '*') and path != ('std', 'boxed', 'Box'):
                    self.box_shadow = True
        if n.type in (
            'struct_item',
            'trait_item',
            'type_item',
            'enum_item',
            'union_item',
            'mod_item',
            'type_parameter',
            'extern_crate_declaration',
        ):
            if text(field(n, 'alias') or field(n, 'name')).removeprefix('r#') in ('Box', 'std'):
                self.box_shadow = True

    def boxed(self, let, value, name):
        if self.box_shadow or name in self.other_impls or not value:
            return
        typ = field(let, 'type')
        if (
            not typ
            or typ.type != 'generic_type'
            or text(field(typ, 'type')) not in ('Box', 'std::boxed::Box', '::std::boxed::Box')
        ):
            return
        types = field(typ, 'type_arguments')
        if not types or types.named_child_count != 1:
            return
        dyn = types.named_children[0]
        trait = field(dyn, 'trait')
        if dyn.type != 'dynamic_type' or not trait or trait.type != 'type_identifier':
            return
        if options := box_arguments(value):
            return options, text(trait)

    def record(self, n, mod, name, target=None):
        if n.type in ('struct_item', 'trait_item'):
            key = module_path(n, mod) + (name,)
            if not any(a.type == 'function_item' for a in ancestors(n)):
                (self.types if n.type == 'struct_item' else self.traits).add(key)
            return
        container = enclosure(n)
        if not container or container.type not in ('impl_item', 'trait_item'):
            return
        params = field(n, 'parameters')
        if not params or not first(params, 'self_parameter'):
            return
        self.names.add(name)
        type_node = field(container, 'type')
        if container.type == 'impl_item' and (
            not type_node or type_node.type != 'type_identifier' or field(container, 'type_parameters')
        ):
            # An impl for a wrapper or a blanket impl may intercept the call
            # before autoderef reaches the method on the inner receiver.
            self.other_impls.add(name)
        # Resolve explicitly named, non-generic implementations only.
        if (
            not target
            or not type_node
            or type_node.type != 'type_identifier'
            or field(container, 'type_parameters')
        ):
            return
        cls = module_path(container, mod) + (text(type_node),)
        trait = text(field(container, 'trait'))
        arity = sum(x.type == 'parameter' for x in params.named_children)
        self.methods[cls, name].append((target, arity, trait))
        self.functions[target] = cls

    def inspect(self, g, node, site, caller, context, imports, local, locate):
        fun = field(node, 'function')
        if fun and fun.type == 'generic_function':
            fun = field(fun, 'function')
        if not fun or fun.type != 'field_expression':
            return
        name = text(field(fun, 'field')).removeprefix('r#')
        if name not in self.names:
            return

        boxed_trait = None

        def concrete(n, depth=0):
            nonlocal boxed_trait
            if not n or depth > 24:
                return
            if n.type == 'self':
                return self.functions.get(caller) if not boxed_trait else None
            if n.type == 'reference_expression':
                if boxed_trait:
                    return
                return concrete(field(n, 'value'), depth + 1)
            if n.type == 'parenthesized_expression':
                return concrete(
                    next((x for x in n.named_children if 'comment' not in x.type), None), depth + 1
                )
            if n.type == 'struct_expression':
                n = field(n, 'name')
            if not n or n.type not in ('identifier', 'type_identifier'):
                return
            key = text(n).removeprefix('r#')
            row = local(key, n)
            if row and n.type == 'identifier':
                var = row[2]
                if var.type == 'parameter':
                    return  # Type parameters can shadow nominal struct names.
                let = var.parent
                if (
                    let
                    and let.type == 'let_declaration'
                    and not first(let, 'mutable_specifier')
                    and field(let, 'pattern') == var
                    and not field(let, 'alternative')
                ):
                    value = field(let, 'value')
                    if box := self.boxed(let, value, name):
                        if boxed_trait:
                            return
                        elements, trait = box
                        boxed_trait = locate((trait,), context, imports)
                        choices = [concrete(inner, depth + 1) for inner in elements]
                        return choices if all(choices) else None
                    return concrete(value, depth + 1)
                return
            return locate((key,), context, imports)

        selected = concrete(field(fun, 'value'))
        options = selected if isinstance(selected, list) else [selected]
        args = field(node, 'arguments')
        matches = {}
        for cls in options:
            methods = self.methods.get((cls, name), ())
            if cls not in self.types or len(methods) != 1 or not args:
                break
            target, arity, trait = methods[0]
            compatible = not boxed_trait or (
                boxed_trait in self.traits and cls[:-1] + (trait,) == boxed_trait
            )
            if not compatible or sum('comment' not in x.type for x in args.named_children) != arity:
                break
            detail = ('<' + cls[-1] + ' as ' + trait + '>' if trait else cls[-1]) + '::' + name
            matches[target] = ('Box<dyn ' + trait + '> → ' if boxed_trait else '') + detail
        else:
            if len(matches) == 1:
                target, detail = next(iter(matches.items()))
                site.setdefault('proof', dict(kind='dispatch', detail=detail))
                g.ref(site, caller, target, 'call', resolution='rust-concrete')
                return True
            if len(matches) > 1:
                candidates = [
                    {k: g.ids[t][k] for k in ('name', 'file', 'line', 'column', 'end')}
                    for t in sorted(matches)
                ]
                if len({(c['file'], c['line'], c['column']) for c in candidates}) == len(matches):
                    proof = site.get('proof', dict(kind='dispatch', detail='Box<dyn ' + trait + '> · ' + name))
                    site['proof'] = dict(proof, candidates=candidates)
        g.problem(site, 'Unresolved Rust method dispatch ' + name)


def ancestors(n):
    while n.parent:
        n = n.parent
        yield n
