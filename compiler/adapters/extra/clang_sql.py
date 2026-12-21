"""Bind the public SQLite C API by Clang declaration and local handle identity.

The sysroot includes the published header only. No database, dynamic library
or application header participates in identifying the trusted functions.
"""

import gzip
import hashlib
import json
from pathlib import Path
import re
import zlib

import clang.cindex as c
from clang_proofs import evaluate, free_value, integer, literal_index, strip, value_kind
from sql_hints import CHANNELS, hint

K = c.CursorKind
DIRECTORY = '/sysroot/sqlite'
API = DIRECTORY + '/sqlite3.h'
HEADER = 'e197a0c941cf52b0b6dddc4a9fa9a63802f376621014e5aa2f956246c0a47efb'
HEADER_BYTES = 700118


def overlay(work):
    try:
        with gzip.open(Path(__file__).with_name('sqlite3.h.gz'), 'rb') as stream:
            header = stream.read(HEADER_BYTES + 1)
    except (OSError, EOFError, zlib.error):
        raise RuntimeError('Unverified SQLite C API header') from None
    if len(header) != HEADER_BYTES or hashlib.sha256(header).hexdigest() != HEADER:
        raise RuntimeError('Unverified SQLite C API header')
    path = Path(work, 'sqlite3.h')
    path.write_bytes(header)
    return {'type': 'file', 'name': API, 'external-contents': str(path)}


def api(decl):
    return decl and decl.kind == K.FUNCTION_DECL and decl.location.file and decl.location.file.name == API


def literal(node):
    node = strip(node)
    if not node or node.kind != K.STRING_LITERAL:
        return
    # Clang has already concatenated adjacent literals and expanded macros.
    # Accept only a common, unambiguous subset of C and JSON escapes.
    raw = node.spelling
    if not raw.startswith('"') or re.search(r'\\(?!["\\nrt])', raw):
        return
    try:
        value = json.loads(raw)
        if isinstance(value, str) and '\0' not in value:
            return value
    except ValueError:
        return


def opaque(call, decl):
    """An unbound native callback can accept SQL directly or after a context."""
    name = (decl.spelling if decl else call.spelling).lower()
    if name not in CHANNELS:
        return
    for index, arg in enumerate(call.get_arguments()):
        if index > 1:
            break
        if value := literal(arg):
            return hint(name, value)


def pointer(decl):
    if not decl or decl.kind not in (K.VAR_DECL, K.PARM_DECL):
        return
    typ = decl.type.get_canonical()
    if typ.kind != c.TypeKind.POINTER:
        return
    rec = typ.get_pointee().get_declaration()
    if (
        rec
        and rec.spelling in ('sqlite3', 'sqlite3_stmt')
        and rec.location.file
        and rec.location.file.name == API
    ):
        return rec.spelling


class Sessions:
    def __init__(self, binary, unary):
        self.binary, self.unary = binary, unary
        self.allowed = set()
        self.opened = {}
        self.prepared = {}
        self.invalid = set()
        self.aliases = {}
        self.closed = {}
        self.actions = []
        self.doubts = []
        self.tick = 0

    def null(self, n):
        n = strip(n)
        if n and n.kind == K.CSTYLE_CAST_EXPR:
            n = strip(next(n.get_children(), None))
        return n and (
            n.kind in (K.CXX_NULL_PTR_LITERAL_EXPR, K.GNU_NULL_EXPR)
            or literal_index(n, self.binary, self.unary) == 0
        )

    def argument(self, n, expected, addr=False):
        ref = strip(n)
        if addr:
            if not ref or ref.kind != K.UNARY_OPERATOR or self.unary(ref) != '&':
                return
            ref = strip(next(ref.get_children(), None))
        if not ref or ref.kind != K.DECL_REF_EXPR or pointer(ref.referenced) != expected:
            return
        self.allowed.add(ref)
        var = ref.referenced
        if (
            var.kind != K.VAR_DECL
            or var.storage_class != c.StorageClass.NONE
            or var.semantic_parent.kind not in (K.FUNCTION_DECL, K.CXX_METHOD)
        ):
            return
        if addr and any(x.kind.is_expression() and not self.null(x) for x in var.get_children()):
            return
        key = var.get_usr()
        if addr and key in self.aliases:
            self.invalid.add(self.aliases[key])
            return
        return self.aliases.get(key, key)

    def alias(self, n):
        if (
            n.storage_class != c.StorageClass.NONE
            or n.semantic_parent.kind not in (K.FUNCTION_DECL, K.CXX_METHOD)
            or not (kind := pointer(n))
        ):
            return
        init = [c for c in n.get_children() if c.kind.is_expression()]
        if len(init) != 1:
            return
        ref = strip(init[0])
        if not ref or ref.kind != K.DECL_REF_EXPR or pointer(ref.referenced) != kind:
            return
        key = ref.referenced.get_usr()
        handle = self.aliases.get(key, key)
        if handle in self.opened or handle in self.prepared:
            self.aliases[n.get_usr()] = handle
            self.allowed.add(ref)

    def full_length(self, argument, sql):
        size = strip(argument)
        if not size:
            return False
        if size.kind == K.UNARY_OPERATOR and self.unary(size) == '-':
            return literal_index(next(size.get_children(), None), self.binary, self.unary) == 1
        if not sql:
            return False
        length = len(sql.encode())
        if size.kind == K.CXX_UNARY_EXPR and literal(next(size.get_children(), None)) == sql:
            # sizeof("...") refers to the byte array including its terminator.
            # Ask Clang for the value only on this side-effect-free form.
            result = evaluate(size)
            if result:
                try:
                    return value_kind(result) == 1 and integer(result) == length + 1
                finally:
                    free_value(result)
            return False
        return literal_index(size, self.binary, self.unary) in (length, length + 1)

    def unknown(self, where, owner, detail):
        self.doubts.append((where, owner, detail))

    def reference(self, n, where, owner):
        # The visitor reports a call before visiting its arguments.
        if n in self.allowed:
            return
        decl = n.referenced
        if api(decl):
            self.unknown(where, owner, 'escaped ' + decl.spelling)
        elif pointer(decl):
            key = decl.get_usr()
            self.invalid.add(self.aliases.get(key, key))
            self.unknown(where, owner, 'unverified handle use · ' + decl.spelling)

    def call(self, n, decl, where, owner):
        name = decl.spelling.removeprefix('sqlite3_')
        self.tick += 1
        args = list(n.get_arguments())
        selector = strip(next(n.get_children(), None))
        if not selector or selector.kind != K.DECL_REF_EXPR or selector.referenced != decl:
            return self.unknown(where, owner, 'indirect ' + name)
        self.allowed.add(selector)

        def take(i, kind='sqlite3', addr=False):
            return self.argument(args[i], kind, addr) if len(args) > i else None

        if name in ('open', 'open_v2') and len(args) in (2, 4):
            handle = take(1, addr=True)
            db = literal(args[0])
            if (
                handle
                and handle not in self.opened
                and db
                and re.fullmatch(r'(?:\./)?[A-Za-z0-9_-]+\.(?:db|sqlite3?)', db)
                and (
                    len(args) == 2
                    or (self.null(args[3]) and literal_index(args[2], self.binary, self.unary) in (1, 2, 6))
                )
            ):
                self.opened[handle] = (owner, self.tick, db.removeprefix('./'), where)
                return
            if handle:
                self.invalid.add(handle)
        elif name in ('prepare', 'prepare_v2', 'prepare_v3') and len(args) in (5, 6):
            db = take(0)
            stmt = take(len(args) - 2, 'sqlite3_stmt', True)
            sql = literal(args[1])
            full = self.full_length(args[2], sql)
            if (
                db
                and stmt
                and stmt not in self.prepared
                and full
                and self.null(args[-1])
                and (len(args) == 5 or self.null(args[3]))
            ):
                self.prepared[stmt] = (owner, self.tick, db, sql, where)
                return
            if stmt:
                self.invalid.add(stmt)
        elif name == 'exec' and len(args) == 5:
            handle = take(0)
            if handle and self.null(args[2]) and self.null(args[3]):
                self.actions.append((where, owner, self.tick, name, handle, literal(args[1])))
                return
        elif name == 'step' and len(args) == 1:
            if stmt := take(0, 'sqlite3_stmt'):
                self.actions.append((where, owner, self.tick, name, stmt, None))
                return
        elif name in ('close', 'close_v2', 'finalize'):
            if handle := take(0, 'sqlite3_stmt' if name == 'finalize' else 'sqlite3'):
                self.closed.setdefault(handle, self.tick)
                return
        elif name in (
            'changes',
            'changes64',
            'total_changes',
            'total_changes64',
            'errcode',
            'errmsg',
            'extended_errcode',
            'last_insert_rowid',
            'busy_timeout',
            'get_autocommit',
        ):
            if take(0):
                return
        elif name.startswith(('bind_', 'column_')) or name in (
            'reset',
            'clear_bindings',
            'data_count',
            'stmt_readonly',
        ):
            if take(0, 'sqlite3_stmt'):
                return
        elif name in ('libversion', 'libversion_number', 'sourceid', 'free', 'errstr', 'threadsafe'):
            return
        self.unknown(where, owner, 'unverified sqlite3_' + name)

    @staticmethod
    def location(site, detail, origin=None):
        if 'proof' in site:
            return site
        proof = dict(kind='framework', detail='SQLite C API · ' + detail)
        if origin:
            proof['origin'] = {k: origin[k] for k in ('file', 'line', 'column', 'end')}
        return dict(site, proof=proof)

    def finish(self):
        # Return values only. No Clang cursor survives a translation unit.
        for where, owner, tick, name, handle, sql in self.actions:
            db = handle
            origin = None
            start = tick
            if name == 'step':
                binding = self.prepared.get(handle)
                if binding and binding[0] == owner:
                    _, start, db, sql, origin = binding
                else:
                    db = None
            opened = self.opened.get(db)
            if (
                not opened
                or opened[0] != owner
                or not (opened[1] < start <= tick)
                or not sql
                or (name == 'step' and start == tick)
                or db in self.invalid
                or handle in self.invalid
                or any(self.closed.get(h, tick + 1) <= tick for h in (db, handle))
            ):
                self.unknown(where, owner, 'unverified sqlite3_' + name)
                continue
            yield (
                self.location(where, 'sqlite3_' + name, origin or opened[3]),
                owner,
                dict(database=opened[2], sql=sql, multi=name == 'exec'),
            )
        for where, owner, reason in self.doubts:
            yield self.location(where, reason), owner, dict(unbound=True)
