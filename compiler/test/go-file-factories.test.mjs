import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const file='src/bundle/client.go', lib='src/bundle/utils.go'
const id=name=>file+'#'+name
const pool=new WorkerPool()
test.after(()=>pool.close())
const check=(client,helpers,verify)=>fixture({[file]:client,[lib]:helpers},async(root,put)=>{
  const run=(cmd,args={},actor='human')=>pool.run(()=>bus.dispatch(cmd,args,{root,actor}))
  const scan=async(files={},full=false)=>{
    put(files)
    const sync=await run('sync',{full})
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {...sync,facts}
  }
  const effects=(fn,kind='write',view='possible')=>run('effects',{start:id(fn),kind,view})
  const expect=async(fn,kind,targets,scalarReads=[])=>{
    const possible=await effects(fn,kind)
    assert.deepEqual(possible.items.map(i=>i.binding).sort(),targets.map(id).sort(),fn)
    assert(possible.items.every(i=>i.path.some(s=>s.provenance==='candidate')))
    const fixed=await effects(fn,kind,'confirmed')
    assert.equal(fixed.staticTruth,scalarReads.length?'true':'unknown',fn)
    assert.deepEqual(fixed.items.map(i=>i.binding).sort(),scalarReads.map(id).sort(),fn)
  }
  return verify(await scan(),{scan,run,expect,effects})
})
const rows=(facts,fn)=>facts.uncertainties.filter(u=>u.enclosing===id(fn)&&u.reason.code.startsWith('VALUE_'))
const locations=(facts,fn)=>rows(facts,fn).filter(u=>u.evidence.flow?.targets.some(t=>t.includes('::')))
const header=`package bundle
import disk "os"
type Group struct { first, second string; stream, spare *disk.File }
type Piece struct { label string }
`
const helpers=`package bundle
import "os"
import p "path/filepath"
func path(root,part string)string{return p.Join(root,part)}
func acquire(root string)*os.File{f,_:=os.OpenFile(p.Join(root,"unit"),os.O_RDWR,0600);return f}
func current(f *os.File)*os.File{return f}
`
const first='Group.first::directory', second='Group.second::directory', stream='Group.stream'

for(const [key,signature,assignment,result] of [
  ['single','*os.File','f,_:=','return f'],
  ['named','(f *os.File)','f,_=','return'],
  ['pair','(f *os.File,e error)','f,e=','return f,e'],
  ['bare','(f *os.File,e error)','f,e=','return']
]){
  const rest=signature.includes('error')?',_':''
  const factory=helpers.replace('*os.File{f,_:=',signature+'{'+assignment).replace(';return f}', ';'+result+'}')
  test('Go '+key+' file factories substitute the actual path at each call and keep the stored handle separate',()=>
    check(header+`
func(g *Group) Load(){g.stream${rest}=acquire(g.first);g.spare${rest}=acquire(g.second)}
func(g *Group) First(b []byte){f${rest}:=acquire(g.first);f.WriteAt(b,0);f.ReadAt(b,0)}
func(g *Group) Second(b []byte){f${rest}:=acquire(g.second);f.WriteAt(b,0);f.ReadAt(b,0)}
func(g *Group) handle()*disk.File{return g.stream}
func(g *Group) Chain(b []byte){g.handle().Write(b);current(g.stream).ReadAt(b,1)}
func(g *Group) Alternate(){current(g.spare).Truncate(0)}
func(g *Group) Name()string{return g.stream.Name()}
func(g *Group) Release(){g.stream.Close();g.stream=nil}
`,factory,async({facts},{expect})=>{
      for(const kind of ['read','write']){
        await expect('First',kind,[first],kind==='read'?['Group.first']:[])
        await expect('Second',kind,[second],kind==='read'?['Group.second']:[])
        await expect('Chain',kind,[stream,first])
      }
      await expect('Alternate','write',['Group.spare',second])
      for(const fn of ['First','Second','Chain','Alternate']){
        for(const issue of locations(facts,fn)){
          assert(issue.evidence.flow.open)
          assert.equal(issue.evidence.candidateSetClosed,false)
        }
      }
      for(const fn of ['Name','Release','handle'])assert.deepEqual(rows(facts,fn),[])
      assert(!facts.accesses.some(a=>a.binding.includes('::')||a.binding===id(stream)))
    }))
}

test('Go shared path helpers bind the correct directory through rename, delete and open with a dynamic leaf',()=>
  check(header+`
func(g *Group) Move(p Piece){disk.Rename(path(g.first,p.label),path(g.second,p.label))}
func(g *Group) Remove(p Piece){disk.Remove(path(g.first,p.label))}
func(g *Group) Named(p Piece){disk.Remove(item(g.second,p.label))}
func(g *Group) Input(p Piece,b []byte){f,_:=disk.Open(path(g.first,p.label));f.Read(b);f.WriteAt(b,1)}
func(g *Group) Output(p Piece,b []byte){f,_:=disk.Create(item(g.first,p.label));f.Write(b)}
func(g *Group) Parent(p Piece)string{return path(g.second,p.label)}
`,helpers+`
func item(root,key string)(name string){name=p.Join(root,key);return}
`,async({facts},{expect})=>{
    const move=locations(facts,'Move')
    assert.deepEqual(move.map(i=>i.evidence.flow.targets),[[id(first)],[id(second)]])
    assert.notEqual(move[0].evidence.argumentSite.column,move[1].evidence.argumentSite.column)
    await expect('Remove','write',[first])
    await expect('Named','write',[second])
    await expect('Input','read',[first],['Group.first'])
    await expect('Input','write',[])
    await expect('Output','write',[first])
    assert(!facts.resources.some(r=>r.id.includes('Piece.label::')))
    assert.deepEqual(rows(facts,'Parent'),[])
    assert(facts.uncertainties.some(u=>u.enclosing===id('Input')&&u.kind==='dynamic-dispatch'&&
      u.reason.summary.includes('WriteAt')&&u.reason.expressionHash))
  }))

test('Go an escaped or overwritten result cannot transfer a file origin and restoring a factory stays stale',()=>
  check(header+`
func(g *Group) Load(){g.stream=acquire(g.first)}
func(g *Group) Write(b []byte){g.stream.WriteAt(b,1)}
func(g *Group) Local(b []byte){acquire(g.second).WriteAt(b,1)}
`,helpers,async(initial,{run,scan,effects})=>{
    const [issue]=locations(initial.facts,'Write')
    const resolve={id:issue.id,binding:id(first),kind:'write',rationale:'Check this version of the file factory.'}
    const verified=()=>effects('Write','write','confirmed')
    await assert.rejects(run('uncertainty resolve',resolve,'ai'),{code:'HUMAN_REQUIRED'})
    for(const change of [
      helpers.replace('"unit"','"another"'),
      helpers.replace('*os.File{f,_:=','(f *os.File){defer func(){f=nil}();f,_='),
      helpers.replace(';return f}', ';ptr:=&f;*ptr=nil;return f}'),
      helpers.replace(';return f}', ';replace:=func(){f=nil};replace();return f}')
    ]){
      await run('uncertainty resolve',resolve)
      assert.equal((await verified()).total,1)
      const after=await scan({[lib]:change})
      assert.deepEqual(after.stale,[issue.id])
      assert.equal((await verified()).total,0)
      if(change.includes('"unit"')){
        for(const fn of ['Local','Write'])assert.deepEqual(locations(after.facts,fn),[])
      }
      assert.equal(after.factsSha,(await scan({},true)).factsSha)
      assert.equal((await scan({[lib]:helpers})).factsSha,initial.factsSha)
      assert.equal((await verified()).total,0)
      assert.equal((await run('projection')).projection.uncertainties.find(u=>u.id===issue.id).status,'stale')
    }
  }))

test('Go empty or impossible transfers preserve a handle attempt without borrowing the path of the opener',()=>
  check(header.replace('import disk','import "io"\nimport disk')+`
func(g *Group) Load(){g.stream=acquire(g.first)}
func(g *Group) Empty(){
  g.stream.Read(make([]byte,0));g.stream.Write([]byte(""));g.stream.WriteAt(make([]byte,0,16),0)
  io.CopyN(g.stream,g.stream,0);io.ReadFull(g.stream,[]byte{});io.WriteString(g.stream,"")
  io.ReadAtLeast(g.stream,make([]byte,1),2);io.CopyBuffer(g.stream,g.stream,[]byte{})
}
func(g *Group) Active(b []byte,n int64){io.CopyN(g.stream,g.stream,n);io.CopyBuffer(g.stream,g.stream,nil);io.ReadFull(g.stream,b)}
func(g *Group) Unsupported(b []byte){readonly(g.second).WriteAt(b,1)}
`,helpers+`func readonly(root string)*os.File{f,_:=os.Open(p.Join(root,"unit"));return f}
`,async({facts},{expect})=>{
    for(const kind of ['read','write']){
      await expect('Empty',kind,[stream])
      await expect('Active',kind,[stream,first])
    }
    await expect('Unsupported','write',[])
    assert.deepEqual(locations(facts,'Empty'),[])
    assert(facts.uncertainties.some(u=>u.enclosing===id('Unsupported')&&u.kind==='dynamic-dispatch'&&
      u.reason.summary.includes('WriteAt')&&u.reason.expressionHash))
  }))

const visitors=`package bundle
import "io/fs"
import "os"
import p "path/filepath"
func clean(name string,entry fs.DirEntry,e error)error{return os.Remove(name)}
func visit(root string){p.WalkDir(root,func(name string,d os.DirEntry,e error)error{return os.Remove(name)})}
func ancestor(name string,entry fs.DirEntry,e error)error{return os.Remove(p.Dir(name))}
`
const walker=`package bundle
import fs "io/fs"
import path "path/filepath"
type Group struct {first, second, item string}
func(g *Group) ViaAlias(){x:=g.first;root:=path.Join(x,"part");path.WalkDir(root,clean)}
func(g *Group) ViaName(){path.WalkDir(g.second,clean)}
func(g *Group) Left(){visit(g.first)}
func(g *Group) Right(){visit(g.second)}
func(g *Group) Ordinary(){clean(g.item,nil,nil)}
func(g *Group) Parent(){x:=path.Join(g.first,"..");path.WalkDir(x,clean)}
func(g *Group) Dynamic(){x:=path.Join(g.first,g.item);path.WalkDir(x,clean)}
func(g *Group) Changed(){x:=g.first;x=g.second;path.WalkDir(x,clean)}
func(g *Group) Escape(){path.WalkDir(g.first,ancestor)}
func(g *Group) Shadow(clean fs.WalkDirFunc){path.WalkDir(g.first,clean)}
`
test('Go named visitors and walk parameters stay conditional and distinct at each supplying call',()=>
  check(walker,visitors,async({facts},{expect})=>{
    for(const fn of ['ViaAlias','Left'])await expect(fn,'write',[first])
    for(const fn of ['ViaName','Right'])await expect(fn,'write',[second])
    await expect('Ordinary','write',['Group.item::file'])
    for(const fn of ['Parent','Dynamic','Changed','Shadow','Escape'])await expect(fn,'write',[])
    const visitor=lib+'#clean'
    assert.deepEqual(facts.calls.filter(c=>c.to===visitor).map(c=>c.from),[id('Ordinary')])
    const write=facts.uncertainties.find(u=>u.enclosing===visitor&&u.reason.code==='VALUE_WRITE')
    assert.equal(write.evidence.flow.parameter.owner,visitor)
    assert.deepEqual(write.evidence.flow.steps.filter(s=>s.conditional).map(s=>s.from).sort(),
      [id('ViaAlias'),id('ViaName')])
    assert.equal(write.evidence.candidateSetClosed,false)
  }))

test('Go visitor input reviews expire on a changed alias and cannot transfer across a missing or indirect input',()=>
  check(walker,visitors,async(initial,{run,scan,expect})=>{
    const issue=initial.facts.uncertainties.find(u=>u.enclosing===lib+'#clean'&&u.reason.code==='VALUE_WRITE')
    await run('uncertainty dismiss',{id:issue.id,rationale:'Reviewed the original sources of the named visitor.'})
    const change=await scan({[file]:walker.replace('x:=g.first;root','x:=g.second;root')})
    assert.deepEqual(change.stale,[issue.id])
    await expect('ViaAlias','write',[second])
    assert.equal(change.factsSha,(await scan({},true)).factsSha)
    assert.equal((await scan({[file]:walker})).factsSha,initial.factsSha)
    assert.equal((await run('projection')).projection.uncertainties.find(u=>u.id===issue.id).status,'stale')
    const unknown=walker.replace('visit(g.first)','visit(path.Dir(g.first))')+'func unbound(){clean("outside",nil,nil)}\n'
    const blocked=await scan({[file]:unknown})
    const clean=blocked.facts.uncertainties.find(u=>u.enclosing===lib+'#clean'&&u.reason.code==='VALUE_WRITE')
    assert(!clean.evidence.flow.targets.some(t=>t.endsWith('::directory')))
    await expect('Left','write',[])
    assert.equal(blocked.factsSha,(await scan({},true)).factsSha)
  }))

test('Go independent return branches keep their field alternatives without selecting an arbitrary source',()=>
  check(header+`
func(g *Group) pick(flag bool)string{if flag{return g.first};return g.second}
func(g *Group) Remove(flag bool){disk.Remove(g.pick(flag))}
func(g *Group) selectFile(flag bool)*disk.File{if flag{return g.stream};return g.spare}
func(g *Group) Write(flag bool,b []byte){g.selectFile(flag).Write(b)}
`,helpers,async({facts},{expect})=>{
    await expect('Remove','write',['Group.first::file','Group.second::file'])
    await expect('Write','write',[stream,'Group.spare'])
    assert.deepEqual(locations(facts,'Write'),[])
  }))

const tuples=`package bundle
import "os"
import p "path/filepath"
func pick(root string)(int,*os.File,error){
  out,err:=os.OpenFile(p.Join(root,"unit"),os.O_RDWR,0600)
  return 1,out,err
}
func relay(root string)(int,*os.File,error){return pick(root)}
func named(root string)(n int, err error, f *os.File){n,f,err=pick(root);return}
func reordered(root string)(*os.File,int,error){n,f,e:=pick(root);return f,n,e}
`
const positions=header+`
func(g *Group) Load(){_,g.stream,_=relay(g.first);_,_,g.spare=named(g.second)}
func(g *Group) Scratch(b []byte){_,x,_:=pick(g.first);x.WriteAt(b,1)}
func(g *Group) Declared(b []byte){var _,x,_=relay(g.second);x.Write(b)}
func(g *Group) Assigned(b []byte){var x *disk.File;_,_,x=named(g.first);x.Write(b)}
func(g *Group) Changed(b []byte){_,x,_:=pick(g.first);x,_,_=reordered(g.second);x.WriteAt(b,0)}
func(g *Group) Primary(b []byte){g.stream.ReadAt(b,1);g.stream.WriteAt(b,1)}
func(g *Group) Other(b []byte){g.spare.Read(b);g.spare.Write(b)}
`
test('Go file tuple positions survive forwarding, declarations, assignment and named returns',()=>
  check(positions,tuples,async({facts},{expect})=>{
    for(const [fn,target] of [['Scratch',first],['Declared',second],['Assigned',first],['Changed',second]]){
      const write=locations(facts,fn).filter(u=>u.reason.code==='VALUE_WRITE')
      assert.deepEqual(write.map(u=>u.evidence.flow.targets),[[id(target)]],fn)
      assert.equal(write[0].evidence.candidateSetClosed,false)
    }
    for(const kind of ['read','write']){
      await expect('Primary',kind,[stream,first])
      await expect('Other',kind,['Group.spare',second])
    }
    assert(!facts.accesses.some(a=>a.binding.endsWith('::directory')))
  }))

test('Go competing or shifted tuple results cannot borrow the original file slot',()=>
  check(header+`
func(g *Group) Split(){g.stream,g.spare=two(g.first,g.second)}
func(g *Group) Use(b []byte){g.stream.Write(b);g.spare.Write(b)}
func(g *Group) Shadow(pick func(string)(int,*disk.File,error),b []byte){_,h,_:=pick(g.first);h.Write(b)}
func(g *Group) Wrong(b []byte){h,_:=pick(g.first);h.Write(b)}
func(g *Group) WrongResult(b []byte){_,h,_:=mismatch(g.first);h.Write(b)}
func(g *Group) Replaced(other *disk.File,b []byte){_,h,_:=pick(g.first);h=other;h.Write(b)}
func(g *Group) Metadata(){name,_,_:=label(g.first);disk.Remove(name)}
`,tuples+`
func two(a,b string)(*os.File,*os.File){_,x,_:=pick(a);_,y,_:=pick(b);return x,y}
func label(root string)(string,*os.File,error){_,f,e:=pick(root);return "name",f,e}
func mismatch(root string)(int,*os.File,error){return os.Create(root)}
`,({facts})=>{
    for(const fn of ['Use','Shadow','Wrong','WrongResult','Replaced','Metadata'])assert.deepEqual(locations(facts,fn),[],fn)
    assert(!facts.calls.some(c=>c.from===id('Shadow')&&c.to===lib+'#pick'))
  }))

test('Go edits to a non-leading file result invalidate the supplying store even after restoration',()=>
  check(positions,tuples,async(initial,{run,scan,effects})=>{
    const issue=locations(initial.facts,'Primary').find(u=>u.reason.code==='VALUE_WRITE')
    await run('uncertainty resolve',{id:issue.id,binding:id(first),kind:'write',rationale:'Check the second return position.'})
    const approved=()=>effects('Primary','write','confirmed')
    assert.equal((await approved()).total,1)
    const altered=await scan({[lib]:tuples.replace('os.O_RDWR','os.O_RDONLY')})
    assert.deepEqual(altered.stale,[issue.id])
    assert.equal((await approved()).total,0)
    assert.deepEqual(locations(altered.facts,'Primary').map(u=>u.reason.code),['VALUE_READ'])
    assert.equal(altered.factsSha,(await scan({},true)).factsSha)
    assert.equal((await scan({[lib]:tuples})).factsSha,initial.factsSha)
    assert.equal((await approved()).total,0)
    assert.equal((await run('projection')).projection.uncertainties.find(u=>u.id===issue.id).status,'stale')
  }))
