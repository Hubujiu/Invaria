import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {effects} from '../model/navigation.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const invalid={code:'INVALID_RESOLUTION'}
const rationale='Checked the actual object supplied to the returned slot.'

// The call, the object returned, and the subsequent use have independent
// roles. A second argument is intentionally supplied on the opposite side.
function source(lang,missing=false) {
  const go=lang==='go', java=lang==='java', cs=lang==='cs', py=lang==='py', native=java || cs
  const collection=java?'List<Integer>':'List<int>'
  const header=go?`package sample
var A=map[int]int{}
var B=map[int]int{}
func pick(x,y map[int]int)map[int]int{return x}
func relay(x,y map[int]int)map[int]int{return pick(y,x)}`:
  py?`A={}
B={}
def pick(x,y):return x
def relay(x,y):return pick(y,x)`:
  native?`${java?'import java.util.*;':'using System.Collections.Generic;'}
class Demo {
  static ${java?'final List<Integer> A=new ArrayList<>(), B=new ArrayList<>();':'readonly List<int> A=new(), B=new();'}
  static ${collection} pick(${collection} x,${collection} y){return x;}
  static ${collection} relay(${collection} x,${collection} y){return pick(y,x);}`:
  `const A=new Map(),B=new Map()
function pick(x,y){return x}
function relay(x,y){return pick(y,x)}`
  const use=value=>value+(go?'[0]=1':cs?'.Clear()':'.clear()')
  function body(name,params,content) {
    const names=native && params?params.split(',').map(p=>collection+' '+p).join(','):
      go && params?params+' map[int]int':params
    if (py) return 'def '+name+'('+names+'): '+content
    return (go?'func ':native?'static void ':'export function ')+name+'('+names+'){'+content+';}'
  }
  const entry=(name,statement)=>body(name,'',statement)
  return [header,body('consume','v',use('v')),body('inside','x,y',use('pick(y,x)')),
    entry('first',use('pick(A,B)')),entry('second',use('relay(A,B)')),
    entry('nested',use('pick(pick(A,B),B)')),
    entry('saved',(go?'t:=':py?'t=':native?'var t=':'const t=')+'pick(B,A); '+use('t')),
    entry('viaA','consume(pick(A,B)); inside(B,A)'),
    entry('viaB','consume(pick(B,A)); inside(A,B)'),
    entry('storeOnly','pick(B,A)'),
    ...(missing?[entry('absent',use('pick(unknown(),B)')),entry('empty','consume(pick(unknown(),A))')]:[]),
    native?'}':''].join('\n')+'\n'
}

function scenario(lang,code,run) {
  const file='src/Demo.'+lang, id=name=>file+'#'+name
  return ()=>fixture({[file]:code},async(root,put)=>{
    const ask=(cmd,args={},actor='human')=>pool.run(()=>bus.dispatch(cmd,args,{root,actor}))
    let facts
    async function sync(change) {
      if (change) put({[file]:change})
      const result=await ask('sync')
      facts=(await ask('facts')).facts
      assert.deepEqual(facts.parseErrors,[])
      if (change) assert.equal((await ask('sync',{full:true})).factsSha,result.factsSha)
      return result
    }
    const issue=name=>{
      const found=facts.uncertainties.filter(u=>u.enclosing===id(name) && u.evidence.flow?.role==='receiver')
      assert.equal(found.length,1,name)
      return found[0]
    }
    const confirm=(u,ids,actor)=>ask('uncertainty resolve',{id:u.id,rationale,
      supplementalFacts:{accesses:ids.map(binding=>({from:u.enclosing,kind:'write',binding}))}},actor)
    async function query(name,view='possible') {
      const args={start:id(name),view,kind:'write'}
      const {generationId,variant,...answer}=await ask('effects',args)
      assert.deepEqual(answer,effects((await ask('projection')).projection,args))
      return answer.items.map(i=>i.binding).sort()
    }
    const initial=await sync()
    await run({ask,issue,sync,id,initial,facts,query,confirm})
  })
}

for (const lang of ['js','ts','py','cs','java','go']) {
  const code=source(lang)
  test(lang+' projects a single returned slot at its call and on either side of a receiver parameter',
    scenario(lang,code,async({ask,issue,id,query,confirm,facts})=>{
      const A=id('A'), B=id('B')
      for (const [name,want] of [['first',A],['second',B],['saved',B],['nested',A],['consume',null],['inside',null]]) {
        const u=issue(name), {flow}=u.evidence
        const expected=want?[want]:[A,B]
        assert.deepEqual(flow.targets,expected,name)
        assert(!flow.unboundInputs && !flow.inputGaps,name)
        if (!want) assert.deepEqual(flow.parameter,{owner:id(name),index:name==='inside'?1:0})
        assert(flow.steps.some(s=>s.viaResult && s.kind==='argument' && s.to===id('pick')),name)
        if (name==='saved') assert(flow.steps.find(s=>s.kind==='argument').column<u.site.column)
        if (name==='nested') assert.equal(flow.steps.filter(s=>s.kind==='argument' && s.viaResult).length,2)
        assert(!flow.origins.includes(id('storeOnly')))
        await assert.rejects(confirm(u,[want===A?B:A]),invalid)
        await assert.rejects(confirm(u,expected,'ai'),{code:'HUMAN_REQUIRED'})
      }
      for (const view of ['possible','confirmed']) {
        if (view==='confirmed') {
          for (const name of ['first','second','nested','saved','consume','inside']) {
            const u=issue(name)
            await confirm(u,u.evidence.flow.targets)
          }
          assert.deepEqual((await ask('facts')).facts,facts)
        }
        for (const [name,binding] of [['first',A],['nested',A],['second',B],['saved',B],['viaA',A],['viaB',B]]) {
          assert.deepEqual(await query(name,view),[binding],name)
          if (view==='possible') assert.deepEqual(await query(name,'confirmed'),[])
        }
        assert.deepEqual(await query('storeOnly',view),[])
      }
    }))
  test(lang+' an unbound actual never adopts a different call to the same factory',
    scenario(lang,source(lang,true),async({issue,id,query,confirm})=>{
      for (const name of ['absent','consume']) {
        const u=issue(name), {flow}=u.evidence
        assert(flow.unboundInputs)
        assert(flow.inputGaps.some(g=>g.kind==='argument' && g.owner===id('pick') && g.index===0 &&
          g.from===id(name==='absent'?'absent':'empty')))
        await assert.rejects(confirm(u,[id('A'),id('B')]),invalid)
      }
      assert.deepEqual(issue('absent').evidence.flow.targets,[])
      assert.deepEqual(await query('absent'),[])
      assert.deepEqual(await query('empty'),[])
      assert.deepEqual(await query('viaA'),[id('A')])
      assert.deepEqual(await query('viaB'),[id('B')])
    }))
}
