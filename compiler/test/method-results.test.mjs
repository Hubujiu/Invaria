import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {normalize,sourceIndex} from '../core/facts.mjs'
import {parse} from '../plugins/builtin/languages/ecmascript/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const rationale='Checked the producing method, consumer and selected destination.'
const binder='for(const key of keys) Object.defineProperty(this,key,{value:this[key].bind(this),writable:true})'
const mod="import {Box} from './box';"
const invalid={code:'INVALID_RESOLUTION'}
function scenario(ext,code,body) {
  const file='src/box.'+ext, patch='src/patch.'+ext, id=name=>file+'#'+name
  return ()=>fixture({[file]:code},async(root,put)=>{
    const ask=(name,args={},actor='human')=>pool.run(()=>bus.dispatch(name,args,{root,actor}))
    const sync=async(changes={})=>{
      put(changes)
      const edit=await ask('sync')
      const {facts}=await ask('facts')
      const {model}=await ask('model')
      assert.deepEqual(facts.parseErrors,[])
      assert.equal((await ask('sync',{full:true})).factsSha,edit.factsSha)
      assert.deepEqual((await ask('model')).model,model)
      const find=(name,expr)=>facts.uncertainties.find(u=>u.enclosing===id(name) &&
        (expr ? u.reason.expression===expr : u.subject.effectBound==='may-write'))
      return {facts,model,find,...edit}
    }
    const approve=(u,targets,actor)=>ask('uncertainty resolve',{id:u.id,rationale,
      supplementalFacts:{accesses:targets.map(binding=>({kind:'write',binding,from:u.enclosing}))}},actor)
    const writes=async start=>(await ask('effects',{start:id(start),kind:'write',view:'confirmed'})).items.map(i=>i.binding)
    await body({file,patch,id,sync,ask,approve,writes,...await sync()})
  })
}

const paths=(setup,root='right')=>`import {join} from 'node:path'
import {copyFileSync as copy} from 'node:fs'
const src='input', aux='previous', right='current', keys=['derive']
function other(){return join(right,'different')}
export class Box {
  constructor(){${setup}}
  derive(root){return join(${root},'leaf')}
  direct(){copy(src,this.derive(right))}
  saved(){const dest=this.derive(right);copy(src,dest)}
  local(){let to=this.derive(aux);to=this.derive(right);copy(src,to)}
  independent(){let to=other();copy(src,to)}
}
`
for (const ext of ['js','ts']) {
  const bound=ext==='ts', setup=bound?binder:''
  test(ext+' a patched path producer revokes direct, saved and reassigned destinations independently of other calls',
    scenario(ext,paths(setup),async({id,patch,sync,factsSha,find,writes,approve})=>{
      const target=id('right::directory')
      const entries=['direct@1','saved@1','local@1'], sites=entries.map(name=>find(name))
      const independent=find('independent@1')
      const ids=sites.map(u=>u.id).sort()
      for (const u of [...sites,independent]) {
        assert.deepEqual(u.evidence.flow.targets,[target])
        assert.deepEqual(u.evidence.flow.paths,[{target,relation:'child'}])
        await assert.rejects(approve(u,[target],'ai'),{code:'HUMAN_REQUIRED'})
      }
      await approve(independent,[target])
      for (const edit of [mod+'Box.prototype.derive=other',...(bound?
        [mod+'Box.prototype.derive.bind=other','Function.prototype.bind=other','Object.defineProperty=other']:[])]) {
        for (const site of sites) await approve(site,[target])
        for (const entry of entries) assert.deepEqual(await writes(entry),[target])
        const harmless=await sync({[patch]:mod+(bound?'Box.prototype.derive.call':'Box.prototype.derive.bind')+'=other'})
        assert.deepEqual(harmless.stale,[])
        const changed=await sync({[patch]:edit})
        assert.deepEqual(changed.stale.sort(),ids)
        for (const entry of entries) {
          const u=changed.find(entry)
          assert.deepEqual(u.evidence.flow.targets,[])
          assert.equal(u.evidence.flow.steps.filter(s=>s.kind==='replace'&&s.file===patch).length,1)
          assert.deepEqual(await writes(entry),[])
        }
        assert.deepEqual(await writes('independent@1'),[target])
        const restored=await sync({[patch]:null})
        assert.equal(restored.factsSha,factsSha)
        for (const id of ids) assert.equal(restored.model.uncertainties.find(u=>u.id===id).status,'stale')
      }
    }))
  test(ext+' guarded calls cannot use a sibling invocation as evidence of a returned argument',
    scenario(ext,paths(setup,'root'),async({id,patch,sync,find,approve})=>{
      const targets=['aux','right'].map(name=>id(name+'::directory'))
      const site=find('local@1'), flow=site.evidence.flow
      assert.deepEqual(flow.targets,targets)
      assert(flow.unboundInputs)
      assert.deepEqual(flow.inputGaps.map(g=>[g.kind,g.owner]),[['result',id('derive@1')]])
      assert(!flow.steps.some(s=>s.viaResult))
      await assert.rejects(approve(site,targets),invalid)
      const changed=await sync({[patch]:mod+'Box.prototype.derive=other'})
      const next=changed.find('local@1').evidence.flow
      assert.deepEqual(next.targets,[])
      assert.deepEqual(next.inputGaps.map(g=>g.kind),['result'])
      assert(next.steps.some(s=>s.kind==='replace'&&s.file===patch))
    }))
}

const methods=`const keys=['make','list','items']
const bucket=new Map(), actions=[]
function write(){bucket.clear()}
export class Box {
  constructor(){${binder}}
  make(){return write}
  list(){return bucket}
  *items(){write();yield 1}
  direct(){this.make()()}
  captured(){const f=this.make();f()}
  member(){this.list().clear()}
  save(){actions.push(this.make());actions[0]()}
  forward(){return this.make()}
  upper(){this.forward()()}
  call(){this.accept(this.make())}
  accept(cb){cb()}
  fallback(cb=this.make()){cb()}
  iter(){for(const x of this.items()){}}
}
`

test('a returned callback, collection and iterator depend on their own producer independently of the receiving method',
  scenario('ts',methods,async({id,patch,ask,find,sync,writes})=>{
    const callbacks=[['direct','this.make()()'],['captured','f()'],['save','actions[0]()'],
      ['upper','this.forward()()'],['accept','cb()'],['fallback','cb()']]
    const targets=(lookup,[name,expr])=>lookup(name+'@1',expr).evidence.flow.targets
    const member=['member','this.list().clear()'], iter=['iter','for(const x of this.items()){}']
    for (const use of callbacks) assert.deepEqual(targets(find,use),[id('write')])
    assert.deepEqual(targets(find,member),[id('bucket')])
    assert.deepEqual(targets(find,iter),[id('items@1.<body>')])
    const direct=find('direct@1',callbacks[0][1])
    await ask('uncertainty resolve',{id:direct.id,to:id('write'),rationale})
    assert.deepEqual(await writes('direct@1'),[id('bucket')])
    for (const method of ['accept','list','items','make']) {
      const changed=await sync({[patch]:mod+'Box.prototype.'+method+'=other'})
      for (const use of callbacks)
        assert.deepEqual(targets(changed.find,use),method==='make'||method==='accept'&&use[0]==='accept'?[]:[id('write')])
      assert.deepEqual(targets(changed.find,member),method==='list'?[]:[id('bucket')])
      assert.deepEqual(targets(changed.find,iter),method==='items'?[]:[id('items@1.<body>')])
      assert.deepEqual(changed.stale,method==='make'?[direct.id]:[])
    }
    assert.deepEqual(await writes('direct@1'),[])
    const changed=await sync({[patch]:'Function.prototype.bind=other'})
    for (const use of [...callbacks,member,iter]) assert.deepEqual(targets(changed.find,use),[])
  }))

test('producer guards must match the original declaration and cannot borrow the receiving method guard',()=>{
  const file='src/box.ts', sources={[file]:methods}
  const unit=parse({files:sources,paths:[file],virtualStubs:{},options:{}}).byFile[file]
  const index=sourceIndex(sources)
  const symbols=new Map(unit.symbols.map(s=>[s.id,s]))
  const check=raw=>normalize({id:'lang-demo',manifest:{kind:'language'}},structuredClone(raw),index,symbols,'test')
  check(unit)
  const row=unit.syntax.flow.find(r=>r.kind==='argument' && r.to===file+'#accept@1')
  assert.deepEqual(row.sourceGuards[0].members,['make'])
  assert.deepEqual(row.guards[0].members,['accept'])
  for (const sourceGuards of [undefined,row.guards,row.sourceGuards.slice(0,-1),
    row.sourceGuards.filter(g=>!g.operator),row.sourceGuards.filter(g=>!g.protocol)]) {
    const flow=unit.syntax.flow.map(r=>r===row?{...r,sourceGuards}:r)
    assert.throws(()=>check({...unit,syntax:{...unit.syntax,flow}}),{code:'PLUGIN_CONTRACT'})
  }
})

const pyPaths=root=>`from os.path import join
from shutil import copyfile as copy
src='input'
aux='previous'
right='current'
class Box:
    def derive(self, root):
        return join(${root},'leaf')
    def run(self):
        dest=self.derive(aux)
        dest=self.derive(right)
        copy(src,dest)
`

test('a guarded Python result preserves a missing invocation and expires a known destination on method replacement',
  scenario('py',pyPaths('root'),async({file,id,patch,sync,find,writes,approve})=>{
    const targets=['aux','right'].map(n=>id(n+'::directory'))
    const site=find('Box.run')
    assert.deepEqual(site.evidence.flow.targets,targets)
    assert.deepEqual(site.evidence.flow.inputGaps.map(g=>[g.kind,g.owner]),[['result',id('Box.derive')]])
    await assert.rejects(approve(site,targets),invalid)
    const fixed=await sync({[file]:pyPaths('right')})
    const write=fixed.find('Box.run')
    assert.deepEqual(write.evidence.flow.targets,[targets[1]])
    await approve(write,[targets[1]])
    assert.deepEqual(await writes('Box.run'),[targets[1]])
    const changed=await sync({[patch]:'from box import Box\nBox.derive=other\n'})
    assert.deepEqual(changed.stale,[write.id])
    assert.deepEqual(changed.find('Box.run').evidence.flow.targets,[])
    assert.deepEqual(await writes('Box.run'),[])
  }))

const mixedPath=paths(binder,'aux').replace('  local(){let to=this.derive(aux);to=this.derive(right);copy(src,to)}',`
  choose(flag){if(flag)return this.derive();return join(right,'leaf')}
  local(flag){let to=this.choose(flag);copy(src,to)}`)

test('a surviving destination cannot close a branch whose path producer was replaced',
  scenario('ts',mixedPath,async({id,file,patch,sync,find,approve,writes})=>{
    const targets=['aux','right'].map(name=>id(name+'::directory'))
    const site=find('local@1')
    assert.deepEqual(site.evidence.flow.targets,targets)
    await assert.rejects(approve(site,targets),invalid)
    const patched=await sync({[patch]:mod+'Box.prototype.derive=other'})
    const unknown=await sync({[file]:mixedPath.replace('return this.derive()','return unknown()'),[patch]:null})
    for (const state of [patched,unknown]) {
      const flow=state.find('local@1').evidence.flow
      assert.deepEqual(flow.targets,[targets[1]])
      assert(flow.unboundInputs)
      assert.deepEqual(flow.inputGaps.map(g=>[g.kind,g.owner]),[['result',id('choose@1')]])
    }
    await assert.rejects(approve(unknown.find('local@1'),[targets[1]]),invalid)
    const again=await sync({[file]:mixedPath,[patch]:mod+'Box.prototype.derive=other'})
    await assert.rejects(approve(again.find('local@1'),[targets[1]]),invalid)
    assert.deepEqual(await writes('local@1'),[])
  }))

const mixedCallbacks=source=>`const keys=['make','deliver','method']
const aux=new Map(), right=new Map(), actions=[]
function fallback(){right.clear()}
function write(){aux.clear()}
function call(cb){cb()}
export class Box {
  constructor(){${binder}}
  make(){return write}
  method(){aux.clear()}
  choose(flag){if(flag)return ${source};return fallback}
  chooser(flag){this.choose(flag)()}
  deliver(cb){cb()}
  run(){
    call(${source})
    call(fallback)
    this.deliver(${source})
    this.deliver(fallback)
    actions.push(${source})
    actions.push(fallback)
    actions[0]()
    const nested=(cb=${source})=>cb()
    nested()
    nested(fallback)
    const passed=(cb=${source})=>cb()
    passed(fallback)
  }
}`

for (const [source,producer,target] of [['this.make()','make','write'],['this.method','method','method@1']])
test(source+' leaves a gap only for a consumed source, separate from a replaced destination and unused defaults',
  scenario('ts',mixedCallbacks(source),async({id,patch,sync,find,ask,facts})=>{
    const sites=[['call','cb()','source'],['deliver@1','cb()','source'],['nested@1','cb()','source'],
      ['chooser@1','this.choose(flag)()','result'],['run@1','actions[0]()','result']]
    const resolve=(u,actor)=>ask('uncertainty resolve',{id:u.id,rationale,
      supplementalFacts:{calls:u.evidence.flow.targets.map(to=>({from:u.enclosing,to}))}},actor)
    const both=[id('fallback'),id(target)]
    const references=data=>data.functionInputs?.filter(r=>r.target===id(target)) ?? []
    if (source==='this.method') {
      assert(references(facts).length>0)
      assert(references(facts).every(row=>row.declared))
    }
    for (const [scope,expr] of sites) assert.deepEqual(find(scope,expr).evidence.flow.targets,both)
    const choice=find('chooser@1','this.choose(flag)()')
    await resolve(choice)
    const changed=await sync({[patch]:mod+'Box.prototype.'+producer+'=other'})
    assert.deepEqual(changed.stale,[choice.id])
    assert.deepEqual(references(changed.facts),[])
    for (const [scope,expr,kind] of sites) {
      const use=changed.find(scope,expr), flow=use.evidence.flow
      assert.deepEqual(flow.targets,[id('fallback')])
      assert.equal(flow.unboundInputs,true)
      assert.deepEqual(flow.inputGaps.map(g=>g.kind),[kind])
      if (kind==='source') assert.deepEqual(flow.inputGaps.map(g=>[g.owner,g.index]),[[id(scope),0]])
      await assert.rejects(resolve(use),invalid)
    }
    const unused=changed.find('passed@1','cb()')
    assert.deepEqual(unused.evidence.flow.targets,[id('fallback')])
    assert(!unused.evidence.flow.inputGaps)
    await resolve(unused)
    const overwritten=await sync({[patch]:mod+'Box.prototype.deliver=other'})
    const flow=overwritten.find('deliver@1','cb()').evidence.flow
    assert.deepEqual(flow.targets,[])
    assert(!flow.inputGaps)
    assert.deepEqual(overwritten.find('call','cb()').evidence.flow.targets,both)
  }))

test('stored method values require the exact source guard independently of their destination',()=>{
  const file='src/box.ts',sources={[file]:mixedCallbacks('this.method')}
  const unit=parse({files:sources,paths:[file],virtualStubs:{},options:{}}).byFile[file]
  const index=sourceIndex(sources), symbols=new Map(unit.symbols.map(s=>[s.id,s]))
  const check=flow=>normalize({id:'lang-demo',manifest:{kind:'language'}},
    structuredClone({...unit,syntax:{...unit.syntax,flow}}),index,symbols,'test')
  const flow=unit.syntax.flow
  check(flow)
  const transfers=flow.filter(r=>r.value.symbol===file+'#method@1'&&r.sourceGuards)
  assert.deepEqual([...new Set(transfers.map(r=>r.kind))].sort(),['argument','default','result','store'])
  const input=transfers.find(r=>r.kind==='argument')
  assert.deepEqual(input.guards[0].members,['deliver'])
  for(const row of transfers) {
    assert.deepEqual(row.sourceGuards[0].members,['method'])
    for (const patch of [{sourceGuards:undefined},{sourceGuards:input.guards},
      {value:{...row.value,declared:false}},{value:{...row.value,imported:true}}])
      assert.throws(()=>check(flow.map(r=>r===row?{...row,...patch}:r)),{code:'PLUGIN_CONTRACT'})
  }
  const declaration=flow.find(r=>r.kind==='store' && !r.channel && r.value.symbol===file+'#method@1')
  assert.throws(()=>check(flow.map(r=>r===declaration?{...r,sourceGuards:r.guards}:r)),{code:'PLUGIN_CONTRACT'})
})
