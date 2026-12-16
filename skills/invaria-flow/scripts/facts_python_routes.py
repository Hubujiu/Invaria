"""Source-backed HTTP registrations. A local declaration never implies a deployed URL."""
import ast
from collections import defaultdict
from dataclasses import dataclass
from pathlib import PurePosixPath
import re


CONSTRUCTORS = {
    "fastapi.FastAPI", "fastapi.applications.FastAPI", "fastapi.APIRouter", "fastapi.routing.APIRouter",
    "flask.Flask", "flask.app.Flask", "flask.Blueprint", "flask.blueprints.Blueprint",
}
VERBS = {"get", "post", "put", "delete", "patch"}
DECORATORS = {"flask": VERBS | {"route"}, "fastapi": VERBS | {"route", "api_route", "head", "options", "trace"}}
REGISTER = {"add_url_rule": ("flask", 2, "view_func"), "add_api_route": ("fastapi", 1, "endpoint"),
            "add_route": ("fastapi", 1, "endpoint")}
DJANGO_VIEWS = {"django.views.View", "django.views.generic.View", "django.views.generic.base.View"}
HTTP_ERRORS = {"fastapi.HTTPException", "fastapi.exceptions.HTTPException", "starlette.exceptions.HTTPException"}
API_RESPONSES = {"fastapi.Response", "fastapi.responses.ORJSONResponse", "fastapi.responses.UJSONResponse"} | {
    module + ".responses." + name for module in ("fastapi", "starlette")
    for name in ("Response", "JSONResponse", "HTMLResponse", "PlainTextResponse",
                 "RedirectResponse", "StreamingResponse", "FileResponse")}
FLASK_RESPONSES = {"flask.Response", "flask.wrappers.Response", "werkzeug.wrappers.Response",
                   "werkzeug.wrappers.response.Response"}


def string(expr):
    if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
        return expr.value.encode("utf8", "backslashreplace").decode()


def argument(call, index, name):
    if index < len(call.args):
        return call.args[index]
    return next((kw.value for kw in call.keywords if kw.arg == name), None)


def methods(call, action):
    if action not in (*REGISTER, "route", "api_route"):
        return [action.upper()]
    values = next((kw.value for kw in call.keywords if kw.arg == "methods"), None)
    if values is None:
        return ["GET"]  # Framework default, not an assertion about automatic OPTIONS or HEAD.
    if isinstance(values, (ast.List, ast.Tuple, ast.Set)):
        labels = [(string(expr) or "").upper() for expr in values.elts]
        if all(re.fullmatch(r"[A-Z][A-Z0-9-]{0,31}", label) for label in labels):
            return list(dict.fromkeys(labels))
    return []


def shadows(paths, file, framework, python_roots):
    # Do not inspect the Python environment or unselected paths.
    roots = {"", "src/", str(PurePosixPath(file).parent) + "/"}
    roots.update(root + "/" for root in python_roots)
    return any(root + framework + end in paths for root in roots for end in (".py", "/__init__.py"))


def reference(scope, name, kinds=("import",)):
    origin, keys = scope.lookup(name)
    if origin in kinds and len(keys) == 1:
        return keys[0]
    return ""


def import_site(scope, name, line):
    """Keep the actual import site, including a local alias, for an HTTP constructor."""
    head = name.partition(".")[0]
    while scope:
        if any(name == p or name.startswith(p + ".") for p in scope.member_writes):
            return None
        if head in scope.names:
            for stmt in scope.statements:
                if (isinstance(stmt, (ast.Import, ast.ImportFrom)) and stmt.lineno <= line
                        and not getattr(stmt, "level", 0)
                        and any((alias.asname or alias.name.partition(".")[0]) == head for alias in stmt.names)):
                    return dict(file=scope.src.file, line=stmt.lineno, end=stmt.end_lineno)
            return None
        scope = scope.parent


def response_action(scope, item, statement, dotted):
    """Recognize the construction or raising action, never an actual network result."""
    action = item["kind"]
    value = (statement.exc if isinstance(statement, ast.Raise) else
             statement.value if isinstance(statement, ast.Return) else statement)
    detail = {}
    if isinstance(value, ast.Tuple) and action == "return":
        if (len(value.elts) not in (2, 3) or any(isinstance(v, ast.Starred) for v in value.elts)
                or isinstance(value.elts[0], ast.Constant) and not isinstance(value.elts[0].value, (str, bytes))):
            return None
        framework, method, code = "flask", "tuple", value.elts[1]
    elif isinstance(value, ast.Call):
        name = dotted(value.func)
        binding = reference(scope, name) if name else ""
        if binding in HTTP_ERRORS and action == "raise":
            framework, index, keyword = "fastapi", 0, "status_code"
        elif binding in API_RESPONSES and action == "return":
            framework, index, keyword = "fastapi", 1, "status_code"
        elif binding in FLASK_RESPONSES and action == "return":
            framework, index, keyword = "flask", 1, "status"
        else:
            return None
        if (any(isinstance(arg, ast.Starred) for arg in value.args)
                or any(not k.arg for k in value.keywords)
                or sum(k.arg == keyword for k in value.keywords) + (index < len(value.args)) != 1):
            return None
        site = import_site(scope, name, value.lineno)
        if not site:
            return None
        code = argument(value, index, keyword)
        method = binding.rsplit(".", 1)[-1]
        detail.update(binding=binding, bindingSite=site)
    else:
        return None
    if not isinstance(code, ast.Constant) or type(code.value) is not int or not 100 <= code.value <= 599:
        return None
    for field in ("node", "condition", "conditionTruncated"):
        if field in item:
            detail[field] = item[field]
    return dict(file=scope.src.file, line=item["line"], end=statement.end_lineno,
                framework=framework, method=method, kind=action, text=scope.src.expr(value, multiline=True),
                status=code.value, statusLine=code.lineno, **detail)


@dataclass(frozen=True)
class Router:
    framework: str
    file: str
    line: int
    prefix: str | None


@dataclass
class Registration:
    call: ast.Call
    file: str
    receiver: str
    key: str
    handler: str
    decorated: bool


class Routes:
    def __init__(self):
        self.routers = defaultdict(list)
        self.sites = []
        self.views = {}
        self.patterns = []
        self.actions = defaultdict(list)

    def extend(self, other):
        self.sites.extend(other.sites)
        self.views.update(other.views)
        self.patterns.extend(other.patterns)
        self.actions.update(other.actions)
        for key, routers in other.routers.items():
            self.routers[key].extend(routers)

    def declarations(self, scope, modules, dotted):
        """Accept only direct constructor assignments with an explicit framework import."""
        for stmt in scope.statements:
            if not scope.parent:
                self.django(scope, stmt, dotted)
            if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call):
                call = stmt.value
                if isinstance(call.func, ast.Attribute) and call.func.attr in REGISTER:
                    _, index, parameter = REGISTER[call.func.attr]
                    handler = dotted(argument(call, index, parameter))
                    kind, keys = scope.lookup(handler)
                    target = keys[0] if kind in ("local", "import") and len(keys) == 1 else ""
                    self.site(scope, call, target, False, dotted)
                continue
            if not isinstance(stmt, (ast.Assign, ast.AnnAssign)) or not isinstance(stmt.value, ast.Call):
                continue
            call = stmt.value
            factory = dotted(call.func)
            if not factory:
                continue
            imported = reference(scope, factory)
            if imported not in CONSTRUCTORS:
                continue
            target = stmt.target if isinstance(stmt, ast.AnnAssign) else stmt.targets[0]
            if not isinstance(target, ast.Name) or len(scope.names[target.id]) != 1:
                continue
            framework, cls = imported.split(".")[0], imported.split(".")[-1]
            prefix = ""
            if cls in ("APIRouter", "Blueprint"):
                key = "url_prefix" if cls == "Blueprint" else "prefix"
                value = next((kw.value for kw in call.keywords if kw.arg == key), None)
                if value:
                    prefix = string(value)
                elif any(not kw.arg for kw in call.keywords) or (cls == "Blueprint" and len(call.args) >= 6):
                    prefix = None
            router = Router(framework, scope.src.file, call.lineno, prefix)
            self.routers[scope.src.file + "::" + scope.prefix + target.id].append(router)
            if not scope.parent:
                for module in modules:
                    self.routers[module + "." + target.id].append(router)

    def site(self, scope, call, handler, decorated, dotted):
        if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Attribute):
            return
        if decorated and not any(call.func.attr in names for names in DECORATORS.values()):
            return
        name = dotted(call.func.value)
        if not name:
            return
        origin, keys = scope.lookup(name)
        if origin == "import" and len(keys) == 1:
            key = keys[0]
        elif origin == "instance" and "." not in name:
            outer = scope
            while name not in outer.names:
                outer = outer.parent
            key = scope.src.file + "::" + outer.prefix + name
        else:
            return
        self.sites.append(Registration(call, scope.src.file, name, key, handler, decorated))

    def responses(self, scope, fn, flow, dotted):
        """Capture syntactic evidence now. Registration may occur in a different file."""
        if flow.generator:
            return
        for item in fn["returns"]:
            if item["kind"] not in ("return", "raise") or item.get("confidence") == "candidate":
                continue
            action = response_action(scope, item, flow.syntax[item["node"]], dotted)
            if action and not any(e["from"] == item["node"] and e["kind"] in ("except", "finally")
                                  for e in flow.edges):
                self.actions[fn["id"]].append(action)

    def django(self, scope, stmt, dotted):
        """Only literal, module-level urlpatterns. Do not expand includes or settings."""
        if isinstance(stmt, ast.ClassDef) and len(stmt.bases) == 1 and not stmt.decorator_list:
            if reference(scope, dotted(stmt.bases[0])) in DJANGO_VIEWS and not any(
                    getattr(part, "name", None) == "as_view" or isinstance(part, (ast.Assign, ast.AnnAssign))
                    and any(isinstance(v, ast.Name) and v.id == "as_view" for v in ast.iter_child_nodes(part))
                    for part in stmt.body):
                self.views[scope.src.file + "::" + stmt.name] = stmt.lineno
            return
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
            name = stmt.targets[0]
        elif isinstance(stmt, (ast.AnnAssign, ast.AugAssign)):
            name = stmt.target
        else:
            return
        if dotted(name) != "urlpatterns" or not isinstance(stmt.value, (ast.List, ast.Tuple)):
            return
        for call in stmt.value.elts:
            if not isinstance(call, ast.Call):
                continue
            binding = reference(scope, dotted(call.func))
            if binding not in ("django.urls.path", "django.urls.re_path"):
                continue
            path = string(argument(call, 0, "route"))
            view = argument(call, 1, "view")
            if isinstance(view, ast.Call) and len(view.args) == 1 and not view.keywords and (
                    reference(scope, dotted(view.func)) == "django.views.decorators.csrf.csrf_exempt"):
                view = view.args[0]
            as_view = (isinstance(view, ast.Call) and isinstance(view.func, ast.Attribute)
                       and view.func.attr == "as_view" and not view.args
                       and all(kw.arg not in (None, "dispatch", "as_view") for kw in view.keywords))
            handler = dotted(view.func.value if as_view else view)
            key = reference(scope, handler, ("local", "import"))
            decl = dict(kind="http", framework="django", method="*", pattern=binding.rsplit(".", 1)[1],
                        path=path, file=scope.src.file, line=call.lineno, end=call.end_lineno,
                        confidence="declaration")
            self.patterns.append((decl, key, as_view))

    def attach(self, project, paths, python_roots):
        if not self.patterns and (not self.routers or not self.sites):
            return
        functions = {fn["id"]: fn for fn in project.functions}
        for decl, key, as_view in self.patterns:
            file = decl["file"]
            targets = project.targets(key + (".dispatch" if as_view else "")) if key else []
            view = targets[0].rsplit(".", 1)[0] if len(targets) == 1 else None
            if (len(targets) != 1 or decl["path"] is None or shadows(paths, file, "django", python_roots)
                    or as_view and view not in self.views):
                project.diagnostics.append(dict(file=file, line=decl["line"],
                    message="Django 路由模式或视图绑定未确认，未推断动态挂载和类派发。"))
                continue
            if as_view:
                decl.update(binding="class-dispatch",
                            receiverSite=dict(file=functions[targets[0]]["file"], line=self.views[view]))
            functions[targets[0]].setdefault("declarations", []).append(decl)
        for site in self.sites:
            routers = self.routers.get(site.key, [])
            call, action = site.call, site.call.func.attr

            def warn(reason):
                project.diagnostics.append(dict(file=site.file, line=call.lineno, message=reason))

            if not routers:
                continue
            if len(routers) != 1 or project.conflict(site.key):
                warn("路由对象有多个声明，未绑定接口。")
                continue
            router = routers[0]
            if site.file == router.file and call.lineno < router.line:
                continue
            framework = router.framework
            if (site.decorated and action not in DECORATORS[framework]) or (
                    not site.decorated and REGISTER[action][0] != framework):
                continue
            if shadows(paths, router.file, framework, python_roots):
                warn("项目内有与框架同名的模块，未确认接口声明。")
                continue
            path = string(argument(call, 0, "rule" if framework == "flask" else "path"))
            verbs = methods(call, action)
            if not path or not path.startswith("/") or not verbs or any(not kw.arg for kw in call.keywords):
                warn("接口路径、方法或注册参数不是静态字面量，未列为确定声明。")
                continue
            targets = [site.handler] if site.decorated else project.targets(site.handler)
            if len(targets) != 1 or targets[0] not in functions:
                warn("接口处理函数未唯一解析，未绑定到入口。")
                continue
            if router.prefix is None:
                warn("路由器前缀不是静态字面量，仅记录局部声明。")
            for verb in verbs:
                row = dict(kind="http", framework=framework, method=verb, path=path, receiver=site.receiver,
                           confidence="declaration", file=site.file, line=call.lineno, end=call.end_lineno,
                           receiverSite=dict(file=router.file, line=router.line))
                if router.prefix:
                    row["prefix"] = router.prefix
                if action in (*REGISTER, "route", "api_route") and not any(k.arg == "methods" for k in call.keywords):
                    row["methodSource"] = "default"
                functions[targets[0]].setdefault("declarations", []).append(row)
        # A direct register(...) statement may be visited before a decorator
        # earlier in the same module. Display the original declaration order.
        for fn in functions.values():
            if "declarations" in fn:
                fn["declarations"].sort(key=lambda d: (d["file"], d["line"]))
                frameworks = {d["framework"] for d in fn["declarations"]}
                for action in self.actions.get(fn["id"], ()):
                    if action["framework"] not in frameworks:
                        continue
                    module = action.get("binding", "").partition(".")[0]
                    if module and shadows(paths, fn["file"], module, python_roots):
                        continue
                    fn.setdefault("responses", []).append(action)
