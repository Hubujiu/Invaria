import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { fixture } from './helpers.mjs'

const main = 'src/cache/records.go', lib = 'src/cache/lib.go'
const id = name=>main+'#'+name
const scan = (source,check,extra={})=>fixture({[main]:source,...extra},async(root,put)=>{
  const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  async function refresh(changes={},full=false) {
    put(changes)
    const sync = await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,sync}
  }
  return check((await refresh()).facts,{run,refresh})
})
const uses = (facts,fn)=>facts.uncertainties.filter(u=>u.enclosing===id(fn) && u.reason.code.startsWith('VALUE_'))
const targets = (facts,fn)=>uses(facts,fn).map(u=>{
  assert.equal(u.evidence.candidateSetClosed,false)
  assert.equal(u.evidence.flow.open,true)
  return [u.subject.effectBound,...u.evidence.flow.targets]
})

test('Go handle rebinding and close are separate from file I/O, including in constructors',()=>scan(`package cache
import disk "os"
type Bucket struct { path string; output *disk.File }
func Make(name string) *Bucket {
  b := &Bucket{path:name}
  b.output, _ = disk.Create(b.path)
  return b
}
func (b *Bucket) Release(){ if b.output!=nil { b.output.Close(); b.output=nil } }
func (b *Bucket) Swap(next *disk.File){ b.output=next }
func (b *Bucket) Reopen(){ b.output,_=disk.Open(b.path) }
func (b *Bucket) Append(){ b.output.WriteString("x") }
func (b *Bucket) Inspect(){ b.output.Stat() }
func (b *Bucket) List(){ b.output.ReadDir(-1) }
func (b *Bucket) Wrong(){ b.output.ReadDir(); b.output.Stat(1) }
`,async(f,{run})=>{
  const path = id('Bucket.path::file'), file = id('Bucket.output'), dir = file+'::directory'
  assert.deepEqual(targets(f,'Make'),[['may-write',path]])
  assert.deepEqual(targets(f,'Reopen'),[['may-read',path]])
  assert.deepEqual(targets(f,'Append'),[['may-write',file]])
  assert.deepEqual(targets(f,'Inspect'),[['may-read',file]])
  assert.deepEqual(targets(f,'List'),[['may-read',dir]])
  for (const fn of ['Release','Swap','Wrong']) assert.deepEqual(targets(f,fn),[])
  assert(!f.accesses.some(a=>[file,path,dir].includes(a.binding)))
  const read = (fn,binding,view='possible')=>run('effects',{start:id(fn),binding,kind:'read',view})
  const list = await read('List',dir)
  assert.equal(list.complete,false)
  assert.equal(list.items.length,1)
  assert.equal(list.items[0].path[0].provenance,'candidate')
  assert.deepEqual((await read('List',dir,'confirmed')).items,[])
  assert.deepEqual((await read('List',file)).items,[])
  assert.deepEqual((await read('Inspect',dir)).items,[])
  assert.deepEqual((await read('Wrong',dir)).items,[])
}))

test('Go directory derivation preserves rename source and destination through function results',()=>scan(`package cache
import "os"
import p "path/filepath"
type Pair struct { source, destination string }
func child(name string) string { root:=p.Dir(name); return p.Join(root, "copy") }
func (b *Pair) Move(){ os.Rename(b.source, child(b.destination)) }
func (b *Pair) Check(){ os.ReadDir(p.Dir(b.source)) }
func (b *Pair) Choose(flag bool){
  key:=p.Join(b.source,"member")
  if flag {key=b.destination}
  os.ReadFile(key)
}
func (b *Pair) Base(){ os.Stat(p.Base(b.source)) }
func (b *Pair) Hide(p fake){ os.Stat(p.Dir(b.source)) }
`,f=>{
  const rows = uses(f,'Move')
  assert.deepEqual(targets(f,'Move'),[
    ['may-write',id('Pair.source::file')],['may-write',id('Pair.destination::directory')]
  ])
  assert.notEqual(rows[0].evidence.argumentSite.column,rows[1].evidence.argumentSite.column)
  assert.deepEqual(rows[1].evidence.flow.steps.map(s=>s.kind),['result','argument'])
  assert.deepEqual(targets(f,'Check'),[['may-read',id('Pair.source::directory')]])
  assert.deepEqual(targets(f,'Choose').map(([,target])=>target).sort(),[
    id('Pair.destination::file'),id('Pair.source::directory')
  ])
  for (const fn of ['Base','Hide']) assert.deepEqual(targets(f,fn),[])
}))

test('Go io/fs respects the virtual root, handle contracts and import identity',()=>scan(`package cache
import v "io/fs"
import "os"
import mock "example.org/io/fs"
type Shelf struct {
  base, name string
  store v.FS
  entry v.File
  listing v.ReadDirFile
  fake mock.File
}
func (s *Shelf) root() v.FS { return os.DirFS(s.base) }
func (s *Shelf) Scan(){
  v.ReadFile(s.store,s.name)
  v.Stat(s.root(),s.name)
  tree,_:=v.Sub(s.store,"tmp")
  v.ReadDir(tree,".")
  f,_:=tree.Open("log")
  f.Stat()
  s.entry.Read(nil)
  s.listing.ReadDir(3)
}
func (s *Shelf) Reject(){
  s.entry.ReadDir(-1)
  s.entry.Write(nil)
  s.fake.Stat()
  s.store.ReadDir(".")
  mock.Stat(s.store,s.name)
  v.Stat(s.store)
}
func (s *Shelf) Shadow(v fake, os fake){
  v.ReadFile(s.store,"x")
  inspect(os.DirFS(s.base))
}
func inspect(tree v.FS){ v.ReadDir(tree,".") }
`,f=>{
  const store = id('Shelf.store::directory')
  assert.deepEqual(targets(f,'Scan'),[
    ['may-read',store],['may-read',id('Shelf.base::directory')],['may-read',store],
    ['may-read',store],['may-read',store],['may-read',id('Shelf.entry')],
    ['may-read',id('Shelf.listing::directory')]
  ])
  assert(!f.resources.some(s=>s.location?.via===id('Shelf.name')))
  for (const fn of ['Reject','Shadow']) assert.deepEqual(targets(f,fn),[])
  assert.deepEqual(targets(f,'inspect'),[['may-read']])
}))

const declaration = `package cache
import disk "os"
var check = disk.Stat
`
test('Go API aliases lose their contract on shadowing, replacement or address escape',()=>scan(`package cache
import "os"
type Record struct { path string }
func (r *Record) Probe(){ check(r.path) }
func (r *Record) Shadow(check func(string)){ check(r.path) }
func (r *Record) Local(){ fn:=os.Lstat; fn(r.path) }
func (r *Record) Fake(os fake){ other:=os.Stat; other(r.path) }
func (r *Record) Type(){ type os fake; other:=os.Stat; other(r.path) }
func (r *Record) Rebind(){ probe:=os.Stat; probe=fakeCheck; probe(r.path) }
`,async(f,{refresh})=>{
  const expected = [['may-read',id('Record.path::file')]]
  for (const fn of ['Probe','Local']) assert.deepEqual(targets(f,fn),expected)
  for (const fn of ['Shadow','Fake','Type','Rebind']) assert.deepEqual(targets(f,fn),[])
  for (const suffix of ['func replace(){ check=fakeCheck }','var p = &check','func setup(){ go func(){check=fakeCheck}() }','']) {
    const {facts,sync} = await refresh({[lib]:declaration+suffix})
    assert.deepEqual(targets(facts,'Probe'),suffix?[]:expected)
    assert.deepEqual(targets(facts,'Local'),expected)
    assert.equal(sync.factsSha,(await refresh({},true)).sync.factsSha)
  }
},{[lib]:declaration}))
