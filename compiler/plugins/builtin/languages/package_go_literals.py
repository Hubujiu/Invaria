"""Go branch constants. Serialize only canonical, type-checked digests."""
from hashlib import sha256
import re
from typing import NamedTuple

from package_flow import unwrap
from package_types import type_parameters
from syntax import field, first, text


# Keep the portable subset of machine-sized integer constants. Wider values
# can be assigned only when the declaration fixes the corresponding width.
INTEGERS = {kind + bits: (int(bits or 32), kind == 'int')
            for kind in ('int', 'uint') for bits in ('', '8', '16', '32', '64')}
INTEGERS['uintptr'] = 32, False
ALIASES = {'byte': 'uint8', 'rune': 'int32'}
ESCAPES = {'a': 7, 'b': 8, 'f': 12, 'n': 10, 'r': 13, 't': 9, 'v': 11, '"': 34, '\\': 92}


class Scalar(NamedTuple):
    base: str
    identity: tuple

    def digest(self, value):
        if self.base == 'string' and isinstance(value, str):
            encoded = 's:' + value
        elif self.base == 'bool' and type(value) is bool:
            encoded = 'b:true' if value else 'b:false'
        elif self.base in INTEGERS and type(value) is int:
            bits, signed = INTEGERS[self.base]
            limit = 1 << (bits - int(signed))
            if value < (-limit if signed else 0) or value >= limit:
                return
            encoded = 'i:' + str(value)
        else:
            return
        return sha256(encoded.encode()).hexdigest()


def scalar(uses, typ, imports, hidden=()):
    """Follow local named scalar types, preserving distinct defined types."""
    identity, seen = None, set()
    while typ and typ.type == 'type_identifier' and len(seen) < 16:
        name = text(typ)
        if name in seen or name in hidden or name in imports or '.' in imports:
            return
        seen.add(name)
        key = (*uses.package, name)
        base = ALIASES.get(name, name)
        if base in INTEGERS or base in ('string', 'bool'):
            if key in uses.go.specs or uses.binding(name):
                return
            return Scalar(base, identity or (base,))
        spec = uses.go.specs.get(key)
        if not spec or uses.binding(name):
            return
        decl, imports = spec
        if type_parameters(decl):
            return
        if decl.type != 'type_alias' and identity is None:
            identity = key
        typ = field(decl, 'type')


def string_value(raw):
    if raw.startswith('`') and raw.endswith('`'):
        return raw[1:-1].replace('\r', '')
    if not raw.startswith('"') or not raw.endswith('"'):
        return
    # Go hex and octal escapes denote bytes, Unicode escapes denote code
    # points. Do not equate malformed UTF-8 with any replacement character.
    raw = raw[1:-1]
    parts, index = bytearray(), 0
    while index < len(raw):
        if raw[index] != '\\':
            parts.extend(raw[index].encode())
            index += 1
            continue
        if index + 1 >= len(raw):
            return
        kind = raw[index+1]
        index += 2
        if kind in ESCAPES:
            parts.append(ESCAPES[kind])
            continue
        octal = kind in '01234567'
        if octal:
            index -= 1
        width = 3 if octal else {'x': 2, 'u': 4, 'U': 8}.get(kind, 0)
        digits = raw[index:index+width]
        if len(digits) != width or not re.fullmatch('[0-7]+' if octal else '[0-9a-fA-F]+', digits):
            return
        value = int(digits, 8 if octal else 16)
        if octal or kind == 'x':
            if value > 255:
                return
            parts.append(value)
        elif value > 0x10ffff or 0xd800 <= value <= 0xdfff:
            return
        else:
            parts.extend(chr(value).encode())
        index += width
    try:
        return parts.decode()
    except UnicodeDecodeError:
        return


def literal(kind, raw):
    if kind == 'int_literal' and len(raw) <= 128:
        raw = raw.replace('_', '')
        try:
            return int(raw, 8 if re.match(r'^0[0-9]', raw) else 0)
        except ValueError:
            return
    if kind in ('interpreted_string_literal', 'raw_string_literal'):
        return string_value(raw)
    if kind in ('true', 'false'):
        return kind == 'true'


def locally_defined(uses, n):
    if uses.local(n.type, n) or n.type in uses.hidden:
        return True
    # The Go grammar also parses an identifier named true or false as a
    # literal on range/select/type-switch LHSs. Such slots do not enter
    # Scope.shadow's table of identifier nodes.
    parent = n.parent
    while parent:
        if parent.type in ('for_statement', 'communication_case', 'type_switch_statement'):
            clause = first(parent, 'range_clause', 'receive_statement') or parent
            left = field(clause, 'left') or field(clause, 'alias')
            if left and any(text(c) == n.type for c in left.named_children):
                return True
        parent = parent.parent
    return False


def value(uses, n, imports, ordinal=None):
    n = unwrap(n)
    if not n or n.has_error:
        return
    negative = False
    if n.type == 'unary_expression' and text(field(n, 'operator')) in ('+', '-'):
        negative = text(field(n, 'operator')) == '-'
        n = unwrap(field(n, 'operand'))
        if not n or n.type not in ('int_literal', 'iota'):
            return
    if n.type in ('true', 'false', 'iota'):
        if n.type in imports or '.' in imports or uses.binding(n.type) or (*uses.package, n.type) in uses.go.specs:
            return
        if ordinal is None and locally_defined(uses, n):
            return
    result = ordinal if n.type == 'iota' else literal(n.type, text(n))
    return -result if negative and result is not None else result


class Constants:
    def __init__(self):
        self.entries = {}
        self.groups = set()

    def register(self, target, decl, imports, name):
        if decl.type != 'const_spec':
            return
        group = decl.parent
        if group not in self.groups:
            self.groups.add(group)
            source, i = None, 0
            for spec in group.named_children:
                if spec.type != 'const_spec':
                    continue
                if field(spec, 'value'):
                    source = spec
                if source:
                    names = spec.children_by_field_name('name')
                    values = [v for v in field(source, 'value').named_children if 'comment' not in v.type]
                    if len(names) == len(values):
                        for key, atom in zip(names, values):
                            self.entries[spec, text(key)] = atom, field(source, 'type'), imports, i
                i += 1
        if (decl, name) in self.entries:
            self.entries[target] = self.entries[decl, name]

    def digest(self, uses, target, expected):
        entry = self.entries.get(target)
        if entry:
            atom, typ, imports, ordinal = entry
            if typ and scalar(uses, typ, imports) != expected:
                return
            digest = expected.digest(value(uses, atom, imports, ordinal))
            if digest:
                uses.g.depend(uses.caller, target)
            return digest

    def source(self, uses, n, expected):
        n = unwrap(n)
        if not n:
            return
        if n.type != 'identifier':
            return expected.digest(value(uses, n, uses.imports))
        name = text(n)
        if name in uses.hidden or name in uses.imports or '.' in uses.imports or uses.local(name, n) or \
                (*uses.package, name) in uses.go.specs:
            return
        ref = uses.binding(name)
        if ref:
            return self.digest(uses, ref['target'], expected)
