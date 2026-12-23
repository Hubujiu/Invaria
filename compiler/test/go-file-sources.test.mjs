import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'
import {WorkerPool} from '../plugins/worker.mjs'

const file='src/archive/storage.go', helper='src/archive/source.go', patch='src/archive/update.go'
const id=name=>file+'#'+name
const pool=new WorkerPool()
test.after(()=>pool.close())
const review=(code,check,files={})=>fixture({[file]:code,...files},async(root,put)=>{
  const run=(op,args={},actor='human')=>pool.run(()=>bus.dispatch(op,args,{root,actor}))
  const scan=async(changes={},full=false)=>{
    put(changes)
    const sync=await run('sync',{full})
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,...sync}
  }
  const effects=(fn,kind='write',view='possible')=>run('effects',{start:id(fn),kind,view})
  const expect=async(fn,kind,targets)=>{
    const possible=await effects(fn,kind)
    assert.deepEqual(possible.items.map(i=>i.binding).sort(),targets.map(id).sort(),fn)
    for (const item of possible.items) assert(item.path.some(step=>step.provenance==='candidate'))
    const confirmed=await effects(fn,kind,'confirmed')
    assert.equal(confirmed.total,0,fn)
    assert.equal(confirmed.staticTruth,'unknown',fn)
  }
  return check(await scan(),{run,scan,effects,expect})
})
const observed=(facts,fn)=>facts.uncertainties.filter(u=>u.enclosing===id(fn) && u.reason.code.startsWith('VALUE_'))
const locations=(facts,fn)=>observed(facts,fn).filter(u=>u.evidence.flow?.targets.some(t=>t.includes('::')))
const provider=`package archive
import "os"
import route "path/filepath"
func open(root string)(*os.File,error){
  return os.OpenFile(route.Join(root,"page"),os.O_RDWR|os.O_CREATE,0600)
}
func location(root string)(string,error){ return route.Join(root,"old"),nil }
`
const client=`package archive
import disk "os"
import route "path/filepath"
import "io"
type Set struct { base, spare, name string; active *disk.File }
func (s *Set) Begin() { s.active,_=open(s.base) }
func (s *Set) Alternative(b []byte) { f,err:=open(s.spare); if err==nil { f.WriteAt(b,7) } }
func (s *Set) Inspect(b []byte){s.active.Read(b)}
func (s *Set) Fetch(b []byte){ alias:=s.active; alias.ReadAt(b,1) }
func (s *Set) Commit(b []byte){s.active.Write(b)}
func (s *Set) Update(b []byte){s.active.WriteAt(b,8)}
func (s *Set) Reset(){s.active.Truncate(0)}
func (s *Set) All(){io.ReadAll(s.active)}
func (s *Set) Move(){old,err:=location(s.base); if err==nil{disk.Rename(old,route.Join(s.spare,"new"))}}
func (s *Set) Drop(){p,_:=location(s.spare); disk.Remove(p)}
func (s *Set) Label() string { return route.Join(s.base,s.name) }
func (s *Set) Release() { _=s.active.Name();_=s.active.Fd();s.active.Close(); s.active=nil }
`

test('Go stores a compatible handle source, keeping helper arguments, fields and directory roots separate',()=>
  review(client,async({facts},{expect})=>{
    for(const [kind,methods] of [['read',['Inspect','Fetch','All']],['write',['Commit','Update','Reset']]]){
      for(const name of methods){
        const [op]=locations(facts,name)
        assert.equal(op.evidence.flow.open,true)
        assert.equal(op.evidence.candidateSetClosed,false)
        assert.deepEqual(op.evidence.flow.steps.map(s=>[s.kind,s.from,s.to,s.selected]),
          [['store',id('Begin'),id('Set.active'),true]])
        assert.deepEqual(op.evidence.flow.targets,[id('Set.base::directory')])
        assert.equal(observed(facts,name).length,2)
        await expect(name,kind,['Set.active','Set.base::directory'])
      }
    }
    for(const fn of ['Label','Release']) assert.deepEqual(observed(facts,fn),[])
    assert.deepEqual(locations(facts,'Alternative').map(u=>u.evidence.flow.targets),[[id('Set.spare::directory')]])
    assert.deepEqual(locations(facts,'Drop').map(u=>u.evidence.flow.targets),[[id('Set.spare::directory')]])
    const moves=locations(facts,'Move')
    assert.deepEqual(moves.map(u=>u.evidence.flow.targets),[[id('Set.base::directory')],[id('Set.spare::directory')]])
    assert.notEqual(moves[0].evidence.argumentSite.column,moves[1].evidence.argumentSite.column)
    assert(!facts.resources.some(s=>s.id.endsWith('::file')))
    assert(!facts.accesses.some(a=>a.binding===id('Set.active') || a.binding.includes('::')))
  },{[helper]:provider}))

test('Go handle source reviews expire on a changed helper or binding, including same-target edits and restoration',()=>
  review(client,async(initial,{run,scan,effects})=>{
    const [site]=locations(initial.facts,'Update')
    const decision={id:site.id,kind:'write',binding:id('Set.base::directory'),rationale:'Check the open source in this snapshot.'}
    await assert.rejects(run('uncertainty resolve',decision,'ai'),{code:'HUMAN_REQUIRED'})
    await assert.rejects(run('uncertainty resolve',{...decision,binding:id('Set.active')}),{code:'INVALID_RESOLUTION'})
    await run('uncertainty resolve',decision)
    const confirmed=()=>effects('Update','write','confirmed')
    assert.deepEqual((await confirmed()).items.map(i=>[i.binding,i.assumptions]),[[decision.binding,[site.id]]])
    assert.equal((await confirmed()).staticTruth,'unknown')
    const unrelated=await scan({[patch]:'package archive\nfunc dormant(){}\n'})
    assert.deepEqual(unrelated.stale,[])
    const changed=await scan({[helper]:provider.replace('"page"','"different"')})
    assert.deepEqual(changed.stale,[site.id])
    assert.equal((await confirmed()).total,0)
    assert.equal(changed.factsSha,(await scan({},true)).factsSha)
    assert.equal((await scan({[patch]:null,[helper]:provider})).factsSha,initial.factsSha)
    assert.equal((await confirmed()).total,0)
    assert.equal((await run('projection')).projection.uncertainties.find(u=>u.id===site.id).status,'stale')
    for(const extra of ['func(s *Set)Replace(next *os.File){ s.active=next }','func(s *Set)Expose() **os.File {return &s.active}']){
      await run('uncertainty resolve',decision)
      const revoked=await scan({[patch]:'package archive\nimport "os"\n'+extra+'\n'})
      assert.deepEqual(locations(revoked.facts,'Update'),[])
      assert.equal((await confirmed()).total,0)
      assert.equal(revoked.factsSha,(await scan({},true)).factsSha)
      const back=await scan({[patch]:null})
      assert.equal(back.factsSha,initial.factsSha)
      assert.equal((await confirmed()).total,0)
    }
  },{[helper]:provider}))

test('Go descriptor permissions and no-op uses cannot borrow a named path write from an open call',()=>
  review(`package archive
import fs "os"
import p "path/filepath"
type Device struct { root, filename string; in, out, append, unknown, created, direct *fs.File }
func (d *Device) Open(flags int){
  d.in,_=fs.Open(p.Join(d.root,"in"))
  d.out,_=fs.OpenFile(p.Join(d.root,"out"),fs.O_WRONLY,0600)
  d.append,_=fs.OpenFile(d.filename,fs.O_APPEND|fs.O_WRONLY,0600)
  d.unknown,_=fs.OpenFile(d.filename,flags,0600)
  d.created,_=fs.OpenFile(d.filename,fs.O_CREATE,0600)
  d.direct,_=fs.Create(d.filename)
}
func (d *Device) Negative(b []byte){
  d.in.Write(b); d.in.Truncate(1); d.out.Read(b); d.append.WriteAt(b,1)
  d.unknown.Write(b); d.created.Write(b); d.out.WriteAt(b,-1); d.direct.Truncate(-1)
}
func (d *Device) Empty(){
  d.in.Read(nil);d.in.ReadAt([]byte{},1);d.out.Write([]byte{});d.out.WriteString("")
}
func (d *Device) Valid(b []byte){
  d.in.ReadAt(b,0);d.out.Write(b);d.append.WriteString("more");d.created.Read(b);d.direct.Truncate(0)
}
func (d *Device) NoIO(){_=d.in.Name(); _=d.in.Fd(); d.in.Close();d.in=nil}
`,({facts})=>{
    for(const fn of ['Negative','Empty','NoIO'])assert.deepEqual(locations(facts,fn),[])
    const leaf=id('Device.filename::file'),dir=id('Device.root::directory')
    assert.deepEqual(locations(facts,'Valid').map(u=>[u.subject.effectBound,...u.evidence.flow.targets]),
      [['may-read',dir],['may-write',dir],['may-write',leaf],['may-read',leaf],['may-write',leaf]])
  }))

test('Go branches, keyed construction and nested path helpers retain only compatible declared carriers',()=>
  review(`package archive
import disk "os"
import path "path/filepath"
type Pair struct { left, right string; output, mirror *disk.File }
func child(root,filename string)string{return path.Join(root,filename)}
func openOne(root string)(*disk.File,error){
   f,err:=disk.OpenFile(child(root,"item"),disk.O_RDWR,0600)
   if err!=nil { return nil,err }
   return f,nil
}
func New(cfg *Pair) *Pair {
   h,_:=openOne(cfg.left)
   clone,_:=disk.Create(child(cfg.right,"record"))
   return &Pair{output:h,mirror:clone}
}
func (p *Pair) Rotate(){p.output,_=disk.Open(child(p.right,"readable"))}
func (p *Pair) Write(b []byte){p.output.WriteAt(b,0)}
func (p *Pair) Read(b []byte){p.output.Read(b)}
func (p *Pair) Other(b []byte){p.mirror.Write(b)}
`,async({facts},{expect})=>{
    await expect('Write','write',['Pair.output','Pair.left::directory'])
    await expect('Read','read',['Pair.output','Pair.left::directory','Pair.right::directory'])
    await expect('Other','write',['Pair.mirror','Pair.right::directory'])
    assert.equal(locations(facts,'Read')[0].evidence.flow.steps.length,2)
    assert.equal(locations(facts,'Write')[0].evidence.flow.steps.length,1)
  }))

test('Go spelling, copied receivers, local shadowing and unresolved helper returns cannot confer a file source',()=>
  review(`package archive
import disk "os"
import path "path/filepath"
import fake "other.example/os"
type Device struct{ base string; copied, shadow, unknown, indirect, alias *disk.File; mimic *fake.File }
type mock interface{ Open(string)(*disk.File,error) }
func (d Device) Copy(){d.copied,_=disk.Open(d.base)}
func (d *Device) Shadow(disk mock){d.shadow,_=disk.Open(d.base)}
func (d *Device) Fake(path interface{Join(...string)string}){d.unknown,_=disk.Open(path.Join(d.base,"c"))}
func (d *Device) Other(){d.mimic,_=fake.Open(path.Join(d.base,"k"))}
func (d *Device) Alias(fn func(string)(*disk.File,error)){open:=disk.Open;open=fn;d.alias,_=open(d.base)}
func (d *Device) External(f func(string)(*disk.File,error)){d.indirect,_=f(d.base)}
func (d *Device) Inspect(b []byte){
 d.copied.Read(b); d.shadow.Read(b); d.unknown.Read(b); d.mimic.Read(b)
 d.indirect.Read(b); d.alias.Read(b)
}
`,({facts})=>{
    assert.deepEqual(locations(facts,'Inspect'),[])
    assert(!observed(facts,'Inspect').some(u=>u.reason.expression.includes('mimic')))
  }))
