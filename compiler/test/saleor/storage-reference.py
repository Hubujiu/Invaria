"""Independent source checks for the five external writes in the frozen Saleor review.

Only parse Git blobs and selected members of the lock-verified wheel archives.
No imports from the project, settings evaluation, SDK calls or approvals.
"""
import argparse
import ast
import hashlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import tomllib
import zipfile

REVISION = "b53cd6818e1bfa31037f27285a248bd89aa1dd06"
FIXTURES = Path(__file__).parent
MODELS, CORE = "saleor/core/models.py", "saleor/core/__init__.py"
SETTINGS, PROVIDERS = "saleor/settings.py", "saleor/core/storages.py"
FIELDS = "django/db/models/fields/files.py"
STORAGE = "django/core/files/storage/"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def named(owner, name):
    [item] = [n for n in owner.body if isinstance(n, (ast.ClassDef, ast.FunctionDef)) and n.name == name]
    return item


def assigned(owner, name, value=None):
    [item] = [n for n in owner.body if isinstance(n, ast.Assign) and len(n.targets) == 1
              and ast.unparse(n.targets[0]) == name]
    if value is not None:
        assert ast.unparse(item.value) == value, name
    return item


def imported(owner, module, name, alias=None):
    [item] = [n for n in owner.body if isinstance(n, ast.ImportFrom)
              and "." * n.level + (n.module or "") == module
              and any((a.name, a.asname) == (name, alias) for a in n.names)]
    return item


def call(owner, name):
    [item] = [n for n in ast.walk(owner) if isinstance(n, ast.Call) and ast.unparse(n.func) == name]
    return item


def at(path, node):
    end = f"-{node.end_lineno}" if node.end_lineno != node.lineno else ""
    return f"{path}:{node.lineno}{end}"


def positions(source):
    data = (FIXTURES / "may-write-sites.json").read_bytes()
    review = json.loads((FIXTURES / "may-write-review.json").read_bytes())
    assert sha(data) == review["sitesSha256"]
    original = json.loads(data)
    assert original["saleor"] == REVISION
    rows = []
    for group in review["reviews"]:
        if not group.get("externalWrites"):
            continue
        assert group["externalWrites"] == ["private-storage"]
        for index in group["sites"]:
            entry = original["sites"][index-1]
            pos, method = entry["site"], entry["method"]
            assert method == group["method"]
            assert method in ("create_with_payload_file", "bulk_create_with_payload_files")
            tree = source(pos["file"])
            imported(tree, "....core.models", "EventPayload")
            [node] = [n for n in ast.walk(tree) if isinstance(n, ast.Call)
                      and (n.lineno, n.col_offset+1, n.end_lineno) == (pos["line"], pos["column"], pos["end"])
                      and ast.unparse(n.func) == "EventPayload.objects." + method]
            rows.append(dict(id=entry["id"], site=at(pos["file"], node), method=method))
    assert len(rows) == len({r["id"] for r in rows}) == 5
    return sorted(rows, key=lambda row: row["site"])


def payload(source):
    models, core = source(MODELS), source(CORE)
    imported(models, ".", "private_storage")
    imported(models, "django.core.files.base", "ContentFile")
    imported(models, "django.db", "models")
    model, manager = named(models, "EventPayload"), named(models, "EventPayloadManager")
    assigned(model, "objects", "EventPayloadManager()")
    single = named(manager, "create_with_payload_file")
    batch = named(manager, "bulk_create_with_payload_files")
    assigned(single, "obj", "super().create()")
    assert ast.unparse(call(single, "obj.save_payload_file")) == "obj.save_payload_file(payload)"
    assigned(batch, "created_objs", "self.bulk_create(objs)")
    [loop] = [n for n in batch.body if isinstance(n, ast.For)]
    assert ast.unparse(loop.target) == "(obj, payload_data)"
    assert ast.unparse(loop.iter) == "zip(created_objs, payloads, strict=False)"
    assert ast.unparse(call(loop, "obj.save_payload_file")) == "obj.save_payload_file(payload_data, save_instance=False)"
    assert call(batch, "self.bulk_update").lineno > loop.end_lineno
    field = assigned(model, "payload_file")
    assert ast.unparse(field.value.func) == "models.FileField"
    assert [ast.unparse(k.value) for k in field.value.keywords if k.arg == "storage"] == ["private_storage"]
    writer = named(model, "save_payload_file")
    assert ast.unparse(writer.args.defaults[-1]) == "True"
    save = call(writer, "self.payload_file.save")
    assert ast.unparse(save) == "self.payload_file.save(file_path, ContentFile(payload_bytes), save=save_instance)"
    imported(core, "django.utils.functional", "LazyObject")
    imported(core, "django.utils.module_loading", "import_string")
    imported(core, "django.conf", "settings")
    imported(core, "django.core.files.storage", "Storage")
    [decl] = [n for n in core.body if isinstance(n, ast.AnnAssign) and ast.unparse(n.target) == "private_storage"]
    assert ast.unparse(decl) == "private_storage: Storage = PrivateStorage()"
    proxy = named(core, "PrivateStorage")
    assert list(map(ast.unparse, proxy.bases)) == ["LazyObject"]
    setup = assigned(named(proxy, "_setup"), "self._wrapped", "_get_private_storage_class()()")
    selector = named(core, "_get_private_storage_class")
    assert ast.unparse(selector.args) == "import_path=None"
    assert ast.unparse(selector.body[0]) == "return import_string(import_path or settings.PRIVATE_FILE_STORAGE)"
    return {"model": MODELS+"#EventPayload", "field": "payload_file", "resource": CORE+"#private_storage",
            "managers": {m.name: at(MODELS, m) for m in (single, batch)}, "fieldDeclaration": at(MODELS, field),
            "save": at(MODELS, save), "declaration": at(CORE, decl), "setup": at(CORE, setup),
            "selector": at(CORE, selector), "setting": "PRIVATE_FILE_STORAGE"}


def dispatch(source):
    functional = "django/utils/functional.py"
    lazy = named(source(functional), "LazyObject")
    forwarded = assigned(lazy, "__getattr__", "new_method_proxy(getattr)")
    truth = assigned(lazy, "__bool__", "new_method_proxy(bool)")
    setup = call(named(source(functional), "new_method_proxy"), "self._setup")
    fields = source(FIELDS)
    field, wrapper = named(fields, "FileField"), named(fields, "FieldFile")
    assigned(field, "attr_class", "FieldFile")
    init = assigned(named(field, "__init__"), "self.storage", "storage or default_storage")
    target = assigned(named(wrapper, "__init__"), "self.storage", "field.storage")
    save = named(wrapper, "save")
    # The optional 'save' parameter guards the instance save, not the storage call.
    write = call(save, "self.storage.save")
    [guard] = [n for n in save.body if isinstance(n, ast.If) and ast.unparse(n.test) == "save"]
    assert write is assigned(save, "self.name").value and write.lineno < guard.lineno
    call(guard, "self.instance.save")
    imported(source(STORAGE+"__init__.py"), ".base", "Storage")
    base = named(source(STORAGE+"base.py"), "Storage")
    delegate = call(named(base, "save"), "self._save")
    return {"LazyObject.__getattr__": at(functional, forwarded), "LazyObject.__bool__": at(functional, truth),
            "proxySetup": at(functional, setup), "FileField.storage": at(FIELDS, init), "FieldFile.storage": at(FIELDS, target),
            "FieldFile.save": at(FIELDS, write), "ifSaveInstance": at(FIELDS, guard),
            "Storage.save": at(STORAGE+"base.py", delegate)}


def alternatives(source):
    settings, providers = source(SETTINGS), source(PROVIDERS)
    imported(providers, "django.conf", "settings")
    default = assigned(settings, "PRIVATE_FILE_STORAGE")
    branch = settings.body[settings.body.index(default)+1]
    imported(source("storages/base.py"), "django.core.files.storage", "Storage")
    base = named(source("storages/base.py"), "BaseStorage")
    assert list(map(ast.unparse, base.bases)) == ["Storage"]
    routes = []
    # The checks follow if / elif in source order. A condition is a name,
    # never a value read from the environment or inferred from the default.
    for name, module, cls, attr, sink in [
        ("S3MediaPrivateStorage", "s3", "S3Storage", "bucket_name", "obj.upload_fileobj"),
        ("GCSMediaPrivateStorage", "gcloud", "GoogleCloudStorage", "bucket_name", "file_object.blob.upload_from_file"),
        ("AzureMediaPrivateStorage", "azure_storage", "AzureStorage", "azure_container", "self.client.upload_blob"),
        (None, None, "FileSystemStorage", None, "_file.write"),
    ]:
        if name:
            assert isinstance(branch, ast.If) and isinstance(branch.test, ast.Name)
            key = branch.test.id
            origin = assigned(settings, key, f"os.environ.get('{key}')")
            choice = assigned(branch, "PRIVATE_FILE_STORAGE")
            path = "saleor.core.storages." + name
            sub = named(providers, name)
            param = assigned(named(sub, "__init__"), "self."+attr, "settings."+key)
            [parent] = list(map(ast.unparse, sub.bases))
            library = "storages.backends." + module
            chain = [sub, base]
            route = dict(whenTruthy=key, keySource=at(SETTINGS, origin), backendInput=at(PROVIDERS, param))
            if module == "s3":
                imported(providers, "storages.backends.s3boto3", parent)
                alias = "storages/backends/s3boto3.py"
                route["alias"] = at(alias, imported(source(alias), library, cls, parent))
                chain.append(named(source("storages/compress.py"), "CompressStorageMixin"))
            else:
                imported(providers, library, cls, parent if parent != cls else None)
            file = library.replace(".", "/") + ".py"
            imported(source(file), "storages.base", "BaseStorage")
            assert len(branch.orelse) <= 1
            branch = branch.orelse[0] if branch.orelse else None
        else:
            assert branch is None
            choice, path = default, "django.core.files.storage.FileSystemStorage"
            imported(source(STORAGE+"__init__.py"), ".filesystem", cls)
            file = STORAGE+"filesystem.py"
            imported(source(file), ".base", "Storage")
            chain = [named(source(STORAGE+"mixins.py"), "StorageSettingsMixin")]
            route = dict(whenTruthy=None)
        assert isinstance(choice.value, ast.Constant) and choice.value.value == path
        backend = named(source(file), cls)
        bases = ["Storage", "StorageSettingsMixin"] if not name else ["BaseStorage"]
        if module == "s3":
            bases.insert(0, "CompressStorageMixin")
        assert list(map(ast.unparse, backend.bases)) == bases
        for owner in [backend, *chain]:
            hooks = {"save", "__bool__", "__len__", "__call__"}
            if owner is not backend:
                hooks.add("_save")
            assert not any(isinstance(m, ast.FunctionDef) and m.name in hooks for m in owner.body)
        write = call(named(backend, "_save"), sink)
        routes.append({**route, "path": path, "setting": at(SETTINGS, choice),
                       "implementation": file+"#"+cls+"._save", "operation": sink, "site": at(file, write)})
    return routes


def verify(checkout, wheels):
    def git(path):
        return subprocess.check_output([shutil.which("git"), "--no-replace-objects", "-C", str(checkout),
                                        "show", "--no-textconv", "--no-ext-diff", REVISION+":"+path],
                                       env={"GIT_NO_LAZY_FETCH": "1"})

    lock = git("uv.lock")
    packages = tomllib.loads(lock.decode())["package"]
    archives, receipts = {}, {}
    for package, version in [("django", "5.2.20"), ("django-storages", "1.14.6")]:
        [item] = [p for p in packages if p["name"] == package]
        [wheel] = item["wheels"]
        filename = f"{package.replace('-', '_')}-{version}-py3-none-any.whl"
        assert item["version"] == version and wheel["url"].endswith("/"+filename)
        data = (wheels / filename).read_bytes()
        assert len(data) == wheel["size"] and "sha256:"+sha(data) == wheel["hash"], filename
        receipts[filename] = sha(data)
        archives[package.split("-")[-1]] = zipfile.ZipFile(io.BytesIO(data))

    trees = {}

    def source(path):
        if path not in trees:
            prefix = path.split("/")[0]
            data = git(path) if prefix == "saleor" else archives[prefix].read(path)
            trees[path] = ast.parse(data, filename=path)
        return trees[path]

    return {"saleor": REVISION, "lockSha256": sha(lock), "wheels": receipts,
            "mode": "static-possible-routes", "deployedBackend": None, "approved": False,
            "sites": positions(source), "payload": payload(source), "dispatch": dispatch(source),
            "firstTruthyOrFallback": alternatives(source)}


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    parser = argparse.ArgumentParser()
    parser.add_argument("--saleor", type=Path, required=True)
    parser.add_argument("--wheels", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(verify(args.saleor, args.wheels), indent=2))
