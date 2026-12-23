import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {effects} from '../model/navigation.mjs'
import {fixture} from './helpers.mjs'

// One operation, two callers and one mixed entry. The same program shape
// exercises callable values, collection receivers and filesystem locations.
function program(lang,kind) {
  const file = kind==='file', call = kind==='call'
  const a = call?'red':'Alpha', b = call?'blue':'Beta'
  if (lang==='js') return `${file?`import fs from 'node:fs'
export const Alpha='invoices',Beta='orders'`:`export const Alpha=new Map(),Beta=new Map()`}
${call?'function red(){Alpha.clear()} function blue(){Beta.clear()}':''}
function exec(x){${call?'x()':file?"fs.writeFileSync(x,'text')":'x.clear()'}}
export function CallerA(){exec(${a})}
export function CallerB(){exec(${b})}
export function Mixed(){exec(${a});exec(${b})}
`
  if (lang==='py') return `${file?"Alpha='invoices'\nBeta='orders'":'Alpha={}\nBeta={}'}
${call?'def red(): Alpha.clear()\ndef blue(): Beta.clear()':''}
def exec(x): ${call?'x()':file?"open(x,'w')":'x.clear()'}
def CallerA(): exec(${a})
def CallerB(): exec(${b})
def Mixed(): exec(${a});exec(${b})
`
  return `package demo
${file?'import "os"\nvar Alpha="invoices"\nvar Beta="orders"':'var Alpha=map[int]int{}\nvar Beta=map[int]int{}'}
${call?'func red(){Alpha[1]=1}\nfunc blue(){Beta[1]=1}':''}
func exec(x ${call?'func()':file?'string':'map[int]int'}){ ${call?'x()':file?'os.WriteFile(x,nil,0600)':'x[1]=1'} }
func CallerA(){exec(${a})}
func CallerB(){exec(${b})}
func Mixed(){exec(${a});exec(${b})}
`
}

for (const kind of ['call','state','file']) for (const lang of ['js','py','go']) {
  const file = 'src/demo.'+lang, symbol = name=>file+'#'+name
  const ids = ['Alpha','Beta'].map(n=>symbol(n+(kind==='file'?'::file':'')))
  const policy = {modules:{app:'src'},entities:Object.fromEntries(['A','B'].map((k,i)=>[k,
    {binding:ids[i],public:['Caller'+k,'Mixed'],owner:'app',...(kind==='file' && {bindingMode:'location'})}]))}
  const code = program(lang,kind)
  const setup = run=>()=>fixture({[file]:code,'invaria.json':policy},async(root,put)=>{
    const ask = (name,args={})=>bus.dispatch(name,args,{root})
    const from = symbol('exec')
    await ask('sync',{initFromRepo:true})
    const {facts} = await ask('facts')
    const u = facts.uncertainties.find(i=>i.enclosing===from && i.evidence.flow?.parameter)
    const targets = kind==='call' ? [symbol('red'),symbol('blue')] : ids
    assert.deepEqual(u.evidence.flow.targets,[...targets].sort())
    const extra = choices=>kind==='call'? {calls:choices.map(to=>({from,to}))} :
      {accesses:choices.map(binding=>({from,binding,kind:'write'}))}
    const resolve = choices=>ask('uncertainty resolve',{id:u.id,rationale:'Simulate a scoped review.',
      supplementalFacts:extra(choices)})
    const report = (start,view)=>ask('effects',{start,view,kind:'write'})
    const check = async view=>{
      const p = (await ask('projection')).projection
      const model = (await ask('model')).model
      assert(!model.diagnostics.some(d=>['BINDING','ENTRY','ENTRY_SCOPE'].includes(d.rule)))
      for (const [start,want] of [['CallerA',[ids[0]]],['CallerB',[ids[1]]],['Mixed',ids],['exec',ids]]) {
        const {generationId,variant,...result} = await report(start,view)
        assert.equal(variant,'default')
        assert(generationId>0)
        assert.deepEqual(result.items.map(i=>i.binding).sort(),want,start)
        assert.deepEqual(effects(p,{start,view,kind:'write'}),result)
        assert.equal(result.counts.static,0)
        if (view==='possible') {
          assert.equal(result.complete,false)
          assert.equal((await report(start,'confirmed')).total,0)
        } else {
          if (start!=='exec') {
            const capability = p.capabilities.find(c=>c.id===symbol(start))
            const writes = capability.effects.map(i=>p.accesses[i]).filter(a=>a.kind==='write')
            assert.deepEqual([...new Set(writes.map(a=>a.binding))].sort(),want)
          }
          for (const [i,end] of ['A','B'].entries()) {
            const trace = await ask('trace',{start,end})
            assert.equal(trace.total>0,want.includes(ids[i]),start+'→'+end)
          }
        }
      }
    }
    await run({ask,check,resolve,targets,put,from,u})
    assert.deepEqual((await ask('facts')).facts,facts)
    const current = await ask('projection')
    await ask('sync',{full:true})
    assert.deepEqual((await ask('projection')).projection,current.projection)
  })

  test(lang+' '+kind+' a complete decision preserves the supplied target at each caller',setup(
    async({check,resolve,targets})=>{
      await check('possible')
      await assert.rejects(resolve([targets[0]]),{code:'INVALID_RESOLUTION'})
      if (kind==='call') await assert.rejects(resolve([...targets,symbol('CallerB')]),{code:'INVALID_RESOLUTION'})
      await check('possible')
      await resolve(targets)
      await check('confirmed')
    }))
  test(lang+' '+kind+' a partial declaration cannot select a different invocation',setup(
    async({u,from,targets,put,ask,check})=>{
      const rule = {id:'first',uncertaintyId:u.id,from,kind:kind==='call'?'call':'write',target:targets[0],
        complete:false,evidence:[file],rationale:'Only one input has been reviewed.'}
      put({'invaria.bindings.json':{version:1,bindings:[rule]}})
      const {reviewDigest,generationId} = await ask('bindings preview')
      await ask('bindings import',{reviewDigest,generationId})
      await check('possible')
    }))
}

for (const lang of ['js','py','go']) {
  const file = 'src/demo.'+lang
  const id = file+'#exec'
  const base = program(lang,'file')
  const more = n=>Array.from({length:n},(_,i)=>lang==='js'?'function extra'+i+'(){exec(Alpha)}':
    lang==='py'?'def extra'+i+'(): exec(Alpha)':'func extra'+i+'(){ exec(Alpha) }').join('\n')+'\n'
  const wrap = lang==='js'?'function wrap(x){return x}':lang==='py'?'def wrap(x): return x':'func wrap(x string) string { return x }'
  test(lang+' a shortened or indirect proof cannot silently turn one input into all callers',()=>
    fixture({[file]:base+more(60)},async(root,put)=>{
      const ask = (name,args={})=>bus.dispatch(name,args,{root})
      const inputs = async()=>{
        const {facts} = await ask('facts')
        const issue = facts.uncertainties.find(u=>u.enclosing===id && u.subject.effectBound==='may-write')
        return {flow:issue.evidence.flow,id:issue.id}
      }
      const inspect = async(start,view)=>(await ask('effects',{start,view,kind:'write'})).items.map(i=>i.binding)
      await ask('sync')
      const original = await inputs()
      assert.equal(original.flow.steps.length,64)
      assert(original.flow.parameter)
      const accesses = original.flow.targets.map(binding=>({from:id,binding,kind:'write'}))
      const accept = count=>ask('uncertainty resolve',{id:original.id,
        supplementalFacts:{accesses:accesses.slice(0,count)},rationale:'Exercise the coverage boundary.'})
      await assert.rejects(accept(1),{code:'INVALID_RESOLUTION'})
      await accept(2)
      assert.deepEqual(await inspect('CallerB','confirmed'),[file+'#Beta::file'])
      const atUse = base.replace(/(writeFileSync|open|WriteFile)\(x,/, '$1(wrap(x),')
      for (const source of [base+more(61),base.replace('exec(Alpha)','exec(wrap(Alpha))')+wrap+'\n',atUse+wrap+'\n']) {
        put({[file]:source})
        const current = await ask('sync')
        const {flow,id} = await inputs()
        assert.equal(id,original.id)
        assert.equal(flow.parameter,undefined)
        assert.equal(flow.unboundInputs,true)
        assert.deepEqual(flow.targets,original.flow.targets)
        assert.equal(!!flow.truncated,!source.includes('wrap'))
        for (const count of [1,2]) await assert.rejects(accept(count),{code:'INVALID_RESOLUTION'})
        assert.deepEqual(await inspect('CallerB','confirmed'),[])
        assert((await inspect('CallerB','possible')).includes(file+'#Beta::file'))
        assert.equal(current.factsSha,(await ask('sync',{full:true})).factsSha)
      }
      put({[file]:base+more(60)})
      await ask('sync')
      assert.deepEqual(await inputs(),original)
      assert.deepEqual(await inspect('CallerB','confirmed'),[])
    }))
}
