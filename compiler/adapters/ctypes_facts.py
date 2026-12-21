"""Static Python ctypes declarations for one explicit C ABI link domain.

No import of ctypes or target libraries. Only a literal handle, complete
function prototypes and exact scalar / fixed array in_dll shapes are modeled.
Every other use of a recognized handle, function or storage must be reported.
"""
import ast
import re


scalars = {
    'c_int8': 'i8', 'c_uint8': 'u8', 'c_byte': 'i8', 'c_ubyte': 'u8',
    'c_int16': 'i16', 'c_uint16': 'u16', 'c_short': 'i16', 'c_ushort': 'u16',
    'c_int32': 'i32', 'c_uint32': 'u32', 'c_int': 'i32', 'c_uint': 'u32',
    'c_int64': 'i64', 'c_uint64': 'u64', 'c_longlong': 'i64', 'c_ulonglong': 'u64',
    'c_float': 'f32', 'c_double': 'f64', 'c_char': 'char',
}


def literal(n):
    return n.value if isinstance(n, ast.Constant) else None


class Ctypes:
    def __init__(self, scope, files, graph, at, problem, libraries):
        self.scope, self.src, self.graph, self.at = scope, scope.src, graph, at
        self.problem = lambda n, msg: problem(self.src, n, 'ctypes: ' + msg)
        self.modules, self.handles, self.approved, self.imports = set(), {}, set(), set()
        self.functions, self.prototypes, self.storage = {}, {}, {}
        if 'ctypes' in files or any(k.startswith('ctypes.') for k in files):
            return  # A local ctypes module must not acquire stdlib privileges.
        for stmt in scope.statements:
            if isinstance(stmt, ast.Import):
                for alias in stmt.names:
                    if alias.name == 'ctypes':
                        self.imports.add(alias)
                        name = alias.asname or 'ctypes'
                        if scope.names[name] != {('import', 'ctypes')} or name in self.modules:
                            self.problem(stmt, 'ambiguous module ' + name)
                        self.modules.add(name)
            if not self.modules or not isinstance(stmt, ast.Assign) or len(stmt.targets) != 1:
                continue
            left, right = stmt.targets[0], stmt.value
            if isinstance(left, ast.Name):
                if not self.bind(left.id, right, libraries):
                    continue
            elif not (isinstance(left, ast.Attribute) and self.prototype(left, right)):
                continue
            self.approved.update(n for n in ast.walk(stmt) if isinstance(n, ast.Name))

    def scalar(self, n):
        if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name) and n.value.id in self.modules:
            return scalars.get(n.attr)

    def function(self, n):
        if isinstance(n, ast.Name):
            return self.functions.get(n.id)
        if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name) and n.value.id in self.handles:
            return n.value.id, n.attr

    def bind(self, name, value, libraries):
        if self.reserved(name) or len(self.scope.names[name]) != 1:
            return False
        fn = self.function(value)
        if fn:
            self.functions[name] = fn
            return True
        if not isinstance(value, ast.Call) or value.keywords or not isinstance(value.func, ast.Attribute):
            return False
        base, op, args = value.func.value, value.func.attr, value.args
        if op == 'CDLL' and isinstance(base, ast.Name) and base.id in self.modules and len(args) == 1:
            lib = literal(args[0])
            if not isinstance(lib, str) or not re.fullmatch(r'(?:\./)?[\w-]+\.so(?:\.\d+)*', lib):
                return False
            libraries.add(lib.removeprefix('./'))
            if len(libraries) > 1:
                self.problem(value, 'multiple library link domains')
            self.handles[name] = lib.removeprefix('./')
            return True
        if op == 'in_dll' and len(args) == 2 and isinstance(args[0], ast.Name) and args[0].id in self.handles:
            symbol = literal(args[1])
            shape = self.scalar(base)
            if isinstance(base, ast.BinOp) and isinstance(base.op, ast.Mult):
                elem, length = self.scalar(base.left), literal(base.right)
                if elem and type(length) is int and length > 0:
                    shape = f'[{elem};{length}]'
            if shape and isinstance(symbol, str) and symbol.isidentifier():
                self.storage[name] = symbol, shape, self.handles[args[0].id]
                return True
        return False

    def prototype(self, left, right):
        key = self.function(left.value)
        if not key or left.attr not in ('argtypes', 'restype'):
            return False
        proto = self.prototypes.setdefault(key, {})
        if left.attr in proto:
            self.problem(left, 'duplicate ' + left.attr)
            return False
        if left.attr == 'argtypes' and isinstance(right, (ast.List, ast.Tuple)):
            types = [self.scalar(t) for t in right.elts]
            if all(types):
                proto['argtypes'] = types
                return True
        if left.attr == 'restype':
            result = 'void' if isinstance(right, ast.Constant) and right.value is None else self.scalar(right)
            if result:
                proto['restype'] = result
                return True
        return False

    def reserved(self, name):
        return name in self.modules or name in self.handles or name in self.functions or name in self.storage

    def use(self, n, scope, caller, parents):
        if not isinstance(n, ast.Name) or not self.reserved(n.id):
            return False
        if n in self.approved:
            return True
        while scope is not self.scope:
            if n.id in scope.names:
                return False  # A lexical shadow, unrelated to the native handle.
            scope = scope.parent
        parent = parents[n]
        if not isinstance(n.ctx, ast.Load):
            self.problem(n, 'cannot rebind ' + n.id)
            return True
        if n.id in self.storage:
            symbol, shape, library = self.storage[n.id]
            kind, method = 'unknown', 'foreign reference'
            if ((shape.startswith('[') and isinstance(parent, ast.Subscript) and parent.value == n) or
                    (not shape.startswith('[') and isinstance(parent, ast.Attribute) and parent.attr == 'value')):
                if isinstance(parent.ctx, ast.Load):
                    kind, method = 'read', 'value'
                if isinstance(parent.ctx, ast.Store):
                    kind, method = 'write', 'set'
            self.request(n, caller, symbol, shape, library, kind, method)
            return True
        ref = parent if n.id in self.handles and isinstance(parent, ast.Attribute) else n
        fn, call = self.function(ref), parents[ref]
        if fn and isinstance(call, ast.Call) and call.func is ref:
            p = self.prototypes.get(fn, {})
            if ('restype' in p and 'argtypes' in p and len(call.args) == len(p['argtypes']) and
                    not call.keywords and not any(isinstance(a, ast.Starred) for a in call.args)):
                self.request(call, caller, fn[1], p['restype'] + '(' + ','.join(p['argtypes']) + ')',
                             self.handles[fn[0]], 'call')
            else:
                self.problem(call, 'missing explicit signature or mismatched arguments for ' + fn[1])
        else:
            self.problem(n, 'unsupported foreign declaration or reference ' + n.id)
        return True

    def request(self, n, caller, name, signature, library, kind, method=None):
        item = dict(self.at(self.src, n), abi='C', name=name, signature=signature, kind=kind, library=library)
        item['from'] = caller
        if method:
            item['method'] = method
        self.graph.setdefault('requires', []).append(item)
