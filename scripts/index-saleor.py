"""Build a compact, read-only map from one verified Git tree. No Saleor code runs."""
import ast
import gzip
import json
import pathlib
import subprocess

root = pathlib.Path(__file__).resolve().parents[1]
repo = root / "output/sources/saleor"
dest = root / "vendor/saleor-index.json.gz"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=repo).decode("utf8").strip()


rev = git("rev-parse", "HEAD")
if git("status", "--porcelain", "--untracked-files=no"):
    raise RuntimeError("Refusing to index a modified tracked tree")
files = git("ls-files", "-z").strip("\0").split("\0")
modules = {}
for i, path in enumerate(files):
    if path.endswith(".py"):
        key = path[:-3].removesuffix("/__init__").replace("/", ".")
        modules[key] = i

core = {
    "saleor/graphql/checkout/mutations/checkout_complete.py",
    "saleor/checkout/complete_checkout.py",
    "saleor/warehouse/management.py",
    "saleor/warehouse/reservations.py",
    "saleor/warehouse/tests/test_stock_management.py",
    "saleor/warehouse/tests/test_stock_availability.py",
    "saleor/graphql/order/utils.py",
    "saleor/warehouse/models.py",
    "saleor/warehouse/availability.py",
    "saleor/warehouse/lock_objects.py",
    "saleor/order/actions.py",
    "saleor/checkout/utils.py",
    "saleor/checkout/models.py",
    "saleor/payment/models.py",
    "saleor/order/models.py",
    "saleor/product/models.py",
    "saleor/webhook/models.py",
    "saleor/account/models.py",
    "saleor/graphql/order/mutations/order_cancel.py",
    "README.md",
    "LICENSE",
}
# Embed the cited files for the whole functional catalog, even when offline.
catalog = json.loads(subprocess.check_output(
    ["node", "--input-type=module", "-e", "import {project} from './model/saleor.mjs';console.log(JSON.stringify(project))"],
    cwd=root, encoding="utf8",
))
if catalog["pin"] != rev:
    raise RuntimeError("Business catalog points to a different version")
anchor_requests, anchors = {}, {}
for key, step in catalog["steps"].items():
    if "historical" in step:
        continue
    locations = [(step["file"], step["line"], step["match"])]
    locations.extend((f"saleor/{f}.py", line, match) for f, line, match in step.get("extraSource", []))
    for f, line, match in locations:
        core.add(f)
        anchor_requests.setdefault(f, []).append((key, line, match))


def locate_anchors(tree, path, lines):
    """Keep expression spans separate from candidate enclosing functions."""
    nodes = [n for n in ast.walk(tree) if hasattr(n, "lineno") and getattr(n, "end_lineno", None)]
    result = []
    for key, line, match in anchor_requests[path]:
        assert match and match in lines[line - 1], (path, line, match)
        hit = [n for n in nodes if n.lineno <= line <= n.end_lineno]
        func = min((n for n in hit if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))),
                   key=lambda n: n.end_lineno - n.lineno)
        # A call argument or assignment may span several lines. Changes to
        # neighboring statements are a weaker relation and labeled as such.
        leaf = min((n for n in hit if isinstance(n, ast.stmt)), key=lambda n: n.end_lineno - n.lineno)
        end = leaf.end_lineno
        if isinstance(leaf, (ast.If, ast.While)):
            end = leaf.test.end_lineno
        elif hasattr(leaf, "body") and isinstance(leaf.body, list) and leaf.body:
            end = max(leaf.lineno, leaf.body[0].lineno - 1)
        lo, hi = (leaf.lineno, end) if leaf.lineno <= line <= end else (line, line)
        result.append(dict(id=key, line=line, lo=lo, hi=hi, symbol=func.name,
                           start=func.lineno, end=func.end_lineno))
    return result

edges, code, errors, sizes = {}, {}, [], []
declarations, samples, typing_only = {}, {}, {}
count = 0
for i, path in enumerate(files):
    if not path.endswith(".py") and path not in core:
        sizes.append(0)
        continue
    source = (repo / path).read_text(encoding="utf-8-sig")
    if path in core:
        code[path] = source
    sizes.append(len(source.splitlines()))
    if not path.endswith(".py"):
        continue
    try:
        tree = ast.parse(source, path)
    except SyntaxError:
        errors.append(path)
        continue
    count += 1
    lines = source.splitlines()
    if path in anchor_requests:
        anchors[path] = locate_anchors(tree, path, lines)
    # Keep one accurate source anchor per GraphQL implementation. Merely
    # living under a mutations/ directory does not make a file an entry point.
    if path.startswith("saleor/graphql/") and "/mutations" in path and "/tests/" not in path:
        classes = [
            [node.name, node.lineno] for node in tree.body
            if isinstance(node, ast.ClassDef) and any(
                isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef))
                and child.name in {"perform_mutation", "mutate"} for child in node.body
            )
        ]
        if classes:
            declarations[i] = classes
    # Only filter direct positive TYPE_CHECKING guards from route suggestions.
    # The complete index still includes all static dependencies.
    guarded = set()
    for branch in ast.walk(tree):
        if isinstance(branch, ast.If) and (
            isinstance(branch.test, ast.Name) and branch.test.id == "TYPE_CHECKING" or
            isinstance(branch.test, ast.Attribute) and branch.test.attr == "TYPE_CHECKING"
        ):
            for stmt in branch.body:
                guarded.update(child.lineno for child in ast.walk(stmt)
                               if isinstance(child, (ast.Import, ast.ImportFrom)))
    folder = path.split("/")[:-1]
    deps = {}
    for node in ast.walk(tree):
        names = []
        if isinstance(node, ast.Import):
            names = [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom):
            prefix = folder[:len(folder) + 1 - node.level] if node.level else []
            base = ".".join(prefix + ([node.module] if node.module else []))
            for alias in node.names:
                sub = base + "." + alias.name
                names.append(sub if sub in modules else base)
        for name in names:
            target = modules.get(name)
            if target is not None and i != target:
                prev = deps.get(target)
                if prev is None or (node.lineno in guarded, node.lineno) < (prev in guarded, prev):
                    deps[target] = node.lineno
    if deps:
        edges[i] = sorted(deps.items())
        samples[i] = {n: lines[n - 1].strip()[:200] for n in sorted(set(deps.values()))}
        if guarded.intersection(deps.values()):
            typing_only[i] = sorted(guarded.intersection(deps.values()))

assert set(anchors) == set(anchor_requests)
payload = dict(rev=rev, anchors=anchors, files=files, sizes=sizes, code=code, parsed=count, edges=edges,
               total=sum(len(v) for v in edges.values()), errors=errors,
               declarations=declarations, samples=samples, typingOnly=typing_only,
               source="https://github.com/saleor/saleor")
dest.write_bytes(gzip.compress(json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode(), mtime=0))
print(rev, "files", len(files), "parsed", count, "edges", payload["total"], "errors", len(errors),
      "core", len(code), "bytes", dest.stat().st_size)
