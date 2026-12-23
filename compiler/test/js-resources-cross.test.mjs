import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { parse } from '../plugins/builtin/languages/ecmascript/index.mjs'
import { fixture } from './helpers.mjs'

const file = 'src/files.ts'
const id = name=>file+'#'+name
const inspect = source=>parse({files:{[file]:source},paths:[file],options:{},virtualStubs:{}}).byFile[file]
const scenario = (source,check)=>fixture({[file]:source},async(root,put)=>{
  const run = (op,args={})=>bus.dispatch(op,args,{root})
  await run('sync')
  const {facts} = await run('facts')
  assert.deepEqual(facts.parseErrors,[])
  return check(facts,run,put)
})
function issue(facts,expression) {
  const items = facts.uncertainties.filter(u=>u.reason.expression===expression)
  assert.equal(items.length,1,expression)
  return items[0]
}

test('mutable aliases and argument forwarding can invalidate a method without proving a new receiver',()=>{
  for (const change of [
    'let alias=table; alias.set=noop',
    'var alias=table; alias.set=noop; alias=other',
    'let alias=other; alias=table; Object.defineProperty(alias,"set",descriptor)',
    'let alias=cond?table:other; const x=alias; x.set=noop',
    'function patch(this:void,obj){obj.set=noop} function pass(_,arg){patch(arg)} pass(1,table)',
    'const patch=(obj)=>{let copy=obj; Reflect.set(copy,"set",noop)}; patch(table)'
  ]) {
    const ir = inspect('const table=new Map(); '+change+'; table.set("k",1); table.get("k")')
    assert.deepEqual(ir.parseErrors,[],change)
    assert.deepEqual(ir.accesses.map(a=>a.method),['get'],change)
    assert.equal(issue(ir,'table.set("k",1)').reason.code,'DYNAMIC_DISPATCH')
  }
})

test('a mutable alias invalidates only the targeted fs method, captured slot, field or parameter',()=>
  scenario(`
    import io from 'node:fs'
    const path='data'
    function alter(api){let alias=api; alias.writeFileSync=noop}
    alter(io)
    io.writeFileSync(path,'body')
    io.readFileSync(path)
    function make(){
      const table=new Map()
      let alias=table
      alias.set=noop
      return ()=>table.set('k',1)
    }
    function replace(rows){let alias=rows; alias.push=noop; rows.push(1)}
    class Bag {
      rows=[]
      run(){var copy=this.rows; copy.pop=noop; this.rows.pop(); replace(this.rows)}
    }`,facts=>{
    assert.equal(issue(facts,"io.writeFileSync(path,'body')").reason.code,'UNMODELED_BOUNDARY')
    assert.deepEqual(issue(facts,'io.readFileSync(path)').evidence.flow.targets,[id('path::file')])
    for (const expr of ["table.set('k',1)",'rows.push(1)','this.rows.pop()']) {
      const u = issue(facts,expr)
      assert.equal(u.subject.effectBound,'may-call')
      assert.equal(u.evidence.flow?.effects,undefined)
    }
    assert.deepEqual(facts.accesses,[])
  }))

test('numeric descriptors do not turn into file locations through constants, fields, aliases or parameters',()=>
  scenario(`
    import fs from 'node:fs'
    const fd=1, alias=fd, opened=fs.openSync('out','w'), name='output'
    function write(arg){fs.writeFileSync(arg,'body')}
    function use(value:number){fs.readFileSync(value)}
    class Out {
      handle=2
      run(){write(this.handle); fs.writeFileSync(this.handle,'x')}
    }
    fs.writeFileSync(fd,'ok')
    write(alias); write(opened); write(name)`,facts=>{
    assert.deepEqual(facts.resources.map(r=>r.id),[id('name::file')])
    assert.deepEqual(issue(facts,"fs.writeFileSync(arg,'body')").evidence.flow.targets,[id('name::file')])
    for (const expr of ['fs.readFileSync(value)',"fs.writeFileSync(this.handle,'x')","fs.writeFileSync(fd,'ok')"])
      assert.equal(issue(facts,expr).reason.code,'UNMODELED_BOUNDARY')
  }))

test('only resolve discards a preceding root at the last absolute component',()=>
  scenario(String.raw`
    import fs from 'node:fs'
    import path from 'node:path'
    const root='/first', next='/next', final='/final', drive='D:\\data'
    function read(file){fs.readFileSync(file)}
    fs.readFileSync(path.resolve(root,'/literal'))
    fs.readFileSync(path.resolve(root,next))
    fs.readFileSync(path.join(root,next))
    fs.readFileSync(path.resolve(root,path.resolve(next)))
    fs.readFileSync(path.win32.resolve(root,drive))
    fs.readFileSync(path.posix.resolve(root,drive))
    read(path.resolve(root,next,final,'item'))`,facts=>{
    const targets = expr=>issue(facts,'fs.readFileSync('+expr+')').evidence.flow.targets
    assert.deepEqual(targets("path.resolve(root,'/literal')"),[])
    assert.deepEqual(targets('path.resolve(root,next)'),[id('next::file')])
    assert.deepEqual(targets('path.join(root,next)'),[id('root::directory')])
    assert.deepEqual(targets('path.resolve(root,path.resolve(next))'),[id('next::file')])
    assert.deepEqual(targets('path.win32.resolve(root,drive)'),[id('drive::file')])
    assert.deepEqual(targets('path.posix.resolve(root,drive)'),[id('root::directory')])
    assert.deepEqual(targets('file'),[id('final::directory')])
    assert.deepEqual(facts.accesses,[])
  }))

test('class field effects belong to construction while static fields and computed names are eager',()=>{
  const source=`
    import fs from 'node:fs'
    const file='out'
    const log=new Map()
    function record(){log.set(1,true)}
    function key(){return 'k'}
    class View {
      static name=key();
      [key()]=record();
      [key()](){}
      saved=fs.writeFileSync(file,'x')
    }
    function make(){return new View()}`
  return scenario(source,async(facts,run,put)=>{
    const body=id('View.<initializers>'), mod=id('<module>')
    assert.deepEqual(facts.calls.filter(c=>c.from===mod).map(c=>c.to),[id('key'),id('key'),id('key')])
    assert.deepEqual(facts.calls.filter(c=>c.to===id('record')).map(c=>c.from),[body])
    assert.equal(issue(facts,"fs.writeFileSync(file,'x')").enclosing,body)
    const construct=issue(facts,'new View()')
    assert.equal(construct.evidence.candidateSetClosed,false)
    assert.deepEqual(construct.evidence.flow.targets,[body])
    assert(!facts.calls.some(c=>c.to===body))
    assert.equal((await run('effects',{start:id('make')})).total,0)
    const possible=await run('effects',{start:id('make'),view:'possible'})
    assert.deepEqual(possible.items.map(i=>i.binding).sort(),[id('file::file'),id('log')])
    assert.equal(possible.counts.confirmed,0)
    put({[file]:source.replace("file,'x'","file,'y'")})
    const update=await run('sync')
    const next=(await run('facts')).facts
    assert.notEqual(issue(next,'new View()').evidence.flow.digest,construct.evidence.flow.digest)
    assert.equal(update.factsSha,(await run('sync',{full:true})).factsSha)
  })
})

test('generator setup evaluates defaults, iteration alone supplies an open body candidate',()=>
  scenario(`
    const log=new Map()
    function setup(){return 1}
    function* build(arg=setup()){log.set(arg,true); yield arg}
    function lazy(){return build()}
    function consume(){const it=build(); it.next(); for(const x of build()){}}
    function overridden(){const changed=build(); let alias=changed; alias.next=noop; changed.next()}
    async function* stream(){log.clear()}
    async function read(){for await(const item of stream()){}}
    function invalid(){for(const item of stream()){}}
    function collect(){return [...build()]}`,async(facts,run)=>{
    const body=id('build.<body>')
    assert.deepEqual(facts.calls.filter(c=>c.to===id('setup')).map(c=>c.from),[id('build')])
    assert.deepEqual(facts.accesses.map(a=>a.from),[body,id('stream.<body>')])
    assert(!facts.calls.some(c=>c.to.endsWith('.<body>')))
    assert.equal((await run('effects',{start:id('lazy'),view:'possible'})).total,0)
    for (const expr of ['it.next()','for(const x of build()){}','...build()']) {
      const u=issue(facts,expr)
      assert.equal(u.evidence.candidateSetClosed,false)
      assert.equal(u.evidence.flow.role,'invoke')
      assert.deepEqual(u.evidence.flow.targets,[body])
    }
    assert.equal(issue(facts,'changed.next()').evidence.flow,undefined)
    assert.deepEqual(issue(facts,'for await(const item of stream()){}').evidence.flow.targets,[id('stream.<body>')])
    assert(!facts.uncertainties.some(u=>u.enclosing===id('invalid') && u.evidence.flow?.targets.length))
    const possible=await run('effects',{start:id('consume'),view:'possible'})
    assert.deepEqual(possible.items.map(i=>i.binding),[id('log')])
    assert.equal(possible.counts.confirmed,0)
  }))

test('an iterator parameter, a captured iterator and a re-export point to one body, never its factory alone',async()=>{
  const provider='src/producer.ts', layer='src/reexport.ts', body=provider+'#produce.<body>'
  const source=`const table=new Map()
    export function* produce(){table.set(1,'a'); yield 1}
    export function other(){return [1,2]}`
  const files={
    [provider]:source,
    [layer]:"export {produce as make, other as plain} from './producer'",
    [file]:`import {make,plain} from './reexport'
      function resume(iter){return iter.next()}
      function consume(items){for(const item of items){}}
      function wrong(factory){return factory.next()}
      function ordinary(list){for(const x of list){}}
      function capture(){const it=make(); return ()=>it.next()}
      function caller(){
        resume(make()); resume(make()); resume(make)
        consume(make())
        ordinary(plain()); wrong(make)
        for(const x of plain()){}
        for(const y of make()){}
      }`
  }
  await fixture(files,async(root,put)=>{
    const run = (op,args={})=>bus.dispatch(op,args,{root})
    const facts = async()=>(await run('facts')).facts
    await run('sync')
    const first=await facts()
    assert.deepEqual(first.parseErrors,[])
    const expressions=['iter.next()','it.next()','for(const item of items){}','for(const y of make()){}']
    for (const expr of expressions) {
      const u=issue(first,expr)
      assert.equal(u.evidence.candidateSetClosed,false)
      assert.deepEqual(u.evidence.flow.targets,[body])
      assert.equal(u.evidence.flow.steps.filter(step=>step.channel==='iterator').length,1)
    }
    assert.equal(issue(first,'factory.next()').evidence.flow,undefined)
    assert(!first.uncertainties.some(u=>['for(const x of list){}','for(const x of plain()){}'].includes(u.reason.expression)))
    assert(!first.calls.some(c=>c.to===body))
    const before=issue(first,'iter.next()')
    const declaration={id:'consumer',from:id('resume'),expression:'iter.next()',kind:'call',
      target:body,evidence:[id('resume')],complete:true,rationale:'The fixture controls the iterator protocol.'}
    put({'invaria.bindings.json':{version:1,bindings:[declaration]}})
    await run('sync')
    const {generationId,reviewDigest}=await run('bindings preview')
    await run('bindings import',{generationId,reviewDigest})
    put({[provider]:source.replace("'a'","'b'")})
    const changed=await run('sync')
    assert.deepEqual(changed.stale,[before.id])
    assert.notEqual(issue(await facts(),'iter.next()').evidence.flow.digest,before.evidence.flow.digest)
    assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
    put({[provider]:source.replace('function* produce()', 'function produce()').replace('yield 1','return [1]'),
      'invaria.bindings.json':null})
    const replaced=await run('sync')
    const after=await facts()
    assert(!after.symbols.some(s=>s.id===body))
    assert(!after.uncertainties.some(u=>u.evidence.flow?.targets.includes(body)))
    assert.equal(issue(after,'iter.next()').evidence.flow,undefined)
    assert(!after.uncertainties.some(u=>u.reason.expression?.startsWith('for(')))
    assert.equal(replaced.factsSha,(await run('sync',{full:true})).factsSha)
  })
})

test('global constructor replacement and prototype patches invalidate only the affected contracts',()=>{
  for (const patch of [
    'globalThis.Map=Fake', "globalThis['Map']=Fake", "let world=globalThis; world['M'+'ap']=Fake",
    "const name='Map'; Object.defineProperty(globalThis,name,{value:Fake})"
  ]) {
    const ir=inspect('class Fake {set(){}}; '+patch+'; const table=new Map(); table.set(1,2)')
    assert.deepEqual(ir.parseErrors,[],patch)
    assert.deepEqual(ir.accesses,[],patch)
    assert(!ir.symbols.some(s=>s.protocol==='Map'),patch)
  }
  for (const patch of [
    'globalThis.Map.prototype.set=noop',
    "const w=globalThis; w['Map']['prototype']['set']=noop",
    "const ctor='Map'; Reflect.set(globalThis[ctor].prototype,'set',noop)"
  ]) {
    const ir=inspect('const table=new Map(); '+patch+'; table.set(1,2); table.get(1)')
    assert.deepEqual(ir.parseErrors,[],patch)
    assert.deepEqual(ir.accesses.map(a=>a.method),['get'],patch)
    assert.equal(issue(ir,'table.set(1,2)').reason.code,'DYNAMIC_DISPATCH')
  }
  const shadow=inspect(`
    function patch(globalThis){globalThis.Map=Fake; globalThis.Map.prototype.set=noop}
    const table=new Map(); table.set(1,2)`)
  assert.deepEqual(shadow.accesses.map(a=>a.method),['set'])
})

test('a Node stream with an explicit descriptor ignores the path, including aliased options',()=>
  scenario(`
    import io from 'node:fs'
    const ignored='never', file='used', fd=io.openSync(file,'r')
    const options={fd}, alias=options
    io.createReadStream(ignored,{fd:0})
    io.createWriteStream(ignored,alias)
    io.createReadStream(file,{fd:null})
    io.createWriteStream(file,{fd:1,fd:undefined})`,facts=>{
    assert.deepEqual(facts.resources.map(r=>r.id),[id('file::file')])
    for (const expr of ['io.createReadStream(ignored,{fd:0})','io.createWriteStream(ignored,alias)'])
      assert.equal(issue(facts,expr).reason.code,'UNMODELED_BOUNDARY')
    for (const expr of ['io.createReadStream(file,{fd:null})','io.createWriteStream(file,{fd:1,fd:undefined})'])
      assert.deepEqual(issue(facts,expr).evidence.flow.targets,[id('file::file')])
  }))

test('selection of an iterator from a registry is distinct from selection of the generator function',()=>
  scenario(`
    function* produce(){yield 1}
    const table=new Map([['iterator',produce()],['factory',produce]])
    function consume(){
      table.get('iterator').next()
      table.get('factory').next()
    }`,facts=>{
    const u=issue(facts,"table.get('iterator').next()")
    assert.deepEqual(u.evidence.flow.targets,[id('produce.<body>')])
    assert.deepEqual(u.evidence.flow.steps.map(s=>s.channel),['entry','iterator'])
    assert.equal(issue(facts,"table.get('factory').next()").evidence.flow,undefined)
    assert(!facts.calls.some(c=>c.to===id('produce.<body>')))
  }))

test('instance initializers can use their own receiver without executing at class definition',()=>
  scenario(`
    class Batch {
      #count=0
      first=this.#count++
      items=[]
      size=this.items.push(this.first)
    }
    function make(){return new Batch()}`,async(facts,run)=>{
    const scope=id('Batch.<initializers>')
    assert.deepEqual(facts.accesses.map(a=>[a.from,a.binding,a.kind]),[[scope,id('Batch.private:count'),'write']])
    const append=issue(facts,'this.items.push(this.first)')
    assert.equal(append.enclosing,scope)
    assert.deepEqual(append.evidence.flow.effects,[{target:id('Batch.items'),kind:'write',method:'push'}])
    assert.equal((await run('effects',{start:id('make')})).total,0)
  }))

test('path projections exclude stable non-path values across imports and arguments while retaining their evidence',async()=>{
  const src='src/config.ts', ref=name=>src+'#'+name
  const provider=`
    import {openSync} from 'node:fs'
    export const fd=1, alt=fd, opened=openSync('log','w'), enabled=true, empty=null
    export const rows=[], table=new Map(), ids=new Set(), cache=new WeakMap()
    export const text='name', bytes=Buffer.from('file'), url=new URL('file:///path')
    export const custom=new CustomPath(), unknown=external(), mixed=choose?1:'path'
    export let mutable=1`
  const files={
    [src]:provider,
    'src/barrel.ts':"export * from './config'",
    [file]:`import * as settings from './barrel'
      import io from 'fs'
      function save(arg){io.writeFileSync(arg,'body')}
      function forward(value){save(value)}
      function run(){
        io.readFileSync(settings.fd)
        forward(settings.fd); forward(settings.alt); forward(settings.opened)
        forward(settings.enabled); forward(settings.empty); forward(settings.rows)
        forward(settings.cache); forward(settings.table); forward(settings.ids)
        forward(settings.text); forward(settings.bytes); forward(settings.url)
        forward(settings.custom); forward(settings.unknown); forward(settings.mixed); forward(settings.mutable)
      }`
  }
  await fixture(files,async(root,put)=>{
    const run = (op,args={})=>bus.dispatch(op,args,{root})
    const facts = async()=>(await run('facts')).facts
    await run('sync')
    const first=await facts()
    assert.deepEqual(first.parseErrors,[])
    const read='io.readFileSync(settings.fd)', write="io.writeFileSync(arg,'body')"
    const filtered=['fd','alt','opened','enabled','empty','rows','table','ids','cache']
    const actual=['text','bytes','url','custom','unknown','mixed','mutable'].map(n=>ref(n)+'::file').sort()
    assert.deepEqual(issue(first,read).evidence.flow.targets,[])
    assert.equal(issue(first,read).evidence.candidateSetClosed,false)
    assert.deepEqual(issue(first,write).evidence.flow.targets,actual)
    for (const name of filtered) assert(issue(first,write).evidence.flow.origins.includes(ref(name)),name)
    assert.deepEqual(first.resources.map(r=>r.id).sort(),actual)
    for (const [change,expected] of [["'log.txt'",[ref('fd')+'::file']],['2',[]]]) {
      put({[src]:provider.replace('fd=1','fd='+change)})
      const update=await run('sync'), next=await facts()
      assert.deepEqual(issue(next,read).evidence.flow.targets,expected)
      assert.notEqual(issue(next,write).evidence.flow.digest,issue(first,write).evidence.flow.digest)
      assert.equal(update.factsSha,(await run('sync',{full:true})).factsSha)
    }
  })
})

test('a mutable field, a shadowed constructor and a declared type cannot rule out a real path',()=>
  scenario(`
    import fs from 'node:fs'
    const annotated:number=unknown()
    const rebound=1; rebound='new'
    function capture(){const rows=[];return ()=>fs.readFileSync(rows)}
    function shadow(Map){const table=new Map();return ()=>fs.readFileSync(table)}
    class Group {
      #fixed=[]
      #changed=[]
      path=[]
      read(other,name){
        this.path=name
        other.#changed=name
        fs.readFileSync(this.path)
        fs.readFileSync(this.#changed)
        fs.readFileSync(this.#fixed)
      }
    }`,facts=>{
    const kinds = new Map(facts.symbols.map(s=>[s.name,s.valueKind]))
    assert.equal(kinds.get('Group.private:fixed'),'collection')
    assert.equal(kinds.get('capture.rows'),'collection')
    for (const name of ['annotated','rebound','Group.private:changed','Group.path','shadow.table'])
      assert.equal(kinds.get(name),undefined,name)
    assert.deepEqual(issue(facts,'fs.readFileSync(this.#fixed)').evidence.flow.targets,[])
    assert.deepEqual(issue(facts,'fs.readFileSync(rows)').evidence.flow.targets,[])
    assert.deepEqual(issue(facts,'fs.readFileSync(this.path)').evidence.flow.targets,[id('Group.path::file')])
    assert.deepEqual(issue(facts,'fs.readFileSync(this.#changed)').evidence.flow.targets,[id('Group.private:changed::file')])
  }))

test('only immediate lexical function expressions call their bodies and preserve argument and return flow',()=>
  scenario(`
    const events=new Map()
    function store(){events.set('hit',1)}
    function arrow(){return (()=>store())()}
    function expression(){return (function(){return store()})()}
    function pass(){return ((input)=>input)(store)()}
    function choose(flag){return (flag?()=>store():()=>0)()}
    function hold(){return ()=>store()}
    function deferred(){return (function*(){store()})()}`,async(facts,run)=>{
    for (const name of ['arrow','expression']) {
      const start=id(name)
      const calls=facts.calls.filter(c=>c.from===start)
      assert.equal(calls.length,1)
      assert.match(calls[0].to,/#[<]callback[>]@\d+$/)
      assert(!facts.uncertainties.some(u=>u.enclosing===start))
      const result=await run('effects',{start})
      assert.equal(result.staticTruth,'true')
      assert.deepEqual(result.items.map(item=>item.binding),[id('events')])
    }
    const outer=issue(facts,'((input)=>input)(store)()')
    assert.deepEqual(outer.evidence.flow.targets,[id('store')])
    assert.deepEqual(outer.evidence.flow.steps.map(s=>s.kind),['result','argument'])
    assert(!facts.calls.some(c=>c.from===id('pass') && c.to===id('store')))
    for (const name of ['choose','hold','deferred'])
      assert.equal((await run('effects',{start:id(name)})).total,0)
  }))

test('constructors receive callbacks as open inputs, with no implied call even for native constructors',()=>
  scenario(`
    const events=new Map()
    function store(){events.clear()}
    function known(){return new Promise(store)}
    function inline(){return new Factory(42,(value)=>store())}
    function wrapped(){return new Opaque((function(){store()}) as () => void)}
    function forwarded(fn){return new External(fn)}
    class Job { worker(){store()} start(){return new External(this.worker)} }`,async(facts,run)=>{
    for (const name of ['known','inline','wrapped','forwarded','start@1']) {
      const start=id(name)
      const escapes=facts.uncertainties.filter(u=>u.enclosing===start && u.subject.effectBound==='may-escape')
      assert.equal(escapes.length,1,name)
      assert(!facts.calls.some(c=>c.from===start),name)
      const result=await run('effects',{start,kind:'write',view:'possible'})
      assert.equal(result.truth,'unknown',name)
      assert.equal(result.complete,false,name)
      assert.equal(result.total,0,name)
    }
    const inputs=facts.functionInputs.filter(input=>input.from!==id('forwarded'))
    assert.equal(inputs.length,4)
    assert.deepEqual(inputs.map(input=>input.index),[0,1,0,0])
    assert(inputs.every(input=>!input.callee))
    assert.equal(inputs[0].target,id('store'))
    assert.equal(inputs.at(-1).declared,true)
  }))

test('a reviewed callback expires when an inline call or a constructor input delegates to a changed helper',async()=>{
  const consumer='src/use.ts', helper='src/leaf.ts', from=id('dispatch'), target=consumer+'#deliver'
  const rule={id:'dispatch',from,expression:'cb()',kind:'call',target,complete:true,
    rationale:'This fixture selects the exported delivery function.',evidence:[from]}
  for (const body of [
    'new Promise(resolve=>resolve(helper()))',
    'new Receiver(function(){return helper()})',
    '(()=>helper())()',
    '(function(){return helper()})()'
  ]) await fixture({
    [file]:'export function dispatch(cb){cb()}',
    [consumer]:"import {helper} from './leaf'; export function deliver(){return "+body+"}",
    [helper]:'const table=new Map(); export function helper(){return 1}',
    'invaria.bindings.json':{version:1,bindings:[rule]}
  },async(root,put)=>{
    const run=(op,args={})=>bus.dispatch(op,args,{root})
    await run('sync')
    const {generationId,reviewDigest}=await run('bindings preview')
    const {change:{imported}}=await run('bindings import',{generationId,reviewDigest})
    assert.equal(imported.length,1,body)
    put({[helper]:'const table=new Map(); export function helper(){table.clear(); return 1}'})
    const changed=await run('sync')
    assert.deepEqual(changed.stale,imported,body)
    const {uncertainty}=await run('uncertainty inspect',{id:imported[0]})
    assert.equal(uncertainty.status,'stale')
    const direct=await run('effects',{start:target,kind:'write'})
    assert.equal(direct.staticTruth,body.startsWith('new')?'unknown':'true',body)
    assert.equal((await run('effects',{start:from,kind:'write'})).truth,'unknown')
    assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
  })
})
