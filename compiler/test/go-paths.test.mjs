import test from 'node:test'
import assert from 'node:assert/strict'
import { native } from '../plugins/builtin/languages/native.mjs'
import { bus } from '../commands/index.mjs'
import { fixture } from './helpers.mjs'

const go = 'src/model.go', java = 'src/Model.java'
function parse(source,file=go,extra={}) {
  const plugin = native.find(p=>p.manifest.id==='lang-'+(file===go?'go':'java'))
  const {byFile} = plugin.parse({files:{[file]:source,...extra},options:{}})
  for (const ir of Object.values(byFile)) assert.deepEqual(ir.parseErrors,[])
  return byFile[file]
}
const effects = (ir,fn)=> (ir.syntax.flow ?? []).filter(r=>r.operation && r.from.endsWith('#'+fn))
const inspect = (files,check)=>fixture(files,async root=>{
  await bus.dispatch('sync',{}, {root})
  const {facts} = await bus.dispatch('facts',{}, {root})
  assert.deepEqual(facts.parseErrors,[])
  return check(facts)
})

test('Go standard-library calls and builtins cannot be inferred by spelling alone',()=>{
  const ir = parse(`package model
import disk "os"
import mock "example.test/os"
import "path/filepath"
type Vault struct{ path string; data []byte; rows map[string][]byte }
func clear([]byte){}
func (v *Vault) Ignore(copy func([]byte,[]byte), delete func(map[string][]byte,string)) {
  clear(v.data)
  copy(v.data, v.data)
  delete(v.rows, "x")
  mock.WriteFile(v.path, v.data, 0)
  disk := mock.Device{}
  disk.ReadFile(v.path)
  filepath.Join(v.path, "x")
  _ = v.path
}
func (v *Vault) Misleading(filepath fake) {
  disk.ReadFile(filepath.Join(v.path, "x"))
  disk.ReadFile(v.data)
  disk.ReadFile(v.path, 0)
}
`)
  for (const fn of ['Ignore','Misleading']) {
    assert(!effects(ir,fn).some(r=>r.operation.resourceKind || r.operation.kind==='write'))
  }
})

test('Go ambiguous promotion, unknown embeddings and local copies cannot confirm writes',()=>{
  const ir = parse(`package model
type Core struct { Count int; Flags [3]byte }
type A struct { Core }
type B struct { *Core }
type Both struct { A; B }
type Blind struct { Core; Unknown }
type Shadow struct { Core; Count int }
func (b *Both) Ambiguous(){ b.Count++ }
func (b *Blind) UnknownBase(){ b.Count++ }
func (s Shadow) Copied(){
  s.Count++
  s.Flags[0]++
  clear(s.Flags[:])
  x := s.Flags
  clear(x[:])
}
func (s *Shadow) Change(){ s.Count++ }
`)
  for (const fn of ['Ambiguous','UnknownBase','Copied']) assert.deepEqual(effects(ir,fn),[])
  assert.deepEqual(effects(ir,'Change').map(r=>r.value.symbol),[go+'#Shadow.Count'])
})

test('Go generic syntax does not turn an indexed callback or a shadowed name into a static call',()=>{
  const ir = parse(`package model
func apply[T any](x T){}
func run(){}
type Registry map[int]func(int)
var handlers Registry
func use(apply Registry, k int){
  apply[k](2)
  handlers[k](3)
  local := handlers
  local[k](4)
  apply[k]()
}
`)
  assert.deepEqual(ir.calls,[])
  assert.equal(ir.uncertainties.filter(r=>r.enclosing===go+'#use' &&
    ['dynamic-key','dynamic-dispatch'].includes(r.kind)).length,4)
})

test('Go call coordinates cover the expression and retain the position of each argument',()=>{
  const ir = parse(`package model
type Stuff struct { data []byte; other []byte; cache map[string][]byte }
func (s *Stuff) Edit(){
  copy(
    s.data,
    s.other,
  )
  delete(s.cache, "x")
  clear(s.data)
  s.data = append(s.data, 0)
}
`)
  const ops = effects(ir,'Edit').filter(r=>['copy','clear','delete','append'].includes(r.operation.method))
  assert.deepEqual(ops.map(({line,column,end,operation:o})=>[line,column,end,o.kind,o.certainty,
    o.argumentSite?.line,o.argumentSite?.column]),[
    [4,3,7,'write','direct',5,5],[4,3,7,'read','direct',6,5],
    [8,3,8,'write','direct',8,10],[9,3,9,'write','direct',9,9],[10,12,10,'write','open',10,19]
  ])
  assert(ops.every(r=>r.operation.expression.startsWith(r.operation.method+'(')))
})

test('Go typed projections retain a shared root without confirming an inner write',()=>inspect({
  [go]:`package model
type Values []byte
type Cache map[string]Values
type Vault struct { rows Cache; data Values }
func (v *Vault) Edit(k string, reset bool){
  copy(v.rows[k], v.data)
  x := v.rows[k]
  if reset { x = make(Values, 3) }
  copy(x[:], v.data)
  x = append(x, 1)
  clear(x)
  pass(v.rows[k])
  y := v.data[1:]
  copy(y, x)
}
func pass(bytes []byte){ change(bytes) }
func change(dst []byte){ copy(dst, []byte("copy")) }
`
},facts=>{
  const writes = facts.uncertainties.filter(u=>u.subject.effectBound==='may-write')
  const names = writes.map(u=>[u.reason.expression,u.evidence.flow.targets])
  const rows = [go+'#Vault.rows']
  assert.deepEqual(names,[
    ['copy(v.rows[k], v.data)',rows],['copy(x[:], v.data)',rows],['append(x, 1)',rows],
    ['clear(x)',rows],['copy(y, x)',[go+'#Vault.data']],['copy(dst, []byte("copy"))',rows]
  ])
  assert.equal(writes.at(-1).evidence.flow.steps.length,2)
  assert(!facts.accesses.some(a=>a.kind==='write'))
}))

test('Go promotion follows unique shallowest paths and pointer crossings across source files',()=>{
  const ir = parse(`package model
func (b *Box) Edit(){ b.Count++; b.Node.Core.Count++; clear(b.Rows) }
func (b Box) Value(){ b.Count++; delete(b.Rows,"k") }
func (d Dup) Separate(){ d.A.Count++ }
func (m *Masked) Shallow(){ m.Count++ }
`,go,{'src/types.go':`package model
type Core struct { Count int; Rows map[string]int }
type Node struct{ *Core }
type Box struct{ Node }
type A struct{ *Core }
type Dup struct{ A; Node }
type Masked struct{ Box; Count int }
`})
  const names = fn=>effects(ir,fn).map(r=>[r.value.symbol,r.operation.certainty])
  const count = ['src/types.go#Core.Count','direct'], rows = ['src/types.go#Core.Rows','direct']
  assert.deepEqual(names('Edit'),[count,count,rows])
  assert.deepEqual(names('Value'),[count,rows])
  assert.deepEqual(names('Separate'),[count])
  assert.deepEqual(names('Shallow'),[['src/types.go#Masked.Count','direct']])
})

test('Go file APIs require a typed path or handle and retain only directory roots after joining',()=>{
  const ir = parse(`package model
import disk "os"
import streams "io"
import route "path/filepath"
type Vault struct { path string; root string; handle *disk.File }
func (v *Vault) Run(child string){
  disk.ReadFile(v.path)
  name := route.Join(v.root, child)
  disk.WriteFile(name, nil, 0600)
  disk.ReadDir(v.root)
  disk.MkdirAll(v.root, 0700)
  f, err := disk.Open(v.path)
  if err == nil { streams.Copy(v.handle, f) }
  streams.ReadAll(v.handle)
  disk.OpenFile(v.path, disk.O_WRONLY|disk.O_CREATE, 0600)
}
`)
  assert.deepEqual(effects(ir,'Run').filter(r=>r.operation.method!=='.').map(({operation:o,value:v})=>
    [o.method,o.kind,o.resourceKind,v.symbol,o.certainty]),[
    ['os.ReadFile','read','file',go+'#Vault.path','open'],
    ['os.WriteFile','write','directory',go+'#Vault.root','open'],
    ['os.ReadDir','read','directory',go+'#Vault.root','open'],
    ['os.MkdirAll','write','directory',go+'#Vault.root','open'],
    ['os.Open','read','file',go+'#Vault.path','open'],
    ['io.Copy','write',undefined,go+'#Vault.handle','open'],
    ['io.Copy','read','file',go+'#Vault.path','open'],
    ['io.ReadAll','read',undefined,go+'#Vault.handle','open'],
    ['os.OpenFile','write','file',go+'#Vault.path','open']
  ])
})

test('Java NIO requires a proven standard type, including at the source of a composed path',()=>{
  const ir = parse(`import java.nio.file.*;
class Model {
  String location;
  Path root;
  void save(String name) throws Exception {
    var path = Path.of(location);
    Files.writeString(path, "hello");
    Files.readAllBytes(root.resolve(name));
    Files.list(root);
  }
  void avoid(Fake Files, Fake Paths) throws Exception {
    Files.readAllBytes(root);
    java.nio.file.Files.delete(Paths.get(location));
  }
  void custom(Fake arg) throws Exception { Files.readString(arg.resolve(location)); }
}`,java)
  assert.deepEqual(effects(ir,'save').filter(r=>r.operation.method!=='.').map(({operation:o,value:v})=>
    [o.method,o.kind,o.resourceKind,v.symbol]),[
    ['java.nio.file.Files.writeString','write','file',java+'#Model.location'],
    ['java.nio.file.Files.readAllBytes','read','directory',java+'#Model.root'],
    ['java.nio.file.Files.list','read','directory',java+'#Model.root']
  ])
  for (const fn of ['avoid','custom']) assert(!effects(ir,fn).some(r=>r.operation.resourceKind))
})

test('Go and Java linked path effects stay separate from file-name reads and propagate directory roots',()=>inspect({
  [go]:`package model
import "os"
import "path/filepath"
const fallback = "tmp.txt"
type Disk struct{ path, dir string; file *os.File }
func (d *Disk) Label() string { return d.path }
func (d *Disk) Start(){
  os.ReadFile(d.path)
  os.ReadFile(fallback)
  os.ReadFile("new.cfg")
  d.file.WriteString("x")
  pass(filepath.Join(d.dir, "record"))
  file, _ := os.Open(d.path)
  touch(file)
}
func pass(p string){ emit(p) }
func emit(path string){ os.WriteFile(path, nil, 0600) }
func touch(file *os.File){ file.Read(nil) }
`,
  [java]:`import java.nio.file.Path;
import java.nio.file.Files;
class Model {
  String root;
  String file;
  void start() throws Exception { save(Path.of(root, "child")); save(Path.of(file)); }
  static void save(Path p) throws Exception { Files.delete(p); }
}`
},facts=>{
  const paths = facts.resources.map(r=>r.id).sort()
  const via = go+'#Disk.path::file', root = go+'#Disk.dir::directory'
  assert.deepEqual(paths,[via,root,go+'#fallback::file',java+'#Model.root::directory',java+'#Model.file::file'].sort())
  assert(facts.resources.every(r=>r.id===r.location.via+'::'+r.location.kind))
  const reviews = from=>facts.uncertainties.filter(u=>u.enclosing===from && u.reason.code.startsWith('VALUE_'))
  assert.deepEqual(reviews(go+'#Label'),[])
  assert.deepEqual(reviews(go+'#Start').map(u=>u.evidence.flow.targets),
    [[via],[go+'#fallback::file'],[],[go+'#Disk.file'],[via]])
  assert.deepEqual(reviews(go+'#touch')[0].evidence.flow.targets,[via])
  const forwarded = reviews(go+'#emit')[0]
  assert.deepEqual(forwarded.evidence.flow.targets,[root])
  assert.equal(forwarded.evidence.flow.steps.length,2)
  assert.equal(forwarded.evidence.candidateSetClosed,false)
  assert.deepEqual(reviews(java+'#save')[0].evidence.flow.targets,
    [java+'#Model.file::file',java+'#Model.root::directory'])
  assert(!facts.accesses.some(a=>paths.includes(a.binding)))
}))

test('Go indexed callbacks and function fields preserve open candidates including single-argument syntax',()=>inspect({
  [go]:`package model
type Mux struct { slots map[int]func(int); handler func(int) }
func live(n int){}
func (m *Mux) Store(k int){ m.slots[k] = live; m.handler = live }
func (m *Mux) Fire(k int){
  m.slots[k](0)
  (m.slots[k])(1)
  m.handler(2)
  alias := m.handler
  alias(3)
}
`
},facts=>{
  const dispatch = facts.uncertainties.filter(u=>u.enclosing===go+'#Fire' && u.subject.kind==='call')
  assert.equal(dispatch.length,4)
  for (const u of dispatch) {
    assert.deepEqual(u.evidence.flow?.targets,[go+'#live'])
    assert.equal(u.evidence.candidateSetClosed,false)
  }
  assert.deepEqual(facts.calls,[])
}))

test('Go promoted methods supply declared candidates and arguments without becoming static calls',()=>inspect({
  [go]:`package model
import "os"
type Core struct {}
func (c *Core) Save(p string){ os.WriteFile(p, nil, 0600) }
type Vault struct { *Core; filename string }
func (v *Vault) Run(){ v.Save(v.filename) }
type Alt struct {}
func (a *Alt) Save(s string){}
type Both struct{ *Core; *Alt }
func (b *Both) Ambiguous(){ b.Save("x") }
`
},facts=>{
  const run = facts.uncertainties.find(u=>u.enclosing===go+'#Run' && u.subject.kind==='call')
  assert.deepEqual(run.evidence.flow?.targets,[go+'#Save@1'])
  assert.equal(run.evidence.flow.declared,true)
  const write = facts.uncertainties.find(u=>u.enclosing===go+'#Save@1' && u.reason.code==='VALUE_WRITE')
  assert.deepEqual(write.evidence.flow.targets,[go+'#Vault.filename::file'])
  assert.equal(write.evidence.flow.steps[0].declared,true)
  assert(!facts.uncertainties.find(u=>u.enclosing===go+'#Ambiguous').evidence.flow)
  assert.deepEqual(facts.calls,[])
}))

test('Anonymous Java methods stay scoped to their object and cannot bind an unrelated member by name',()=>inspect({
  [java]:`class Model {
  static void work(){}
  static void start(){
    Runnable task = new Runnable(){ public void run(){ Model.work(); } };
    task.run();
    new Runnable(){ public void run(){ Model.work(); } }.run();
  }
  void run(){}
}`
},facts=>{
  const calls = facts.calls.filter(c=>c.to===java+'#work')
  assert.equal(calls.length,2)
  assert(calls.every(c=>c.from!==java+'#start'))
  const open = facts.uncertainties.filter(u=>u.enclosing===java+'#start' && u.subject.kind==='call')
  assert.deepEqual(open.map(u=>u.evidence.flow?.targets),calls.map(c=>[c.from]))
  assert(open.every(u=>u.evidence.candidateSetClosed===false))
}))

test('Conditional aliases retain competing roots, and copied globals never gain direct writes',()=>inspect({
  [go]:`package model
var shared = make([]byte, 5)
var fixed [4]byte
type Store struct { other []byte }
func (s *Store) Edit(flag bool){
  x := shared
  x[0]++
  if flag { x = s.other }
  clear(x)
  pass(x)
  local := fixed
  local[0]++
}
func pass(b []byte){ copy(b, []byte("b")) }
`
},facts=>{
  const shared = go+'#shared', either = [go+'#Store.other',shared].sort()
  const writes = facts.uncertainties.filter(u=>u.reason.code==='VALUE_WRITE')
  const roots = expression=>writes.filter(u=>u.reason.expression===expression)
    .flatMap(u=>u.evidence.flow.targets).sort()
  assert.deepEqual(roots('x[0]++'),[shared])
  assert.deepEqual(roots('clear(x)'),either)
  assert.deepEqual(roots('copy(b, []byte("b"))'),either)
  assert(!facts.accesses.some(a=>a.kind==='write'))
}))

test('Go rebound receivers, method shadowing and unknown package matches cannot grant direct access',()=>{
  const ir = parse(`package model
type Base struct{ count int }
type Inner struct{ *Base }
type Outer struct{ Inner }
func (o *Outer) Edit(replace bool, next *Outer) {
  if replace { o = next }
  o.count++
}
func (o *Outer) Later(next *Outer) func(){
  f := func(){ o.count++ }
  o = next
  return f
}
func Unrelated(){ helper() }
`,go,{'src/other/helpers.go':'package model\nfunc helper(){}\n'})
  assert.deepEqual(effects(ir,'Edit').map(r=>r.operation.certainty),['open'])
  assert.deepEqual(effects(ir,'Later.<lambda>@1').map(r=>r.operation.certainty),['open'])
  assert(!ir.calls.some(c=>c.from===go+'#Unrelated'))
})

test('Returned paths and directory operations retain their source across the result boundary',()=>inspect({
  [go]:`package model
import "path/filepath"
import "os"
type Config struct{ Root string }
func (c *Config) Name() string { return filepath.Join(c.Root, "data") }
func (c *Config) Load(){ os.ReadFile(c.Name()) }
`,
  [java]:`import java.nio.file.*;
class Model {
  static String location;
  static Path resolved(){ return Path.of(location); }
  static void run() throws Exception { Files.list(resolved()); }
}`
},facts=>{
  const uses = facts.uncertainties.filter(u=>u.reason.code==='VALUE_READ')
  for (const [caller,expected] of [[go+'#Load',go+'#Config.Root'],[java+'#run',java+'#location']]) {
    const use = uses.find(u=>u.enclosing===caller)
    assert.deepEqual(use?.evidence.flow.targets,[expected+'::directory'])
    assert.equal(use.evidence.flow.steps[0].kind,'result')
  }
}))

test('Range values and parallel assignments preserve projected buffers and source coordinates',()=>{
  const ir = parse(`package model
var (
  first, second []byte
)
type Queue struct{ byID map[int][]byte; next []byte }
func (q *Queue) Process(k int){
  copy(first, second)
  for _, item := range q.byID { clear(item) }
  x, y := q.byID[k], q.next
  x, y = y, x
  copy(x,y)
  q.next = append(q.next, y...)
}
`)
  const ops = effects(ir,'Process').filter(r=>['copy','clear','append'].includes(r.operation.method))
  assert.deepEqual(ops.map(({operation:o,value:v})=>[v.symbol,o.kind,o.certainty]),[
    [go+'#first','write','direct'],[go+'#second','read','direct'],
    [go+'#Queue.byID','write','open'],[go+'#Queue.next','write','open'],[go+'#Queue.byID','read','open'],
    [go+'#Queue.next','write','open'],[go+'#Queue.byID','read','open']
  ])
  assert.deepEqual(ops.slice(-2).map(r=>r.operation.argumentSite.column),[19,27])
})
