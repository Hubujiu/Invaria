import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {normalize,sourceIndex} from '../core/facts.mjs'
import {parse} from '../plugins/builtin/languages/ecmascript/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const file='src/box.ts', patch='src/patch.ts'
const bind='Object.defineProperty(this,key,{value:this[key].bind(this),writable:true})'
const loop='for(const key of keys) '+bind
const source=(setup=loop,extra='')=>`const red=new Map(), blue=new Map()
function commit(){red.clear()}
function audit(){blue.clear()}
const keys=['change','run']
export class Box {
  data = new Map()
  constructor(){${setup}}
  change(cb){cb()}
  run(){this.change(commit)}
  skip(){this.change(audit)}
  inspect(){this.data.clear()}
  ${extra}
}
`
const id=name=>file+'#'+name
const method=id('change@1'), first=id('run@1'), second=id('skip@1')
function ir(code) {
  const result=parse({files:{[file]:code},paths:[file],virtualStubs:{},options:{}}).byFile[file]
  assert.deepEqual(result.parseErrors,[],code)
  return result
}
const dispatch=rows=>rows.filter(r=>r.kind==='invoke' && r.value.symbol===method)
const inputs=rows=>rows.filter(r=>r.kind==='argument' && r.to===method)

test('binding only the lexical receiver retains open method candidates without trusting computed field writes',()=>{
  for (const code of [
    source(),source(loop.replace('of keys','of providedNames')),
    source(loop.replace('of keys','in mapping')),
    source('const self=this;'+loop.replaceAll('this','self')),
    source('const self=this;'+loop.replace('Property(this','Property(self')),
    source(loop.replace('writable:true','writable:false,enumerable:false,configurable:true')),
    source(loop+'; this.other=audit'),
    source(loop,'touch(){this.inspect.bind=audit}'),
    source().replace('this.change(commit)','(()=>this.change(commit))()'),
    source().replace('change(cb){','change(cb:()=>void):void;change(cb:()=>number):void;change(cb:()=>unknown){'),
    source()+'class Other { constructor(){this.change=audit} change(){} }'
  ]) {
    const unit=ir(code), rows=unit.syntax.flow
    assert.equal(dispatch(rows).length,2,code)
    assert(dispatch(rows).every(r=>r.value.declared))
    assert.deepEqual(inputs(rows).map(r=>[r.value.symbol,r.index]),[[id('commit'),0],[id('audit'),0]])
    assert(!unit.calls.some(c=>c.to===method))
    const slot=unit.symbols.find(s=>s.id===id('Box.data'))
    assert.equal(slot.slot.kind,'collection')
    assert(!slot.protocol)
    assert(!unit.accesses.some(a=>a.binding===slot.id))
  }
  for (const setup of [bind.replaceAll('key','"change"'),bind.replace('key','"change"').replace('[key]','.change')]) {
    const unit=ir(source(setup))
    assert.equal(dispatch(unit.syntax.flow).length,2)
    assert.equal(unit.symbols.find(s=>s.id===id('Box.data')).protocol,'Map')
  }
})

test('a different receiver, key, implementation or argument list cannot supply an input to the declaration',()=>{
  const invalid=[
    ...[
      ['this[key]','other[key]'],['this[key]','this.other'],['this[key]','this[different]'],
      ['.bind(this)','.bind(other)'],['.bind(this)','.bind(this,audit)'],['.bind(this)','.bind(this,...args)'],
      ['.bind(this)','.call(this)'],['.bind(this)','?.bind(this)'],['const key','let key'],
      ['writable:true','...options'],['writable:true','value:audit'],['writable:true','get:audit'],
      ['writable:true','__proto__:options'],['Object.defineProperty','Reflect.defineProperty']
    ].map(([before,after])=>source(loop.replace(before,after))),
    source('let self=this;self=other;'+loop.replace('.bind(this)','.bind(self)')),
    source(loop+';this.change=audit'),source(loop+';this[unknown]=audit'),
    source(loop+';const me=this;me.change=audit'),
    source(loop+';Object.defineProperty(this,"change",{value:audit})'),
    source(loop+';return other'),source(loop,'set change(value){}'),source(loop,'change=audit'),
    source(loop,'edit(){this.change.bind=audit}'),source(loop,'edit(){const f=this.change;f.bind=audit}'),
    source()+'Box.prototype.change=audit',source()+'Box.prototype.change.bind=audit',
    source()+'Function.prototype.bind=audit',source()+'Object.defineProperty=audit',
    source()+'const proto=Function.prototype;proto.bind=audit',
    source('',`rebind(){${loop}}`)
  ]
  for (const code of invalid) {
    const unit=ir(code), rows=unit.syntax.flow ?? []
    assert.deepEqual(dispatch(rows),[],code)
    assert.deepEqual(inputs(rows),[],code)
    assert(!unit.calls.some(c=>c.to===method))
  }
})

test('only a guarded method value can carry the protocol and operator of its own declaration',()=>{
  const code=source()
  const declarations=ir(code)
  const row=declarations.syntax.flow.find(r=>r.kind==='store' && r.value.symbol===method)
  const symbols=declarations.symbols
  const index=sourceIndex({[file]:code})
  const check=(...flow)=>normalize({id:'lang-demo',manifest:{kind:'language'}},
    {symbols,anchors:[],syntax:{scopes:{},flow}},index,new Map(symbols.map(s=>[s.id,s])),'test')
  assert(row.guards.some(g=>g.operator==='bind'))
  assert(row.guards.some(g=>g.protocol==='Function'))
  check(row)
  for(const invalid of [
    {...row,value:{symbol:method}},{...row,value:{symbol:id('commit'),declared:true}},
    {...row,guards:row.guards.filter(g=>g.protocol||g.operator)},
    {...row,guards:row.guards.map(g=>g.operator?{...g,members:['run']}:g)},
    {...row,guards:row.guards.map(g=>g.protocol?{...g,owner:first}:g)}
  ]) assert.throws(()=>check(invalid),{code:'PLUGIN_CONTRACT'})
  const shadow=declarations.syntax.flow.find(r=>r.preservedBy==='bind')
  assert(shadow?.shadow)
  check(row,shadow)
  for (const missing of [
    [shadow],[row,{...shadow,preservedBy:'apply'}],[row,{...shadow,key:'absent'}],
    [row,{...shadow,column:shadow.column+1}],[row,{...shadow,shadow:undefined}],
    [row,{...shadow,value:{...shadow.value,imported:true}}],
    [{...row,guards:row.guards.filter(g=>!g.protocol)},shadow]
  ]) assert.throws(()=>check(...missing),{code:'PLUGIN_CONTRACT'})
})

const scenario=(files,check)=>()=>fixture(files,async(root,put)=>{
  const ask=(name,args={})=>pool.run(()=>bus.dispatch(name,args,{root,actor:'human'}))
  const sync=async(changes={})=>{
    put(changes)
    const edit=await ask('sync')
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const model=(await ask('model')).model
    assert.equal((await ask('sync',{full:true})).factsSha,edit.factsSha)
    assert.deepEqual((await ask('model')).model,model)
    return {...edit,facts,model}
  }
  const writes=async(start,view='possible')=>(await ask('effects',{start,kind:'write',view})).items.map(i=>i.binding)
  await check({ask,sync,writes,...await sync()})
})
const rationale='Checked both receivers and the callback arguments.'
const at=(facts,expr)=>facts.uncertainties.find(u=>u.reason.expression===expr)

for(const extension of ['js','ts']){
  const module='src/box.'+extension
  test(extension+' keeps the bound method open and carries each callback only on its own path',
    scenario({[module]:source()},async({ask,facts,writes})=>{
      const named=name=>module+'#'+name
      const target=named('change@1')
      assert(!facts.calls.some(c=>c.to===target))
      const use=at(facts,'cb()'), flow=use.evidence.flow
      assert.deepEqual(flow.targets,[named('audit'),named('commit')])
      assert.deepEqual(flow.parameter,{owner:target,index:0})
      assert.equal(flow.steps.filter(s=>s.kind==='argument'&&s.conditional).length,2)
      const entries=[['run','commit','red'],['skip','audit','blue']]
      for(const [method,callback,field] of entries) {
        const call=at(facts,'this.change('+callback+')')
        assert.equal(call.evidence.candidateSetClosed,false)
        assert(call.evidence.flow.declared && call.evidence.flow.open)
        assert.deepEqual(call.evidence.flow.targets,[target])
        assert.deepEqual(await writes(named(method+'@1')),[named(field)])
        assert.deepEqual(await writes(named(method+'@1'),'confirmed'),[])
        await ask('uncertainty resolve',{id:call.id,to:target,rationale})
      }
      const calls=flow.targets.map(to=>({from:target,to}))
      await ask('uncertainty resolve',{id:use.id,supplementalFacts:{calls},rationale})
      for(const [name,,field] of entries) assert.deepEqual(await writes(named(name+'@1'),'confirmed'),[named(field)])
      assert.deepEqual((await ask('facts')).facts,facts)
    }))
}

test('an independent replacement withdraws the original dispatch and callback reviews',scenario({[file]:source()},
  async({ask,sync,facts,factsSha,writes})=>{
    const call=at(facts,'this.change(commit)'), cb=at(facts,'cb()')
    const calls=cb.evidence.flow.targets.map(to=>({from:method,to}))
    const mod="import {Box} from './box';"
    const replace='Box.prototype.change'
    const approve=async()=>{
      await ask('uncertainty resolve',{id:call.id,to:method,rationale})
      await ask('uncertainty resolve',{id:cb.id,supplementalFacts:{calls},rationale})
      assert.deepEqual(await writes(first,'confirmed'),[id('red')])
    }
    await approve()
    for (const change of [replace+'.call=other',replace+'.apply=other','Box.prototype.inspect.bind=other',
      'Function.prototype.call=other','Function.prototype.apply=other']) {
      assert.deepEqual((await sync({[patch]:mod+change})).stale,[])
      assert.deepEqual(await writes(first,'confirmed'),[id('red')])
    }
    for (const [edit,count] of [
      [mod+replace+'=other',1],[mod+replace+'.bind=other',1],
      [mod+'const operation='+replace+';operation.bind=other',1],
      [mod+'Object.defineProperty('+replace+',"bind",{value:other})',1],
      ['Function.prototype.bind=other',1],['Object.defineProperty=other',1],
      [mod+replace+'.bind=other;'+replace+'=another',2]
    ]) {
      const changed=await sync({[patch]:edit})
      assert.deepEqual(changed.stale.sort(),[call.id,cb.id].sort())
      const flow=at(changed.facts,'this.change(commit)').evidence.flow
      assert.deepEqual(flow.targets,[])
      assert.equal(flow.steps.filter(s=>s.kind==='replace'&&s.file===patch).length,count)
      assert.deepEqual(at(changed.facts,'cb()').evidence.flow.targets,[])
      assert.deepEqual(await writes(first),[])
      assert.deepEqual(await writes(first,'confirmed'),[])
      const restored=await sync({[patch]:null})
      assert.equal(restored.factsSha,factsSha)
      for(const {id} of [call,cb]) assert.equal(restored.model.uncertainties.find(u=>u.id===id).status,'stale')
      await approve()
    }
    const changed=await sync({[file]:source(loop.replace('.bind(this)','.bind(this,audit)'))})
    assert.deepEqual(changed.stale.sort(),[call.id,cb.id].sort())
    assert(!at(changed.facts,'this.change(commit)').evidence.flow?.targets.includes(method))
    assert.deepEqual(await writes(first,'confirmed'),[])
  }))

test('a captured but uncalled method is not executed by its binding',scenario({
  [file]:source().replace('this.change(commit)','return ()=>this.change(commit)')
},async({facts,writes})=>{
  assert(!facts.calls.some(c=>c.to===method))
  assert.deepEqual(await writes(first),[])
  assert.deepEqual(await writes(first,'confirmed'),[])
  assert.deepEqual(await writes(second),[id('blue')])
}))

for (const local of [true,false]) {
  const child=local?file:'src/derived.ts'
  const body='export class Derived extends Box { change(){} invoke(){this.change()} }'
  const initial=source(bind.replaceAll('key','"inspect"'))
  const files=base=>local?{[file]:base+body}:{[file]:base,[child]:"import {Box} from './box';"+body}
  test((local?'local':'imported')+' constructor bindings cannot vouch for an overriding declaration',
    scenario(files(initial),async({ask,facts,factsSha,sync})=>{
      const target=child+'#change@'+(local?2:1), call=at(facts,'this.change()')
      assert.deepEqual(call.evidence.flow.targets,[target])
      await ask('uncertainty resolve',{id:call.id,to:target,rationale})
      const changed=await sync(files(source()))
      assert.deepEqual(changed.stale,[call.id])
      assert.deepEqual(at(changed.facts,'this.change(commit)').evidence.flow.targets,[method])
      const flow=at(changed.facts,'this.change()').evidence.flow
      assert(!flow?.targets.includes(target))
      if (!local) assert.equal(flow.steps.filter(s=>s.kind==='replace').length,1)
      assert(!changed.facts.calls.some(c=>c.to===target))
      const overwritten=await sync({[patch]:'Function.prototype.bind=other'})
      assert.deepEqual(at(overwritten.facts,'this.change(commit)').evidence.flow.targets,[])
      assert(!at(overwritten.facts,'this.change()').evidence.flow?.targets.includes(target))
      const restored=await sync({...files(initial),[patch]:null})
      assert.equal(restored.factsSha,factsSha)
      assert.equal(restored.model.uncertainties.find(u=>u.id===call.id).status,'stale')
    }))
}

test('guarded names belong to the declaration even when source spelling includes quotes',()=>{
  for (const syntax of ['change','"change"','["change"]',"['change']"]) {
    const code=source().replace('change(cb)',syntax+'(cb)')
    const unit=ir(code), index=sourceIndex({[file]:code})
    const check=raw=>normalize({id:'lang-demo',manifest:{kind:'language'}},structuredClone(raw),index,
      new Map(raw.symbols.map(s=>[s.id,s])),'test')
    check(unit)
    const target=id(syntax+'@1')
    const info=unit.syntax.guardInputs[target]
    assert.deepEqual(info.inputs,[id('keys')])
    const invalid=guardInputs=>assert.throws(()=>check({...unit,syntax:{...unit.syntax,guardInputs}}),
      {code:'PLUGIN_CONTRACT'})
    invalid({[id('commit')]:info})
    invalid({[target]:{...info,from:first}})
    invalid({[target]:{...info,from:target}})
    invalid({[target]:{...info,inputs:[id('audit')]}})
    invalid({[target]:{...info,inputs:[id('keys'),id('keys')]}})
    invalid({[target]:{...info,inputs:[]}})
    invalid({[target]:{...info,inputs:Array.from({length:65},(_,i)=>id('key'+i))}})
    assert.throws(()=>check({...unit,syntax:{...unit.syntax,
      flow:unit.syntax.flow.filter(row=>row.kind!=='store'||row.value.symbol!==target)}}),
    {code:'PLUGIN_CONTRACT'})
  }
})

const names='src/names.ts', leaf='src/key.ts', use='src/use.ts'
const listSource=source('const local=choices;'+loop.replace('of keys','of local'))
  .replace("const keys=['change','run']","import {available} from './barrel'; const choices=available")
const terms="export const operation='change'; export const other='x'"
test('only the constructor key dependencies expire direct, imported and callback approvals across a re-export',
  scenario({
    [file]:listSource,[leaf]:terms,
    [names]:"import {operation} from './key'; export const names=[operation,'run']",
    'src/barrel.ts':"export {names as available} from './names'",
    [use]:`import {Box} from './box'
const out=new Map()
function deliver(){out.clear()}
export class Host {
  #held=new Box()
  apply(){this.#held.change(deliver)}
}`
  },async({ask,sync,facts,factsSha,writes})=>{
    const local=at(facts,'this.change(commit)'), imported=at(facts,'this.#held.change(deliver)')
    const cb=at(facts,'cb()'), ids=[local.id,imported.id,cb.id].sort()
    assert.deepEqual(cb.evidence.flow.targets,[id('audit'),id('commit'),use+'#deliver'])
    for (const u of [local,imported,cb]) {
      const calls=u.evidence.flow.targets.map(to=>({from:u.enclosing,to}))
      await ask('uncertainty resolve',{id:u.id,supplementalFacts:{calls},rationale})
    }
    for (const [entry,target] of [[first,id('red')],[use+'#apply@1',use+'#out']])
      assert.deepEqual(await writes(entry,'confirmed'),[target])
    const harmless=await sync({[leaf]:"export const other='z'\n// Irrelevant ordering\nexport const operation='change'"})
    assert.deepEqual(harmless.stale,[])
    assert.deepEqual(await writes(first,'confirmed'),[id('red')])
    const changed=await sync({[leaf]:terms.replace('change','skip')})
    assert.deepEqual(changed.stale.sort(),ids)
    assert.deepEqual(at(changed.facts,'this.change(commit)').evidence.flow.targets,[method])
    assert.deepEqual(await writes(first,'confirmed'),[])
    assert.deepEqual(await writes(use+'#apply@1','confirmed'),[])
    const restored=await sync({[leaf]:terms})
    assert.equal(restored.factsSha,factsSha)
    for(const id of ids) assert.equal(restored.model.uncertainties.find(u=>u.id===id).status,'stale')
  }))
