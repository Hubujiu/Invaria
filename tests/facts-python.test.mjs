import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {python} from './python.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const check = (title, fn) => test(title, {skip: python ? false : '需要 Python 3.12'}, fn);
const driver = `
import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, str(Path("skills/invaria-flow/scripts").resolve()))
from facts_python import analyze
data = json.load(sys.stdin)
with tempfile.TemporaryDirectory() as temp:
    root = Path(temp)
    if data["files"] is None:
        root = Path("examples/rough-python")
        paths = [file.name for file in root.glob("*.py")]
    else:
        paths = data.get("only") or list(data["files"])
        for name, source in data["files"].items():
            file = root/name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(source, encoding="utf8")
    def snapshot():
        return {p.relative_to(root):p.read_bytes() for p in root.rglob("*") if p.is_file()}
    before = snapshot()
    facts = analyze(root, paths)
    assert facts == analyze(root, list(reversed(paths)))
    assert before == snapshot()
    print(json.dumps(facts, ensure_ascii=False, allow_nan=False))
`;

function parse(files = null, only) {
  const data = JSON.parse(execFileSync(python, ['-I', '-B', '-X', 'utf8', '-c', driver],
    {cwd, input: JSON.stringify({files, only}), encoding: 'utf8', timeout: 15000}));
  assert.equal(data.engine, 'python-ast');
  assert.equal(data.language, 'python');
  const ids = new Set(data.functions.map(row => row.id));
  assert.equal(ids.size, data.functions.length);
  for (const fn of data.functions) {
    const nodes = new Set(fn.cfg.nodes.map(n => n.id));
    assert.ok(nodes.has(fn.cfg.entry));
    assert.equal(nodes.size, fn.cfg.nodes.length);
    for (const edge of fn.cfg.edges) assert.ok(nodes.has(edge.from) && nodes.has(edge.to));
    for (const row of [...fn.calls, ...fn.branches, ...fn.returns, ...fn.assertions, ...fn.cfg.nodes]) {
      assert.ok(row.line >= fn.line && row.line <= (row.end ?? row.line) && (row.end ?? row.line) <= fn.end);
      if (row.node) assert.ok(nodes.has(row.node));
    }
    for (const c of fn.calls) {
      assert.ok(!c.target || ids.has(c.target));
      assert.ok(c.candidates.every(id => ids.has(id)));
    }
  }
  return data;
}

function method(data, id) {
  const fn = data.functions.find(row => row.id === id);
  assert.ok(fn, 'Missing ' + id);
  return fn;
}

check('rough Python project finds only the missing REVIEW and preserves both possible printers', () => {
  const data = parse();
  assert.equal(data.functions.length, 8);
  const key = 'counter.py::sort_parcel';
  const counter = method(data, key);
  for (const fn of data.functions.filter(row => row.file === 'counter.py')) {
    assert.equal(fn.calls[0].name, 'decide');
    assert.equal(fn.calls[0].target, 'policy.py::assess');
  }
  assert.equal(data.findings.length, 1);
  const [gap] = data.findings;
  assert.deepEqual([gap.function, gap.kind, gap.value, gap.confidence, gap.line, gap.callLine, gap.node],
    [key, 'unhandled-outcome', 'REVIEW', 'proven', 7, 6, counter.branches[0].node]);
  assert.deepEqual(gap.related, [{file: 'policy.py', line: 11}]);
  assert.equal(counter.returns.at(-1).kind, 'implicit');
  const policy = method(data, gap.target);
  assert.deepEqual(policy.returns.map(row => row.value),
    ['ValueError("invalid weight")', 'REJECT', 'REVIEW', 'ROUTE']);
  assert.match(policy.returns[2].condition, /not \(not barcode\).*restricted/);
  const [call] = method(data, 'devices.py::print_label').calls;
  assert.equal(call.target, null);
  assert.deepEqual(call.candidates, ['devices.py::Archive.send', 'devices.py::Thermal.send']);
  assert.ok(data.diagnostics.some(row => row.line === call.line && row.file === 'devices.py'));
});

check('loop control, exception handlers and resumed processing retain distinct edges', () => {
  const fn = method(parse(), 'batch.py::process');
  assert.deepEqual(fn.calls.flatMap(c => c.target || []), ['counter.py::sort_checked', 'devices.py::print_label']);
  assert.match(fn.calls.find(c => c.name === 'print_label').condition, /not \(len\(printed\) >= limit\)/);
  const line = id => fn.cfg.nodes.find(n => n.id === id).line;
  const edges = fn.cfg.edges.map(e => [line(e.from), e.kind, line(e.to)]);
  for (const expected of [[10, 'break', 16], [14, 'continue', 8], [15, 'loop', 8],
    [11, 'except', 13], [9, 'false', 11], [12, 'next', 15]]) {
    assert.ok(edges.some(e => String(e) === String(expected)), String(expected));
  }
  assert.equal(fn.cfg.edges.find(e => e.kind === 'except').confidence, 'candidate');
  assert.ok(fn.cfg.limitations.length);
});

check('relative imports, package re-exports, local shadowing and producer aliases remain distinct', () => {
  const data = parse({
    'src/queueing/rules.py': `def state(job):
    return "OK" if job else "HELD"`,
    'src/queueing/__init__.py': 'from .rules import state as classify',
    'src/queueing/service.py': `from . import rules as source
from queueing import classify

def dispatch(job):
    result = source.state(job)
    if result == "OK":
        return "ready"

def proxy(job):
    return classify(job)

def shadow(classify, job):
    return classify(job)

def local(job):
    from .rules import state as pick
    return pick(job)`,
    'unrelated.py': 'def state(job): return "OTHER"'
  });
  const firstCall = name => method(data, 'src/queueing/service.py::' + name).calls[0];
  for (const name of ['dispatch', 'proxy', 'local']) {
    assert.equal(firstCall(name).target, 'src/queueing/rules.py::state');
  }
  assert.equal(firstCall('shadow').target, null);
  assert.deepEqual(data.findings.map(row => row.value), ['HELD']);
});

check('matching all literal results, falling back, rewriting or forwarding never proves a missing outcome', () => {
  const data = parse({'states.py': `def assess(item):
    if not item: return "EMPTY"
    if item.closed: return "CLOSED"
    return "READY"

def leak(item):
    verdict = assess(item)
    if "EMPTY" == verdict:
        return 1
    elif verdict in ("READY", "RESERVED"):
        return 2

def all_known(item):
    verdict = assess(item)
    if verdict != "READY": return 1
    if verdict == "READY": return 2

def handle_or_fail(item):
    verdict = assess(item)
    if verdict == "CLOSED":
        return 3
    else:
        raise ValueError(verdict)

def by_default(item):
    match assess(item):
        case "CLOSED" | "EMPTY": return 1
        case _: return 2

def relay(item):
    verdict = assess(item)
    if verdict == "READY": return 3
    return verdict

def reassigned(item):
    verdict = assess(item)
    verdict = something_else()
    if verdict == "READY": return 3

def unsupported(item):
    verdict = assess(item)
    if policy(verdict): return 1

def never(item):
    if False:
        return "IMPOSSIBLE"
    return "KNOWN"
    return "UNREACHABLE"`});
  assert.deepEqual(data.findings.map(row => [row.function, row.value, row.related[0].line]),
    [['states.py::leak', 'CLOSED', 3]]);
  assert.deepEqual(method(data, 'states.py::never').returns.map(row => row.value), ['KNOWN']);
});

check('annotation-only outcomes and decorated functions are candidates, coroutines require await', () => {
  const data = parse({'consumer.py': `from typing import Literal

def typed(item) -> Literal["ACCEPT", "CHECK"]:
    return backend(item)

@wrap
def wrapped(item):
    return "ACCEPT" if item else "FAIL"

async def decide(item):
    return "ACCEPT" if item else "LATER"

def caller(item):
    match typed(item):
        case "ACCEPT": return "sent"

def indirect(item):
    if wrapped(item) == "ACCEPT": return 1

async def awaited(item):
    code = await decide(item)
    if code == "ACCEPT": return "sent"

def wrong_type(item):
    code = decide(item)
    if code == "ACCEPT": return "sent"

def generator(item):
    yield "ACCEPT"
    return "FAIL" if item else "ACCEPT"

def consumes_generator(item):
    if generator(item) == "ACCEPT": return 1`});
  assert.deepEqual(data.findings.map(f => [f.value, f.confidence, f.related[0].line]),
    [['CHECK', 'candidate', 3], ['FAIL', 'candidate', 8], ['LATER', 'proven', 11]]);
});

check('nested bodies, lazy callbacks, same-line branches, assertion ranges and receiver ownership', () => {
  const data = parse({'tests/分拣.py': `def send(label):
    return label

class Desk:
    def send(self, label):
        return "纸质" if label else "无"

    def test_delivery(self):
        def work(label):
            return self.send(label)
        queue(lambda: send("later"))
        lazy = (send(x) for x in records)
        labels = [send(x) for x in records if x]
        assert work("票据") == "纸质"
        self.assertEqual(
            send("票据"), "票据")
        if labels and publish(labels): return "保存"
        return "等待"`});
  const fn = method(data, 'tests/分拣.py::Desk.test_delivery');
  assert.ok(fn.test);
  assert.deepEqual(fn.assertions.map(row => [row.line, row.end]), [[14, 14], [15, 16]]);
  assert.deepEqual(fn.calls.filter(c => c.name === 'send').map(c => c.line), [13, 16]);
  const worker = method(data, 'tests/分拣.py::Desk.test_delivery.<locals>.work');
  assert.equal(worker.public, false);
  assert.equal(worker.calls[0].target, 'tests/分拣.py::Desk.send');
  assert.equal(fn.calls.find(c => c.name === 'work').target, worker.id);
  assert.match(fn.calls.find(c => c.name === 'publish').condition, /labels/);
  assert.equal(fn.returns.at(-1).value, '等待');
  assert.ok(fn.cfg.limitations.some(s => s.includes('lambda')));
});

check('while-else, explicit raises and finally resume preserve distinct exits', () => {
  const data = parse({'worker.py': `def drain(items):
    while items:
        if locked(): break
        try:
            if bad(): raise ValueError("bad")
            consume(items.pop())
        except ValueError:
            continue
        finally:
            flush()
    else:
        return "DONE"
    return "BUSY"

def forever():
    while True:
        poll()`});
  const fn = method(data, 'worker.py::drain');
  const edge = (a, b, kind) => fn.cfg.edges.some(row =>
    row.kind === kind && row.from === a && row.to === b);
  const node = (line, kind) => fn.cfg.nodes.find(row => row.line === line && row.kind === kind)?.id;
  assert.ok(edge(node(3, 'break'), node(13, 'return'), 'break'));
  assert.ok(edge(node(2, 'while'), node(12, 'return'), 'false'));
  assert.ok(edge(node(5, 'raise'), node(7, 'except'), 'except'));
  assert.ok(edge(node(8, 'continue'), node(10, 'statement'), 'finally'));
  assert.ok(fn.cfg.edges.some(row => row.kind === 'continue' && row.back));
  assert.equal(method(data, 'worker.py::forever').returns.length, 0);
});

check('parsing ignores unselected files and target hooks, reports bad syntax and retains valid files', () => {
  const data = parse({
    'ignored.py': 'def secret(): return 12',
    'broken.py': 'def invalid(:\n    pass',
    'valid.py': `import never_import_me
raise RuntimeError("module must not be imported")

@never_import_me.execute()
def 演示(参数):
    if 参数 is None: raise ValueError("空值")
    return 参数`
  }, ['valid.py', 'broken.py']);
  assert.deepEqual(data.functions.map(row => row.id), ['valid.py::演示']);
  assert.equal(data.diagnostics.length, 1);
  assert.equal(data.diagnostics[0].file, 'broken.py');
  assert.equal(data.diagnostics[0].line, 1);
  assert.equal(data.functions[0].returns[0].value, 'ValueError("空值")');
});

check('fixed arguments narrow literal branches and retain the exact declaration of a real omission', () => {
  const data = parse({'shipping.py': `def tier(code="town", *, expedited=False):
    if expedited:
        return "AIR"
    if code == "city":
        return "RAIL"
    if code in ("rural", "village"):
        return "RAIL"
    return "VAN"

def nearby():
    tier_name = tier("town")
    if tier_name == "VAN": return "sent"

def default():
    if tier() == "VAN": return "sent"

def rural():
    tier_name = tier(code="rural")
    if tier_name == "VAN": return "sent"

def rush(code):
    tier_name = tier(code, expedited=True)
    if tier_name == "VAN": return "sent"

def uncertain(code):
    kind = tier(code, expedited=False)
    if kind == "VAN": return "sent"

def dynamic(code):
    if lookup(code): return "AIR"
    return "VAN"

def opaque():
    if dynamic("town") == "VAN": return "sent"

def mode(number, /):
    match number:
        case 0: return "FREE"
        case _: return "PAID" if number > 0 else "REFUND"

def invoice():
    if mode(-1) == "FREE": return "none"`});
  assert.deepEqual(data.findings.map(row => [row.function, row.value, row.confidence,
    row.related.map(loc => loc.line)]), [
    ['shipping.py::rural', 'RAIL', 'proven', [7]],
    ['shipping.py::rush', 'AIR', 'proven', [3]],
    ['shipping.py::invoice', 'REFUND', 'proven', [39]]
  ]);
  assert.deepEqual(data.diagnostics.map(row => [row.file, row.line]),
    [['shipping.py', 26], ['shipping.py', 34]]);
});

check('FastAPI and Flask bind constructor imports, local path evidence and nested handlers', () => {
  const data = parse({
    'src/app/routers.py': `from fastapi import APIRouter as Routes
router = Routes(prefix="/orders")`,
    'src/app/views.py': `from .routers import router as local
from flask import Flask, Blueprint
from fastapi import FastAPI
api = FastAPI()
pages = Blueprint('p', __name__, url_prefix='/manual')

@local.get("/check")
@local.api_route(
    "/dispatch",
    methods=["POST", "PATCH"],
)
async def quote(): return 2

@pages.route('/home')
def home(): return 3

api.add_api_route("/order", quote)
def factory():
    app = Flask(__name__)
    @app.route("/read", methods=("GET", "POST"))
    def read(): return 2
    app.add_url_rule("/view", view_func=home)
    return app`
  });
  const quote = method(data, 'src/app/views.py::quote');
  assert.equal(quote.line, 12);
  assert.deepEqual(quote.decoratorSites.map(d => [d.line, d.end]), [[7, 7], [8, 11]]);
  assert.match(quote.decoratorSites[1].text, /\n    methods=/);
  const byRoute = fn => fn.declarations.map(d => [d.method, d.path, d.prefix, d.line]);
  assert.deepEqual(byRoute(quote), [
    ['GET', '/check', '/orders', 7], ['POST', '/dispatch', '/orders', 8],
    ['PATCH', '/dispatch', '/orders', 8], ['GET', '/order', undefined, 17]
  ]);
  assert.deepEqual(quote.declarations[0].receiverSite, {file: 'src/app/routers.py', line: 2});
  assert.equal(quote.declarations.at(-1).methodSource, 'default');
  const home = method(data, 'src/app/views.py::home');
  assert.deepEqual(byRoute(home), [['GET', '/home', '/manual', 14], ['GET', '/view', undefined, 22]]);
  assert.equal(home.declarations[0].methodSource, 'default');
  const nested = method(data, 'src/app/views.py::factory.<locals>.read');
  assert.equal(nested.public, false);
  assert.deepEqual(nested.declarations.map(d => d.method), ['GET', 'POST']);
  assert.deepEqual(data.diagnostics, []);
});

check('dynamic HTTP registrations and lookalikes do not introduce guessed paths', () => {
  const data = parse({'unbound.py': `from fastapi import APIRouter
from other import FastAPI
from flask import Flask
app = FastAPI()
bp = APIRouter(prefix=config.base)
pages = Flask(__name__)
pages = replace_router()

@app.get('/fake')
def lookalike(): pass

@bp.get(f"/{topic}")
def generated(): pass

@bp.api_route("/approve", methods=config.methods)
def uncertain(): pass

@bp.get("/local")
def local(): pass

@pages.route("/shadowed")
def rebound(): pass

bp.add_api_route("/unknown", load_view())`});
  const declared = data.functions.filter(fn => fn.declarations);
  assert.deepEqual(declared.map(fn => fn.symbol), ['local']);
  assert.equal(declared[0].declarations[0].path, '/local');
  assert.equal(declared[0].declarations[0].prefix, undefined);
  assert.deepEqual(data.diagnostics.map(d => d.line).sort((a, b) => a - b), [12, 15, 18, 24]);
  const fake = parse({'fastapi.py': 'class FastAPI: pass', 'api.py': `import fastapi as web
app = web.FastAPI()
@app.get("/fake")
def endpoint(): pass`});
  assert.equal(fake.functions.some(f => f.declarations), false);
  assert.equal(fake.diagnostics.length, 1);
});

check('Django URL declarations require explicit imports, literal patterns and unambiguous views', () => {
  const data = parse({
    'retail/views.py': `from django.views.generic import View

def home(request): return 'home'

class Sales(View):
    def dispatch(self, request): return 'sales'

class Impostor:
    def dispatch(self, request): return 'fake'

class Custom(View):
    def as_view(self): return home
    def dispatch(self, request): return 'other'`,
    'retail/urls.py': `from django.urls import path, re_path as regex
from django.views.decorators.csrf import csrf_exempt
from . import views

urlpatterns = [
    path("", views.home),
    regex(r"^orders/$", csrf_exempt(views.Sales.as_view())),
    path("fake/", views.Impostor.as_view()),
    path("custom/", views.Custom.as_view()),
    path(config.URL, views.home)
]
urlpatterns += [path("help/", views.home)]
if settings.DEBUG:
    urlpatterns += [path("debug/", views.home)]`
  });
  assert.deepEqual(method(data, 'retail/views.py::home').declarations.map(d => [d.path, d.method, d.line]),
    [['', '*', 6], ['help/', '*', 12]]);
  const [sales] = method(data, 'retail/views.py::Sales.dispatch').declarations;
  assert.deepEqual([sales.binding, sales.pattern, sales.path, sales.receiverSite],
    ['class-dispatch', 're_path', '^orders/$', {file: 'retail/views.py', line: 5}]);
  assert.equal(data.functions.filter(f => f.declarations).length, 2);
  assert.deepEqual(data.diagnostics.map(d => d.line), [8, 9, 10]);
});

check('decorator and assignment anchors preserve multiline evidence and guarded try scopes', () => {
  const data = parse({'test_view.py': `@pytest.mark.parametrize(
    "a,b",  # keep this comment
    [(1, 2)]
)
def test_cost(a, b):
    n: int
    value: int = a
    if b:
        try:
            value += b
        except Exception:
            value = 0
    assert value`});
  const fn = data.functions[0];
  assert.match(fn.decoratorSites[0].text, /# keep this comment\n/);
  assert.deepEqual([fn.line, fn.decoratorSites[0].line, fn.decoratorSites[0].end], [5, 1, 4]);
  const assignments = fn.cfg.nodes.filter(n => n.assignment);
  assert.deepEqual(assignments.map(n => n.line), [7, 10, 12]);
  assert.equal(assignments[1].scope, 'try L9 内');
  assert.match(assignments[1].condition, /b/);
  assert.equal(assignments[2].scope, undefined);
});

check('FastAPI HTTP exceptions and constructed responses keep the original raise and return evidence', () => {
  const data = parse({'delivery.py': `from fastapi import FastAPI, HTTPException as Denied, Response
from starlette.responses import JSONResponse as Json
app = FastAPI()

@app.post("/delivery", status_code=201)
def reserve(key):
    if key is None:
        raise Denied(
            status_code=403,
            detail="absent",
        )
    if key == "slow":
        return Json({"retry": True}, 429)
    return Response(status_code=204)

@app.get("/plain")
def plain(): return {"status": 404}

@app.get("/choice")
def choice(flag):
    return Json("left", 202) if flag else Json("right", 409)
`});
  const handler = method(data, 'delivery.py::reserve');
  assert.deepEqual(handler.responses.map(a => [a.kind, a.method, a.status, a.line, a.end, a.statusLine]), [
    ['raise', 'HTTPException', 403, 8, 11, 9], ['return', 'JSONResponse', 429, 13, 13, 13],
    ['return', 'Response', 204, 14, 14, 14]
  ]);
  assert.deepEqual(handler.responses[0].bindingSite, {file: 'delivery.py', line: 1, end: 1});
  assert.equal(handler.responses[1].binding, 'starlette.responses.JSONResponse');
  assert.match(handler.responses[0].text, /^Denied\(\n +status_code=403,/);
  assert.deepEqual(handler.responses.map(a => [a.node, a.kind, a.line, a.condition]),
    handler.returns.map(a => [a.node, a.kind, a.line, a.condition]));
  assert.equal(method(data, 'delivery.py::plain').responses, undefined);
  assert.deepEqual(method(data, 'delivery.py::choice').responses.map(a => [a.status, a.condition]),
    [[202, 'flag'], [409, 'not (flag)']]);
});

check('Flask actions are limited to registered handlers and explicit response positions', () => {
  const data = parse({
    'transport.py': `import flask as framework
from handlers import submit
app = framework.Flask(__name__)
app.add_url_rule("/pay", view_func=submit)
`,
    'handlers.py': `import flask as web
def submit(n):
    if n < 0: return "invalid", 400
    if not n: return {"ok": False}, 422, {"Retry-After": "5"}
    if n == 1: return web.Response("accepted", status=202)
    if n == 2: return "header", {"X-Code": 410}
    if n == 3: return "status", n
    if n == 4: return 200
    return {"code": 201}

def business():
    return "amount", 201
`
  });
  const handler = method(data, 'handlers.py::submit');
  assert.equal(handler.declarations[0].file, 'transport.py');
  assert.deepEqual(handler.responses.map(a => [a.method, a.status, a.file]), [
    ['tuple', 400, 'handlers.py'], ['tuple', 422, 'handlers.py'], ['Response', 202, 'handlers.py']
  ]);
  assert.equal(handler.returns.length, 7);
  assert.equal(method(data, 'handlers.py::business').responses, undefined);
});

check('shadowed, caught, dynamic, default and unrelated status values stay ordinary Python facts', () => {
  const data = parse({'intake.py': `from fastapi import FastAPI, Response, HTTPException
from starlette.responses import JSONResponse
from vendor import Response as Custom
app = FastAPI()

@app.get("/bad")
def handle(n):
    if n < 0: return n, 402
    if n == 1: return 403
    if n == 2: return Response("ok")
    if n == 3: return Response(status_code=n)
    if n == 4: return Response(status_code=True)
    if n == 5: return Response(status_code=600)
    if n == 6: return Custom(status_code=404)
    if n == 7: return HTTPException(409)
    if n == 8: return Response(*args, status_code=302)
    if n == 9: return JSONResponse({"error": "bad"}, 405, status_code=404)
    if n == 10: return JSONResponse({}, status_code=401, **overrides)
    if n == 11: return JSONResponse({"code": 418})
    try:
        raise HTTPException(409)
    except HTTPException:
        return {"normal": True}

@app.post("/arg")
def arg(HTTPException):
    raise HTTPException(410)

@app.put("/reassigned")
def rebound():
    Response = Custom
    return Response(status_code=401)

@app.get("/local")
def local():
    import starlette.responses as replies
    replies.JSONResponse = Custom
    return replies.JSONResponse("oops", status_code=404)

def unregistered():
    return Response(status_code=206)
`});
  assert.equal(data.functions.filter(f => f.declarations).length, 4);
  assert.equal(data.functions.some(f => f.responses), false);
  assert.ok(method(data, 'intake.py::handle').returns.some(row => row.kind === 'raise'));
});
