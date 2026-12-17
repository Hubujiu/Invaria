import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {python} from './python.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const skill = join(root,'skills/invaria-flow');
const scripts = join(skill,'scripts');
const compiler = 'node_modules/typescript/lib/typescript.js';
const web = process.env.INVARIA_TYPESCRIPT || [root,skill].some(p=>existsSync(join(p,compiler)));
const go = process.env.INVARIA_GO || /^go version go1\./.test(spawnSync('go',['version'],{
  cwd:tmpdir(), encoding:'utf8', timeout:5000, env:{...process.env,GOENV:'off',GOWORK:'off',GOTOOLCHAIN:'local'}
}).stdout || '');
const check = (language,title,fn) => test(title,{skip:!python ? '需要 Python 3.12' :
  language==='web' && !web ? '需要可选 typescript@5.9.3' :
  language==='go' && !go ? '需要可选 Go 1.20+' : false},fn);

const run = `
from pathlib import Path
from tempfile import TemporaryDirectory
from importlib import import_module
import json,sys
sys.path.insert(0,sys.argv[1])
engine=import_module("facts_"+sys.argv[2])
case=json.load(sys.stdin)
with TemporaryDirectory() as d:
    if isinstance(case["source"],dict):
        root=Path(d)
        for file,source in case["source"].items():
            (root/file).parent.mkdir(parents=True,exist_ok=True)
            (root/file).write_text(source,encoding="utf8")
    else:
        root=Path(sys.argv[3])/"examples"/case["source"]
    paths=case.get("paths") or sorted(p.relative_to(root).as_posix() for p in root.rglob("*")
        if p.suffix in ({".js",".ts",".mjs",".cjs",".tsx",".jsx"} if sys.argv[2]=="web" else {".go",".mod"}))
    before={name:(root/name).read_bytes() for name in paths}
    result=engine.analyze(root,list(reversed(paths)))
    if case.get("repeat"): assert result==engine.analyze(root,paths)
    assert before=={name:(root/name).read_bytes() for name in paths}
    from collect_facts import validate
    validate(result,{name:b.decode("utf8").split("\\n") for name,b in before.items()})
    print(json.dumps(result))
`;
function analyze(language,source,options={}) {
  const {env={}, ...config}=options;
  return JSON.parse(execFileSync(python,['-B','-X','utf8','-c',run,scripts,language,root],{
    cwd:tmpdir(),env:{...process.env,...env},input:JSON.stringify({source,...config}),encoding:'utf8',timeout:195000
  }));
}
function fn(data,symbol) {
  const found=data.functions.find(f=>f.symbol===symbol);
  assert.ok(found,'missing '+symbol);
  return found;
}

check('base','native adapters explain missing optional tools without invoking project hooks',()=>{
  const code = `
import sys
sys.path.insert(0,sys.argv[1])
from pathlib import Path
import facts_go, facts_web
for module in [facts_web,facts_go]:
    try:
        module.analyze(Path("."),[])
    except RuntimeError as e:
        print(e)
    else:
        raise AssertionError("expected missing parser")
`;
  const none = join(tmpdir(),'invaria-no-such-parser');
  const result = execFileSync(python,['-B','-X','utf8','-c',code,scripts],{
    cwd:tmpdir(),encoding:'utf8',env:{...process.env,INVARIA_TYPESCRIPT:none,INVARIA_GO:none}
  });
  assert.match(result,/INVARIA_TYPESCRIPT/);
  assert.match(result,/INVARIA_GO/);
});

check('web','JS → TS aliases, finite dispatch, dynamic receivers and test assertions survive one snapshot',()=>{
  const result=analyze('web','rough-web',{repeat:true});
  assert.equal(result.language,'mixed');
  assert.equal(fn(result,'lend').calls[0].target,'src/rules.ts::decide');
  assert.deepEqual(result.findings.map(f=>[f.function,f.line,f.callLine,f.value,f.confidence,f.related]),
    [['src/desk.mjs::lend',6,4,'WAITLIST','proven',[{file:'src/rules.ts',line:6}]]]);
  const flow=fn(result,'lend');
  assert.deepEqual(flow.branches[0].cases,['LENT','REFUSED']);
  assert.ok(flow.cfg.edges.some(e=>e.kind==='unmatched'));
  assert.deepEqual(flow.cfg.edges.filter(e=>e.kind==='case').map(e=>e.condition),
    ["result === 'LENT'","result === 'REFUSED'"]);
  assert.equal(flow.returns.at(-1).kind,'implicit');
  assert.match(flow.returns.at(-1).condition,/!\(result === 'LENT' \|\| result === 'REFUSED'\)/);
  const pending=fn(result,'decide').returns.find(r=>r.value==='WAITLIST');
  assert.match(pending.condition,/badge\.trim\(\)/);
  assert.match(pending.condition,/left <= 0/);
  const dynamic=fn(result,'forward').calls.find(c=>c.name==='device.send');
  assert.equal(dynamic.target,undefined);
  assert.deepEqual(dynamic.candidates,['src/printer.ts::Usb.send','src/printer.ts::Legacy.send']);
  assert.ok(result.diagnostics.some(d=>d.message.includes('device.send')));
  assert.equal(result.functions.find(f=>f.test).assertions.length,3);
});

check('web','separate JS and TS modules with identical names retain independent WAITING omissions',()=>{
  const result=analyze('web','rough-polyglot');
  assert.deepEqual(result.findings.map(f=>[f.function,f.value]),
    [['counter.js::submit','WAITING'],['terminal.ts::submit','WAITING']]);
});

check('web','web scopes, async calls and explicit fallbacks exclude unsupported proofs',()=>{
  const result=analyze('web',{
    '外部/rules.ts':`export async function gate(x: number){ return x ? 'ON' : 'OFF' }`,
    '外部/driver.ts':`
      import {gate} from './rules.js'
      export async function lost(x: number) {
        const s = await gate(x)
        if (s === 'ON') return 'send'
      }
      export async function fallback(x: number) {
        const s = await gate(x)
        if (s === 'ON') return 'send'
        return 'hold'
      }
      export function pending(x: number) {
        const s = gate(x)
        if (s === 'ON') return 'send'
      }
      export function edited(gate: any) {
        const s = gate()
        if (s === 'ON') return 'send'
      }
      export async function replaced(x: number) {
        let s = await gate(x)
        s = 'ON'
        if (s === 'ON') return 'send'
      }
      export function caught() {
        try { throw new Error('bad') } catch (e) { return 'retry' }
      }`,
    'bad.ts':'export function broken( {',
    'tsconfig.json':'{"compilerOptions":{"plugins":[{"name":"./plugin.js"}]}}',
    'plugin.js':'throw new Error("must not run")'
  },{paths:['外部/driver.ts','外部/rules.ts','bad.ts'],env:{
    NODE_OPTIONS:'--require=/invaria-never-load.cjs', NODE_PATH:'/no-project-modules'
  }});
  assert.deepEqual(result.findings.map(f=>[f.function,f.value]),[['外部/driver.ts::lost','OFF']]);
  assert.equal(fn(result,'edited').calls[0].target,undefined);
  assert.equal(fn(result,'caught').cfg,undefined);
  assert.deepEqual(fn(result,'caught').returns.map(r=>r.kind),['raise','return']);
  assert.ok(result.diagnostics.some(d=>d.file==='bad.ts'));
  assert.ok(result.diagnostics.some(d=>d.message.includes('finally')));
});

check('go','Go follows local module aliases and distinguishes dropped errors from missing cases',()=>{
  const result=analyze('go','rough-go',{repeat:true});
  assert.equal(fn(result,'Issue').calls[0].target,'claim/policy.go::Outcome');
  assert.equal(fn(result,'Log').calls[0].target,'desk/record.go::record');
  assert.deepEqual(result.findings.map(f=>[f.function,f.value,f.confidence]).sort(),
    [['desk/issue.go::Issue','PAYMENT_DUE','proven'],['desk/issue.go::Log','error','candidate']]);
  assert.equal(fn(result,'TestFee').assertions.length,3);
  assert.ok(fn(result,'TestFee').test);
  assert.match(fn(result,'Issue').calls[1].condition,/RELEASE/);
  const subset=analyze('go','rough-go',{paths:['desk/issue.go','desk/record.go']});
  assert.equal(fn(subset,'Issue').calls[0].target,undefined);
  assert.deepEqual(subset.findings.map(f=>f.value),['error']);
});

check('go','Go and web sample contracts agree on the single missing WAITING state per file',()=>{
  const result=analyze('go','rough-polyglot');
  assert.deepEqual(result.findings.map(f=>[f.function,f.value]),[['queue.go::Submit','WAITING']]);
});

check('go','Go resolves concrete methods, keeps interface alternatives and ignores line remapping',()=>{
  const result=analyze('go',{
    'main.go':`package desk
//go:generate never-run
//line not-a-file.go:9000
type A struct{}
type B struct{}
type Device interface { Send(int) string }
func (A) Send(x int) string { if x>0 {return "OK"};return "FULL" }
func (B) Send(x int) string { return "B" }
func Static(a A,x int) { if v:=a.Send(x); v=="OK" { return } }
func Dynamic(a Device,x int) { if v:=a.Send(x); v=="OK" { return } }
func Deferred() { defer Static(A{}, 1) }
func Retry(xs []int) {
    for _,n:=range xs {
        if n==0 { continue }
        if n<0 { break }
        Static(A{},n)
    }
}`,
    'bad.go':'package desk\nfunc malformed( {',
    'go.work':'use ../outside\ntoolchain go1.999.0'
  }, {env:{GOFLAGS:'-invalid-go-flag',GOWORK:'bad-relative-path',GOTOOLCHAIN:'go1.999.0'}});
  assert.deepEqual(result.findings.map(f=>[f.function,f.value]),[['main.go::Static','FULL']]);
  assert.equal(fn(result,'Static').calls[0].target,'main.go::A.Send');
  assert.deepEqual(fn(result,'Dynamic').calls[0].candidates,['main.go::A.Send','main.go::B.Send']);
  assert.equal(fn(result,'Deferred').cfg,undefined);
  assert.equal(fn(result,'Deferred').calls[0].mode,'defer');
  assert.ok(result.diagnostics.some(d=>d.file==='bad.go'));
  const loop=fn(result,'Retry');
  assert.ok(loop.cfg.edges.some(e=>e.kind==='continue' && e.to===loop.cfg.entry));
  assert.ok(loop.cfg.edges.some(e=>e.kind==='break' && e.to!==loop.cfg.entry));
  assert.match(loop.calls.at(-1).condition,/n<0/);
});

check('web','literal arguments constrain the reachable result set at each individual call site',()=>{
  const router=analyze('web','rough-router');
  assert.deepEqual(router.findings.map(f=>[f.function,f.value]),[['worker.js::consume','DEFER']]);
  const result=analyze('web',{'queue.ts':`
    function choose(job = 'standard') {
      if ('urgent' === job) return 'FAST'
      if (job !== 'standard') return 'VERIFY'
      return 'SLOW'
    }
    function implicitDefault() {
      const code = choose()
      if (code === 'SLOW') return 3
    }
    function fixed() {
      const id = 'urgent'
      const code = choose(id)
      if (code === 'SLOW') return 3
    }
    function route(n: number) {
      switch (n) {
        case 1: return 'RUN'
        case 2: return 'STOP'
        default: return 'UNKNOWN'
      }
    }
    function accepted() {
      const code = route(1)
      if (code === 'RUN') return 1
    }
    function rejected() {
      const code = route(2)
      if (code === 'RUN') return 1
    }
    function unsupported(n: number) {
      const code = route(n + 1)
      if (code === 'RUN') return 1
    }
  `});
  assert.deepEqual(result.findings.map(f=>[f.function,f.value]),
    [['queue.ts::fixed','FAST'],['queue.ts::rejected','STOP']]);
  assert.ok(result.diagnostics.some(d=>d.message.includes('实参')));
  assert.ok(!JSON.stringify(result).includes('"_arguments"'));
});

check('web','CommonJS, typed JSX, unreachable branches and for-loop continue use AST control flow',()=>{
  const result=analyze('web',{
    'policy.cjs':`exports.choose = n => {
      if (false) return 'UNREACHABLE'
      if (n < 0) return 'REFUSE'
      return 'OK'
    }`,
    'old.cjs':`const {choose:check}=require('./policy.cjs')
      function send(n) {
        const result = check(n)
        if (result == 'OK') return 'print'
      }
      function skipped(n) {
        return 'skip'
        const result = check(n)
        if (result === 'OK') return 'print'
      }`,
    'screen.tsx':`export const Row = (n:number) => n ? <b/> : null
      export function index(n:number) {
        for(let i=0;i<n;i++) {
          if(i===0) continue
          Row(i)
        }
      }
      export function once() {
        do { return 'first' } while(false)
      }`
  });
  assert.deepEqual(result.findings.map(f=>[f.function,f.value]),[['old.cjs::send','REFUSE']]);
  assert.deepEqual(fn(result,'exports.choose').returns.map(r=>r.value),['REFUSE','OK']);
  assert.deepEqual(fn(result,'Row').returns.map(r=>r.value),['<b/>','null']);
  assert.deepEqual(fn(result,'skipped').calls,[]);
  assert.deepEqual(fn(result,'once').returns.map(r=>r.value),['first']);
  const flow=fn(result,'index').cfg;
  const updated=flow.nodes.find(n=>n.text==='i++');
  assert.ok(flow.edges.some(e=>e.kind==='continue' && e.to===updated.id));
  assert.ok(flow.edges.some(e=>e.from===updated.id && e.to===flow.nodes.find(n=>n.kind==='loop').id));
});

check('go','Go constants narrow the state space and platform variants remain unresolved',()=>{
  const result=analyze('go',{
    'linux_linux.go':'package desk\nfunc system() string{return "unix"}',
    'windows_windows.go':'package desk\nfunc system() string{return "windows"}',
    'rules.go':`package desk
func State(n int) string {
  if false { return "IMPOSSIBLE" }
  if 0 > n { return "REJECT" }
  if n == 0 { return "HOLD" }
  return "PASS"
}
func Fixed() {code:=State(2); if code=="PASS" { return }}
func Denied() {code:=State(-1); if code=="PASS" { return }}
func Name() string { return system() }
func Batch(n int) {
  for i:=0;i<n;i++ {
    if i == 0 { continue }
    Denied()
  }
}`
  });
  assert.deepEqual(result.findings.map(f=>[f.function,f.value]),[['rules.go::Denied','REJECT']]);
  const variant=fn(result,'Name').calls[0];
  assert.equal(variant.target,undefined);
  assert.deepEqual(variant.candidates,['linux_linux.go::system','windows_windows.go::system']);
  const flow=fn(result,'Batch').cfg;
  assert.ok(flow.edges.some(e=>e.kind==='continue' && e.to===flow.nodes.find(n=>n.text==='i++').id));
});

check('web','Express declarations require a real factory, a literal local path and a unique handler',()=>{
  const result=analyze('web',{
    'handlers.ts':`export const submit=(req,res)=>res.send('ok')
export function list(req,res) { return res.json([]) }`,
    'server.ts':`import express, {Router as create} from 'express'
import {submit as send,list} from './handlers'
const app=express()
const router=create()
router.post('/items/:id',send)
app.get('/items',list)
router.route('/local').put((req,res)=>res.send('created'))
app.use('/mounted',router)
router.get(getPath(),list)
app.get('/made',factory())
app.get('/chain',auth,list)
if(false) app.get('/dead',list)
function fake(app:any){ app.get('/unrelated',list) }
function changed(send:any){router.post('/shadow',send)}
function shadow(express:any){const fake=express();fake.get('/not-express',list)}`,
    'more.cjs':`const app=require('express')()
function health(req,res){ return res.end() }
app.all('/health',health)
function shadow(require){const fake=require('express')(); fake.get('/not-real',health)}`,
    'server.test.ts':`import express from 'express'
import {list} from './handlers'
const testApp=express()
testApp.get('/temporary',list)`
  });
  assert.deepEqual(fn(result,'submit').declarations,[{
    kind:'http',framework:'express',method:'POST',path:'/items/:id',receiver:'router',
    file:'server.ts',line:5,confidence:'declaration',receiverSite:{file:'server.ts',line:4}
  }]);
  assert.deepEqual(fn(result,'list').declarations.map(d=>d.path),['/items']);
  const routes=result.functions.flatMap(f=>f.declarations??[]);
  assert.deepEqual(routes.map(d=>d.method+' '+d.path).sort(),
    ['* /health','GET /items','POST /items/:id','PUT /local']);
  assert.ok(routes.every(d=>d.prefix===undefined));
  assert.ok(result.diagnostics.some(d=>d.file==='server.ts'&&d.line===9));
  assert.ok(result.diagnostics.some(d=>d.file==='server.ts'&&d.line===14));
});

check('go','net/http declarations use package symbols, ServeMux bindings and handler signatures',()=>{
  const result=analyze('go',{
    'go.mod':'module example.test/routes\n',
    'handlers/list.go':`package handlers
import h "net/http"
func List(w h.ResponseWriter, r *h.Request) {}`,
    'server.go':`package main
import server "net/http"
import api "example.test/routes/handlers"
func home(w server.ResponseWriter, r *server.Request) {}
func setup() {
 server.HandleFunc("GET /items/{id}",api.List)
 server.DefaultServeMux.HandleFunc("/home",home)
 server.Handle("/fallback", server.HandlerFunc(home))
 mux:=server.NewServeMux()
 mux.HandleFunc("POST /items",func(w server.ResponseWriter,r *server.Request){})
 mux.HandleFunc(dynamic,home)
 mux.HandleFunc("/dynamic",makeHandler())
 if false { mux.HandleFunc("/dead",home) }
 other:=server.NewServeMux()
 other=external()
 other.HandleFunc("/reassigned",home)
}
func shadow(server Fake) { server.HandleFunc("/unrelated",home) }
func changed(home server.HandlerFunc) { server.HandleFunc("/shadow",home) }`,
    'server_test.go':'package main\nimport "net/http"\nfunc fixture() {http.HandleFunc("/test",home)}'
  });
  assert.deepEqual(fn(result,'List').declarations,[{
    kind:'http',framework:'net/http',method:'GET',path:'/items/{id}',receiver:'server',
    file:'server.go',line:6,confidence:'declaration'
  }]);
  const routes=result.functions.flatMap(f=>f.declarations??[]);
  assert.deepEqual(routes.map(d=>d.method+' '+d.path).sort(),
    ['* /fallback','* /home','GET /items/{id}','POST /items']);
  assert.ok(result.diagnostics.some(d=>d.file==='server.go'&&d.line===11));
  assert.ok(result.diagnostics.some(d=>d.file==='server.go'&&d.line===19));
});

check('web','Express literal middleware preserves order and source without promoting a final callback',()=>{
  const result=analyze('web',{
    'workflow.ts':`export function audit(req,res,next){ next() }
export const arrive = [
  audit,
  body('size').isNumeric(),
  async (req,res)=>dispatch(req.body)
]
export const changed = [audit,(req,res)=>res.end()]
changed.push(audit)`,
    'server.ts':`import {Router} from 'express'
import * as jobs from './workflow'
const router=Router()
router.post('/enter',jobs.arrive)
router.patch('/sign',jobs.audit,(req,res)=>res.json('ok'))
router.post('/changed',jobs.changed)
router.get('/computed',createList())
router.post('/spread', [jobs.audit,...more])
const replaced=Router()
replaced.get=spy
replaced.get('/wrong',jobs.audit)
function shadow(jobs:any) {router.post('/shadow',jobs.arrive)}`
  });
  assert.deepEqual(result.functions.flatMap(f=>f.declarations??[]),[]);
  const chains=result.diagnostics.map(d=>d.registration).filter(Boolean);
  assert.deepEqual(chains.map(d=>d.path),['/enter','/sign']);
  const [list,inline]=chains;
  assert.equal(list.binding,'middleware-chain');
  assert.equal(list.confidence,'candidate');
  assert.deepEqual(list.source,{file:'workflow.ts',line:2,name:'arrive'});
  assert.deepEqual(list.handlers.map(h=>[h.file,h.line]),[
    ['workflow.ts',3], ['workflow.ts',4], ['workflow.ts',5]
  ]);
  assert.equal(list.handlers[0].target,'workflow.ts::audit');
  assert.equal(list.handlers[1].target,undefined);
  assert.ok(result.functions.find(f=>f.id===list.handlers[2].target)?.anonymous);
  assert.equal(inline.handlers[0].target,'workflow.ts::audit');
  assert.equal(inline.handlers.length,2);
});

check('go','net/http factories require an actual returned closure or a unique method on a concrete result',()=>{
  const result=analyze('go',{
    'types.go':`package site
import "net/http"
type A struct{}
type B struct{}
type C struct{A}
func (a *A) ServeHTTP(w http.ResponseWriter, r *http.Request){}
func (b *B) ServeHTTP(w http.ResponseWriter, r *http.Request){}
func newA() *A { return &A{} }
func choose() http.Handler {if flag {return &A{}}; return &B{}}
func promoted() *C {return &C{}}
func cb(w http.ResponseWriter,r *http.Request,k string){}
func wrap(fn func(http.ResponseWriter,*http.Request,string)) http.HandlerFunc {
  return func(w http.ResponseWriter,r *http.Request){fn(w,r,"input")}
}
func maybe() http.HandlerFunc {
  if flag { return func(w http.ResponseWriter,r *http.Request){} }
  return func(w http.ResponseWriter,r *http.Request){}
}
func inherited() A {return A{}}`,
    'router.go':`package site
import "net/http"
func register(){
  http.HandleFunc("/read",wrap(cb))
  http.Handle("/", newA())
  http.Handle("/dynamic", choose())
  http.HandleFunc("/branch",maybe())
  http.Handle("/promoted",promoted())
  http.Handle("/wrong-receiver",inherited())
  http.Handle("/wrong-arity", newA(7))
}
func shadow(newA func() *A) { http.Handle("/shadow",newA()) }`
  });
  const endpoints=result.functions.flatMap(f=>(f.declarations??[]).map(d=>[f,d]));
  assert.equal(endpoints.length,2);
  const [method,service]=endpoints.find(([,d])=>d.path==='/');
  assert.equal(method.symbol,'A.ServeHTTP');
  assert.equal(service.binding,'serve-http');
  assert.deepEqual(service.via,{file:'types.go',line:8,function:'types.go::newA'});
  const [closure,wrapped]=endpoints.find(([,d])=>d.path==='/read');
  assert.ok(closure.anonymous);
  assert.equal(closure.line,13);
  assert.equal(wrapped.binding,'factory-return');
  assert.deepEqual(wrapped.via,{file:'types.go',line:12,function:'types.go::wrap'});
  assert.equal(fn(result,'cb').declarations,undefined);
  assert.deepEqual(result.diagnostics.filter(d=>d.registration?.binding==='factory-candidate')
    .map(d=>d.registration.path),['/dynamic','/branch','/promoted','/wrong-receiver','/wrong-arity','/shadow']);
});

check('go','an import cycle gets a source diagnostic and unrelated dropped errors remain visible',()=>{
  const result=analyze('go',{
    'go.mod':'module local.test/cycle\n',
    'first/a.go':`package first
import "local.test/cycle/second"
func Fetch() string { if second.Bad(){return "WAIT"}; return "OK" }`,
    'second/b.go':`package second
import "local.test/cycle/first"
func Bad() bool { return first.Fetch()=="BAD" }`,
    'independent/cleanup.go':`package independent
type Handle struct{}
func (Handle) Close() error { return err }
func Cleanup(h Handle){ h.Close() }`
  });
  assert.ok(result.diagnostics.some(d=>d.file==='second/b.go'&&d.line===2&&/cyclic local import/.test(d.message)));
  assert.equal(fn(result,'Fetch').calls[0].target,undefined);
  assert.equal(fn(result,'Cleanup').calls[0].target,'independent/cleanup.go::Handle.Close');
  assert.deepEqual(result.findings.map(f=>[f.function,f.value,f.confidence]),[
    ['independent/cleanup.go::Cleanup','error','candidate']
  ]);
});

check('web','Express response actions follow the bound parameter and stay separate from returns',()=>{
  const result=analyze('web',{
    'orders.ts':`export function decide(request, reply, next) {
  if (request.blocked) {
    return reply
      .status(403)
      .json({reason:'blocked'})
  }
  if (request.moving) return reply.redirect(307, '/new')
  if (request.page) {
    reply.render('order', {id:request.id})
    return
  }
  reply.status(request.code)
  reply.send('saved')
}
export function receipt(req,res) { res.render('receipt') }`,
    'index.ts':`import {Router} from 'express'
import {decide,receipt} from './orders'
const router=Router()
router.get('/orders',decide)
router.get('/receipt',receipt)`
  });
  const action=fn(result,'decide'),rows=action.responses;
  assert.deepEqual(rows.map(r=>[r.kind,r.method,r.line,r.status]),[
    ['status','status',4,403],['send','json',5,403],['send','redirect',7,307],
    ['send','render',9,undefined],['status','status',12,undefined],['send','send',13,undefined],
  ]);
  assert.ok(rows.every(r=>r.receiver==='reply'&&r.file==='orders.ts'&&r.framework==='express'));
  assert.equal(rows[1].condition,'request.blocked');
  assert.equal(rows[0].node,rows[1].node);
  assert.match(rows[5].condition,/!\(request\.page\)/);
  assert.match(rows[1].text,/status\(403\)\s*\.json/);
  for (const row of rows) assert.ok(action.cfg.nodes.some(n=>n.id===row.node&&n.line<=row.line&&row.end<=n.end));
  const render=fn(result,'receipt');
  assert.deepEqual(render.responses.map(r=>[r.kind,r.method,r.status]),[['send','render',undefined]]);
  assert.deepEqual(render.returns.map(r=>[r.kind,r.value]),[['implicit','undefined']]);
});

check('web','a method name, an alias, a callback, a replacement, or a middleware chain cannot prove a response',()=>{
  const result=analyze('web',{
    'app.js':`import express from 'express'
const app=express()
function helper(req,res){res.send('not registered')}
app.get('/wrong',(res,writer)=>{res.send('request');writer.fallback().json({})})
app.get('/shadow',(req,out)=>{{const out=req.audit;out.send('log')}})
app.get('/alias',(req,res)=>{const dst=res;dst.json({});helper(req,res)})
app.get('/swap',(req,res)=>{res=req.log;res.send('internal')})
app.get('/patch',(req,res)=>{res.send=req.log;res.send('internal')})
app.get('/aliaspatch',(req,res)=>{const copy=res;copy.send=req.log;res.send('internal')})
app.get('/destructure',(req,res)=>{({res}=req);res.send('internal')})
app.get('/set',(req,res)=>{Object.assign(res,req);res.send('internal')})
app.get('/render',(req,res)=>{res.render('v',callback);res.render('v',{},(err,html)=>log(html))})
app.get('/middleware',verify,(req,res)=>{res.send('chain')})
app.get('/dynamic',(req,res)=>{defer(()=>res.json({}));res?.send('maybe')})
app.get('/dead',(req,res)=>{if(false) res.send('never'); return; res.json({})})
app.get('/error',(err,req,res,next)=>{req.send('request');res.json({})})`
  });
  assert.ok(result.functions.filter(f=>f.declarations).length>=10);
  assert.deepEqual(result.functions.flatMap(f=>f.responses??[]),[]);
});

check('go','net/http writes, package aliases and literal codes retain conditions and source',()=>{
  const result=analyze('go',{
    'service.go':`package orders
import h "net/http"
import out "fmt"
import files "io"
import codec "encoding/json"
import tpl "html/template"
var card = tpl.Must(tpl.New("order").Parse("order"))
func view(dst h.ResponseWriter, r *h.Request){
 if bad {h.Error(dst,"invalid",h.StatusBadRequest);return}
 if moved {h.Redirect(dst,r,"/new",307);return}
 if json {codec.NewEncoder(dst).Encode(order);return}
 if html {card.Execute(dst,order);return}
 dst.WriteHeader(code())
 files.WriteString(dst,"name")
 out.Fprintf(dst,"id%d",42)
 dst.Write(content)
}
func hook(){ h.HandleFunc("/orders",view) }`
  });
  const endpoint=fn(result,'view');
  assert.deepEqual(endpoint.responses.map(r=>[r.method,r.line,r.status]),[
    ['http.Error',9,400],['http.Redirect',10,307],['json.NewEncoder.Encode',11,undefined],
    ['template.Execute',12,undefined],['WriteHeader',13,undefined],['io.WriteString',14,undefined],
    ['fmt.Fprintf',15,undefined],['Write',16,undefined]
  ]);
  assert.ok(endpoint.responses.every(r=>r.receiver==='dst'&&r.framework==='net/http'&&r.kind==='send'));
  assert.equal(endpoint.responses[0].condition,'bad');
  assert.match(endpoint.responses[1].condition,/!\(bad\)/);
  assert.match(endpoint.responses.at(-1).condition,/!\(html\)/);
  assert.match(endpoint.responses[0].text,/h\.StatusBadRequest/);
  assert.equal(endpoint.returns.at(-1).value,'void');
});

check('go','net/http rejects forwarded, shadowed, replaced and deferred response destinations',()=>{
  const result=analyze('go',{
    'service.go':`package orders
import "net/http"
import "fmt"
import "encoding/json"
func helper(w http.ResponseWriter,r *http.Request){ w.WriteHeader(204) }
func indirect(w http.ResponseWriter,r *http.Request){
 helper(w,r)
 fmt.Fprintf(logFile,"trace")
 fake.Execute(w,data)
 json.NewEncoder(buffer).Encode(data)
 {w:=logger; w.WriteHeader(418)}
 {http:=fake; http.Error(w,"bad",500)}
 {fmt:=fake; fmt.Fprintln(w,"trace")}
 dst:=w
 dst.Write(data)
 defer w.WriteHeader(202)
}
func swapped(w http.ResponseWriter, r *http.Request){w=other;w.WriteHeader(500)}
func escaped(w http.ResponseWriter, r *http.Request){p:=&w; *p=other;w.Write(data)}
func hook(){
 http.HandleFunc("/indirect",indirect)
 http.HandleFunc("/swapped",swapped)
 http.HandleFunc("/escaped",escaped)
}`
  });
  assert.equal(result.functions.filter(f=>f.declarations).length,3);
  assert.deepEqual(result.functions.flatMap(f=>f.responses??[]),[]);
});

check('web','multi-line status and a subsequent send keep separate evidence and no assumed default',()=>{
  const result=analyze('web',{
    'review.js':`import express from 'express'
const app=express()
app.get('/review',(req,res)=>{
  if (!req.ok) return res.status(
    409
  ).send('retry')
  if (req.blank) return res.sendStatus(204)
  res.redirect('/confirmed')
})`
  });
  const fn=result.functions.find(f=>f.declarations);
  assert.deepEqual(fn.responses.map(x=>[x.line,x.end,x.method,x.status,x.statusLine]),[
    [4,6,'status',409,5],[6,6,'send',409,undefined],[7,7,'sendStatus',204,undefined],
    [8,8,'redirect',undefined,undefined]
  ]);
});

check('go','multi-line net/http status follows a lexical package name and leaves changed values unresolved',()=>{
  const result=analyze('go',{
    'review.go':`package review
import h "net/http"
func view(w h.ResponseWriter,r *h.Request){
 if restricted {w.WriteHeader(
    h.StatusUnauthorized,
 ); return}
 {h:=custom; w.WriteHeader(h.StatusOK)}
 w.WriteHeader(dynamic())
}
func init(){h.HandleFunc("/review",view)}`
  });
  assert.deepEqual(fn(result,'view').responses.map(x=>[x.line,x.end,x.status,x.statusLine]),[
    [4,6,401,5],[7,7,undefined,undefined],[8,8,undefined,undefined]
  ]);
});
