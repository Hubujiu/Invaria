import test from 'node:test'
import assert from 'node:assert/strict'
import {WorkerPool} from '../plugins/worker.mjs'
import {bus} from '../commands/index.mjs'
import {effects} from '../model/navigation.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const base=`export const Alpha=new Map(),Beta=new Map()
export function Save(){Alpha.clear()}
export function Drop(){Beta.clear()}
export function Run(fn){fn()}
export function Visit(x){x.clear()}`

function program(ext) {
  const py=ext==='py', go=ext==='go', java=ext==='java', cs=ext==='cs'
  const method=java || cs, ref=java?'App::':''
  const lines=[py?`Alpha={}
Beta={}
def Save(): Alpha.clear()
def Drop(): Beta.clear()
def Run(fn): fn()
def Visit(x): x.clear()
def Bridge(f,y): Run(f); Visit(y)`:go?`package demo
var Alpha=map[int]int{}
var Beta=map[int]int{}
func Save(){Alpha[0]=1}
func Drop(){Beta[0]=1}
func Run(fn func()){fn()}
func Visit(x map[int]int){x[0]=1}
func Bridge(f func(),y map[int]int){Run(f); Visit(y)}`:method?`${java?'import java.util.*;':'using System; using System.Collections.Generic;'}
class App {
 static ${java?'final List<Integer> Alpha=new ArrayList<>(),Beta=new ArrayList<>();':
    'readonly List<int> Alpha=new(),Beta=new();'}
 static void Save(){Alpha.${java?'clear':'Clear'}();}
 static void Drop(){Beta.${java?'clear':'Clear'}();}
 static void Run(${java?'Runnable':'Action'} fn){fn${java?'.run':''}();}
 static void Visit(List<${java?'Integer':'int'}> x){x.${java?'clear':'Clear'}();}
 static void Bridge(${java?'Runnable f,List<Integer>':'Action f,List<int>'} y){Run(f);Visit(y);}`:
    base+'\nfunction Bridge(f,y){Run(f); Visit(y)}']
  function caller(name,body) {
    lines.push(py?'def '+name+'(): '+body:
      (method?'static void ':go?'func ':'export function ')+name+'(){'+body+';}')
  }
  caller('First','Bridge('+ref+'Save,Alpha)')
  caller('Second','Bridge('+ref+'Drop,Beta)')
  caller('Direct','Run(unknown()); Visit(lookup())')
  caller('OnlyCallback','Bridge('+ref+'Save,lookup())')
  caller('OnlyState','Bridge(unknown(),Beta)')
  caller('Mixed','Bridge(unknown(),lookup()); Bridge('+ref+'Save,Alpha)')
  for (let i=0;i<22;i++) caller('Missing'+i,'Bridge(unknown(),lookup())')
  if (method) lines.push('}')
  return lines.join('\n')+'\n'
}

function sample(ext,code,check,extra={}) {
  const file='src/App.'+ext,id=name=>file+'#'+name
  return ()=>fixture({[file]:code,...extra},async(root,put)=>{
    const ask=(cmd,args={})=>pool.run(()=>bus.dispatch(cmd,args,{root,actor:'human'}))
    let p
    async function sync(edit) {
      if (edit) put(edit)
      const change=await ask('sync')
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      p=(await ask('projection')).projection
      if (edit) assert.equal(change.factsSha,(await ask('sync',{full:true})).factsSha)
      return change
    }
    await sync()
    const issue=(owner,role)=>p.uncertainties.find(u=>u.enclosing===id(owner) && u.evidence.flow?.role===role)
    function possible(name) {
      const result=effects(p,{start:name.includes('#')?name:id(name),view:'possible',kind:'write'})
      assert.equal(result.truth,'unknown',name)
      assert.equal(result.complete,false,name)
      return result.items.map(i=>i.binding.split('#').at(-1).split('.').at(-1)).sort()
    }
    await check({file,id,issue,possible,ask,sync,put})
  })
}

for (const ext of ['js','ts','py','go','cs','java'])
  test(ext+' missing callback and receiver slots remain distinct beyond the gap preview',
    sample(ext,program(ext),async({id,issue,possible,ask})=>{
      for (const [name,role] of [['Run','invoke'],['Visit','receiver']]) {
        const u=issue(name,role), {flow}=u.evidence
        assert.equal(flow.parameter.owner,id(name))
        assert.equal(flow.inputGaps.length,16)
        assert(flow.inputGapCount>16)
        assert(!flow.inputGaps.some(g=>g.from===id('Missing21')))
        assert(!flow.truncated)
        assert.deepEqual(possible(name),['Alpha','Beta'])
        const choices=role==='invoke'?{calls:flow.targets.map(to=>({from:id(name),to}))}:
          {accesses:flow.targets.map(binding=>({from:id(name),binding,kind:'write'}))}
        await assert.rejects(ask('uncertainty resolve',{id:u.id,rationale:'Only the visible inputs were checked.',
          supplementalFacts:choices}),{code:'INVALID_RESOLUTION'})
      }
      for (const name of ['First','OnlyCallback','Mixed']) assert.deepEqual(possible(name),['Alpha'],name)
      for (const name of ['Second','OnlyState']) assert.deepEqual(possible(name),['Beta'],name)
      for (const name of ['Direct','Missing0','Missing21']) assert.deepEqual(possible(name),[],name)
      const result=await ask('effects',{start:id('Missing21'),view:'frontiers'})
      for (const [name,role] of [['Run','invoke'],['Visit','receiver']])
        assert(result.items.some(item=>item.id===issue(name,role).id))
    }))

const use=`import {Run,Visit,Save,Drop,Alpha,Beta} from './App'
function Split(fn,value){Run(fn);Visit(value)}
export function First(){Split(Save,Alpha)}
export function Second(){Split(Drop,Beta)}
function callback(){return unavailable()}
function state(){return unknown()}
export function Other(){Split(callback(),state())}`

test('an unsupported result in another file cannot become the factory itself or a sibling input',
  sample('js',base,async({issue,possible,sync})=>{
    for (const [name,role] of [['Run','invoke'],['Visit','receiver']]) {
      const {flow}=issue(name,role).evidence
      assert(flow.inputGaps.some(g=>g.kind==='source' && g.from.endsWith('#Other')))
      assert(flow.unboundInputs)
    }
    assert.deepEqual(possible('Run'),['Alpha','Beta'])
    const check=async expected=>{
      for (const [name,writes] of [['First',['Alpha']],['Second',['Beta']],['Other',expected]]) {
        assert.deepEqual(possible('src/Other.js#'+name),writes,name)
      }
    }
    await check([])
    await sync({'src/Other.js':use.replace('Split(callback(),state())','Split(Save,Alpha)')})
    await check(['Alpha'])
    await sync({'src/Other.js':use})
    await check([])
  },{'src/Other.js':use}))

test('a proven default and an explicit argument survive beside an unknown slot',sample('ts',
  base.replace('Run(fn)','Run(fn=Save)').replace('Visit(x)','Visit(x=Alpha)')+`
export function Omitted(){Run(); Visit()}
export function Explicit(){Run(undefined); Visit(undefined)}
export function Other(){Run(Drop); Visit(Beta)}
export function Bad(){Run(dynamic()); Visit(unknown())}`,
  async({possible})=>{
    for (const name of ['Omitted','Explicit']) assert.deepEqual(possible(name),['Alpha'])
    assert.deepEqual(possible('Other'),['Beta'])
    assert.deepEqual(possible('Bad'),[])
  }))

test('an unrestricted external parameter preserves the open union while a missing actual stays separate',
  sample('js',base+`
export function Known(){Run(Save); Visit(Alpha)}
export function Incoming(f,x){Run(f); Visit(x)}
export function Opaque(){Run(lookup()); Visit(dynamic())}`,async({possible,issue,id,file,put,ask,sync})=>{
    assert.deepEqual(possible('Incoming'),['Alpha'])
    assert.deepEqual(possible('Opaque'),[])
    const u=issue('Run','invoke')
    put({'invaria.bindings.json':{version:1,bindings:[{id:'first',uncertaintyId:u.id,from:id('Run'),
      kind:'call',target:id('Save'),complete:false,evidence:[file],rationale:'Only one argument is known.'}]}})
    const {reviewDigest,generationId}=await ask('bindings preview')
    await ask('bindings import',{reviewDigest,generationId})
    await sync()
    assert.equal(issue('Run','invoke').status,'partial')
    assert.deepEqual(possible('Known'),['Alpha'])
    assert.deepEqual(possible('Incoming'),['Alpha'])
    assert.deepEqual(possible('Opaque'),[])
  }))

test('a partially supported producer does not discard the branch with a known return',sample('js',base+`
function pick(flag){if(flag)return Drop; return opaque()}
function lookup(flag){if(flag)return Beta; return unknown()}
export function First(){Run(Save); Visit(Alpha)}
export function Maybe(flag){Run(pick(flag)); Visit(lookup(flag))}`,async({possible,issue})=>{
    assert(possible('Maybe').includes('Beta'))
    for (const [name,role] of [['Run','invoke'],['Visit','receiver']]) {
      const {flow}=issue(name,role).evidence
      assert(flow.unboundInputs)
      assert(flow.inputGaps.some(g=>g.kind==='result'))
      assert(!flow.parameter)
    }
  }))

test('a truncated positive transfer proof cannot justify filling an empty slot',sample('js',base+`
export function Second(){Run(Drop)}
export function Missing(){Run(unknown())}
`+Array.from({length:66},(_,i)=>'export function Owner'+i+'(){Run(Save)}').join('\n'),async({possible,issue})=>{
  const {flow}=issue('Run','invoke').evidence
  assert(flow.truncated)
  assert(!flow.parameter)
  assert.deepEqual(possible('Missing'),['Alpha','Beta'])
}))
