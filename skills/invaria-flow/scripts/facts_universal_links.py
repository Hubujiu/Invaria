"""Resolve syntax-level references within a caller-supplied file set only."""
from collections import defaultdict
from posixpath import basename, dirname, join, normpath, splitext


def family(language):
    return "web" if language in ("javascript", "typescript") else language


def imported_files(lang, path, module):
    """Return possible in-snapshot names. No package loaders or filesystem probes."""
    if family(lang) == "web" and module.startswith("."):
        base = normpath(join(dirname(path), module))
        if splitext(base)[1]:
            return {base}
        return {prefix + ext for prefix in (base, base + "/index")
                for ext in (".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts")}
    if lang == "python":
        level, parts = module
        base = "/".join(parts)
        if level:
            base = normpath(join(dirname(path), "../" * (level - 1), base))
        names = {base + ".py", base + "/__init__.py"}
        if not level and path.startswith("src/"):
            names.update("src/" + n for n in list(names))
        return names
    return set()


def recovered_overload(fn, call, target, diagnostics):
    """A missing method body must not make its sibling a proven unique target."""
    group = target["_overloads"]
    count = len(call["_arguments"])
    qualifier = call["_path"][:-1]
    static_only = not group["constructor"] and (
        (not qualifier and fn.get("_static")) or
        (qualifier and not call.get("_receiver") and ".".join(qualifier) == target["_owner"]))

    def accepts(decl):
        arity = decl["arity"]
        return arity is None or (count >= arity-1 if decl["varargs"] else count == arity)

    missing = next((item for item in group["missing"]
                    if accepts(item) and not (static_only and item["static"] is False)), None)
    possible = accepts(group) and not (static_only and not target.get("_static"))
    if not missing and possible:
        return [target], [target]
    reason = (f"同名重载声明不完整（{target['file']}:{missing['line']}）" if missing
              else "现有重载与调用形式不符")
    diagnostics.append(dict(file=fn["file"], line=call["line"],
                            message=f"{call['name']} 的{reason}，未绑定唯一目标"))
    return [], [target] if possible else []


def lexical_binding(fn, name, parents, nested):
    """Return local functions, () for an opaque binding, or None to continue at module scope."""
    while fn:
        if name in fn["params"] or name in fn["_locals"] or name == fn["_self"]:
            return ()
        local = nested.get((fn["file"], fn["symbol"], name))
        if local:
            return local
        fn = parents.get((fn["file"], fn["_owner"]))
    return None


def go_imports(files, go_modules):
    """Resolve implicit package names against declarations in this snapshot."""
    packages = defaultdict(set)
    for path, meta in files.items():
        if path.endswith(".go"):
            roots = [prefix for prefix in go_modules if path.startswith(prefix)]
            if roots:
                prefix = max(roots, key=len)
                meta["goPackage"] = join(go_modules[prefix], dirname(path[len(prefix):])).rstrip("/")
                if meta["package"] and not path.endswith("_test.go"):
                    packages[meta["goPackage"]].add(meta["package"])
    go_types = defaultdict(set)
    for path, meta in files.items():
        if path.endswith(".go"):
            go_types[dirname(path), meta["package"]].update(meta["blocked"])
            # The local spelling of an unaliased import is the package
            # declaration, which need not match the last path component.
            for module in meta["implicit"]:
                names = packages.get(module, ())
                if len(names) == 1:
                    alias = (next(iter(names)),)
                    meta["imports"][alias] = None if alias in meta["imports"] else (module, "")
    return go_types


def resolve(doc, files, go_modules):
    """Bind only unique matches with lexical, receiver or explicit import evidence."""
    go_types = go_imports(files, go_modules)
    by_name, exports = defaultdict(list), defaultdict(list)
    parents, nested = {}, defaultdict(list)
    for fn in doc["functions"]:
        by_name[family(fn["language"]), fn["_name"]].append(fn)
        parents[fn["file"], fn["symbol"]] = fn
        if fn["_owner"]:
            nested[fn["file"], fn["_owner"], fn["_name"]].append(fn)
        if fn["_name"] in files[fn["file"]]["changed"]:
            continue
        for name in fn.get("_exports", ()):
            exports[fn["file"], name].append(fn)

    def imported(lang, path, parts, pool):
        """Only a value import or an exported member of an imported namespace can match."""
        aliases = files[path]["imports"]
        prefix, leaf = parts[:-1], parts[-1]
        base = prefix or parts
        if aliases[base] is None or base in files[path]["blocked"] or parts in files[path]["blocked"]:
            return [], pool
        module, target = aliases[base]
        if (prefix and target) or (not prefix and not target):
            # Calling a module, or a method on an imported value.
            return [], pool
        if lang == "go":
            choices = [f for f in pool if not f["_owner"] and f["public"]]
            matches = [f for f in choices if files[f["file"]].get("goPackage") == module]
            return matches, [f for f in choices if files[f["file"]]["package"] == basename(module)]
        names = imported_files(lang, path, module)
        if family(lang) == "web" and len(names) == 1 and not names.intersection(files):
            stem, suffix = splitext(next(iter(names)))
            alt = {".js": ".ts", ".jsx": ".tsx", ".mjs": ".mts", ".cjs": ".cts"}.get(suffix)
            if alt:
                names.add(stem + alt)
        if family(lang) == "web":
            matches = [f for p in sorted(names) for f in exports.get((p, target or leaf), ())]
        else:
            matches = [f for f in by_name.get((family(lang), target or leaf), [])
                       if f["file"] in names and not f["_owner"]]
        return matches, matches

    def lookup(fn, call):
        lang, path = fn["language"], fn["file"]
        package, aliases = files[path]["package"], files[path]["imports"]
        parts, leaf = call["_path"], call["_leaf"]
        pool = by_name.get((family(lang), leaf), [])
        if not parts or call.get("_shadowed"):
            return [], pool
        prefix = parts[:-1]
        base = prefix or parts
        owner = fn["_owner"]
        receiver = prefix[0] if len(prefix) == 1 else ""
        current = ((lang in {"java", "csharp", "javascript", "typescript"} and receiver == "this")
                   or (lang == "python" and receiver in {"self", "cls"} and fn["params"][:1] == [receiver])
                   or (lang == "rust" and receiver in {"self", "Self"})
                   or (lang == "go" and receiver and receiver == fn["_self"]))
        if current:
            return [f for f in pool if owner and f["file"] == path and f["_owner"] == owner], pool
        if call.get("_receiver"):
            return [f for f in pool if f["_owner"] == call["_receiver"] and
                    files[f["file"]]["package"] == package], pool
        binding = lexical_binding(fn, base[0], parents, nested)
        if binding is not None:
            if not binding or prefix or call.get("_typeArity"):
                return [], pool if prefix else []
            return binding, binding
        if base[0] in files[path]["changed"]:
            return [], pool
        if arity := call.get("_typeArity"):
            if prefix or base in aliases or base in go_types[dirname(path), package]:
                return [], []
            local = [f for f in pool if not f["_owner"] and dirname(f["file"]) == dirname(path)
                     and files[f["file"]]["package"] == package]
            if len(local) == 1 and local[0].get("_typeArity") == arity:
                return local, local
            return [], []
        if base in aliases:
            return imported(lang, path, parts, pool)
        if len(prefix) == 1 and not owner and lang in {"python", "javascript", "typescript"}:
            blocked = files[path]["blocked"]
            decorator_hidden = lang == "python" and (("staticmethod",) in aliases or
                ("staticmethod",) in blocked or (*prefix, "staticmethod") in blocked)
            if prefix in blocked or parts in blocked or decorator_hidden:
                return [], pool
            local = [f for f in pool if f["file"] == path and f["_owner"] == prefix[0]]
            if len(local) == 1 and local[0].get("_static"):
                return local, local
            return [], pool
        if not prefix:
            for enclosing in [owner, ""]:
                if enclosing and enclosing == owner and lang in {"python", "go", "javascript", "typescript", "rust"}:
                    continue
                local = [f for f in pool if f["file"] == path and f["_owner"] == enclosing]
                if local:
                    return local, local
            if lang == "go":
                matches = [f for f in pool if not f["_owner"] and dirname(f["file"]) == dirname(path)
                           and files[f["file"]]["package"] == package]
                return matches, matches
        if prefix and lang in {"java", "csharp", "rust"}:
            matches = [f for f in pool if f["_owner"] == ".".join(prefix) and
                       (f["file"] == path or (lang != "rust" and files[f["file"]]["package"] == package))]
            return matches, pool
        return [], pool

    for fn in doc["functions"]:
        for call, siblings in fn["_calls"]:
            matches, possible = lookup(fn, call)
            if len(matches) == 1 and "_overloads" in matches[0]:
                matches, possible = recovered_overload(fn, call, matches[0], doc["diagnostics"])
            if call.pop("_typeArity", None) and len(matches) != 1:
                # Preserve calls inside the operand, but never publish an
                # ambiguous conversion itself as a call or a candidate edge.
                siblings.remove(call)
                continue
            if len(matches) == 1:
                target = matches[0]
                call["target"] = target["id"]
                if (fn["language"] in {"python", "rust"} and len(call["_path"]) > 1 and
                        target["params"] and target["params"][0] in {"self", "cls"}):
                    call["_arguments"].insert(0, "")
                if call.get("_discarded") and target["_error"]:
                    call["discardedError"] = True
            else:
                options = matches or possible
                call["candidates"] = sorted(f["id"] for f in options[:32])
                if len(options) > 32:
                    doc["diagnostics"].append(dict(file=fn["file"], line=call["line"],
                        message=f"{call['name']} 有 {len(options)} 个同名候选，仅列出前 32 个"))
            call.pop("_path")
            call.pop("_leaf")
            call.pop("_receiver", None)
            call.pop("_shadowed", None)
            call.pop("_discarded", None)
    for fn in doc["functions"]:
        for key in ("_calls", "_locals", "_owner", "_name", "_self", "_error", "_exports", "_static", "_typeArity",
                    "_overloads"):
            fn.pop(key, None)
