import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {bus} from '../../commands/index.mjs'
import {fixture} from '../../test/helpers.mjs'

const trial = (files,check)=>()=>fixture(files,async(root,put)=>{
  const ask = (name,args={},analysts)=>bus.dispatch(name,args,{root,analysts})
  const sync = await ask('sync',{initFromRepo:!!files['invaria.json']})
  const {facts} = await ask('facts')
  assert.deepEqual(facts.parseErrors,[])
  assert.equal(sync.factsSha,(await ask('sync',{full:true})).factsSha)
  return check({ask,facts,put})
})

const dispatch = 'src/transport/dispatch.ts', api = 'src/store/api.ts', flags = 'src/store/flag.ts'
const flow = {
  'invaria.json':{modules:{transport:'src/transport',store:'src/store'},
    entities:{archive:{owner:'store',binding:api+'#db',public:['save']}}},
  [dispatch]:"import {save} from '../store/api'; export function apply(f){f()} export function submit(){apply(save)}",
  [api]:"import {check} from './check'; export const db=new Map(); export function save(){if(check())db.clear()}",
  'src/store/check.ts':"import {enabled} from './gate'; export function check(){return enabled()}",
  'src/store/gate.ts':"import {flag} from './flag'; export function enabled(){return flag}",
  [flags]:'export const flag=true'
}

const demo = readFileSync(new URL('../../../examples/plugins/language.mjs',import.meta.url),'utf8')
const plugin = demo.replace('symbols:[symbol],',`symbols:[symbol,{...site,id:file+'#box',kind:'state',name:'box'}],
    syntax:{scopes:{},flow:[
      {...site,from:symbol.id,kind:'receiver',value:{symbol:file+'#box'},
        operation:{kind:'read',method:'inspect',certainty:'direct'}},
      {...site,from:symbol.id,kind:'receiver',value:{owner:symbol.id,index:0},
        operation:{kind:'write',method:'append',certainty:'open'}}
    ]},`).replace(/anchors:\[\{[^\n]+\}\]/,'anchors:[]')
const extension = {'src/x.demo':'send','custom.mjs':plugin}

export const cases = {
  'owner-frontier':trial(flow,async({ask,facts})=>{
    const input = (await ask('callbacks',{start:'submit'})).items[0]
    assert.equal(input.invocation,'unknown')
    assert.equal(input.callee,dispatch+'#apply')
    const [dispatchSite] = (await ask('callbacks',{view:'invocations',target:'save'})).items
    assert.deepEqual(dispatchSite.targets,[api+'#save'])
    assert.equal(dispatchSite.scope,'CRITICAL_PROTECTED')
    assert.equal(dispatchSite.action,'block')
    assert(!facts.calls.some(c=>c.to===input.target))
    const args = {start:'submit',binding:'archive',kind:'write'}
    const confirmed = await ask('effects',args)
    assert.equal(confirmed.truth,'unknown')
    assert.equal(confirmed.total,0)
    const {items:[candidate],total} = await ask('effects',{...args,view:'possible'})
    assert.equal(total,1)
    assert.deepEqual(candidate.path.map(e=>e.provenance),['static','candidate','static'])
    assert.equal(candidate.owner,'store')
    assert.equal(candidate.staticTruth,'unknown')
    return {actual:[dispatchSite.scope,confirmed.total,total],regression:'provenance-leak'}
  }),
  'review-reanalysis':trial(flow,async({ask,put,facts})=>{
    const {id} = facts.uncertainties.find(u=>u.enclosing===dispatch+'#apply')
    const calls = []
    const readers = Object.fromEntries(['proposer','reviewer'].map(role=>[role,{id:role,analyze(context) {
      calls.push(role)
      assert(!context.issue.resolution)
      assert.deepEqual(context.issue.evidence.flow.targets,[api+'#save'])
      return {effect:'call',targets:[api+'#save'],complete:true,evidence:[api+'#save'],rationale:'Observed input.'}
    }}]))
    const result = await ask('bindings generate',{ids:[id]},readers)
    assert.deepEqual(result.counts,{partial:1})
    assert.equal(result.items[0].rule.complete,false)
    const {generationId,reviewDigest} = await ask('bindings preview')
    await ask('bindings import',{generationId,reviewDigest})
    const inspect = async()=>(await ask('uncertainty inspect',{id})).uncertainty
    assert.equal((await inspect()).status,'partial')
    put({[flags]:'export const flag=false'})
    const refresh = ()=>ask('sync',{reanalyze:true},readers)
    const after = await refresh()
    assert.deepEqual(after.stale,[id])
    assert.equal((await inspect()).status,'stale')
    assert.equal(after.reanalysis.total,1)
    assert.equal((await refresh()).reanalysis.total,0)
    assert.equal((await ask('effects',{start:'submit'})).total,0)
    assert.deepEqual(calls.sort(),['proposer','proposer','reviewer','reviewer'])
    return {actual:{readers:2,rounds:2,admitted:0},regression:'stale-miss'}
  }),
  'lexical-execution':trial({'src/a.py':`state = {}
def record(): state.clear()
def build(): return lambda: record()
def execute():
    fn = build()
    fn()
def immediate(): (lambda: record())()
`},async({ask,facts})=>{
    assert(!facts.calls.some(c=>c.from==='src/a.py#build'))
    const effects = async(start,view='confirmed')=>(await ask('effects',{start,view,kind:'write'})).total
    const actual = [await effects('build'),await effects('execute'),await effects('execute','possible'),await effects('immediate')]
    assert.deepEqual(actual,[0,0,1,1])
    return {actual}
  }),
  'operation-contract':trial(extension,async({ask})=>{
    await ask('plugin install',{source:'custom.mjs'})
    const {facts} = await ask('facts')
    assert.deepEqual(facts.accesses.map(a=>[a.kind,a.binding]),[['read','src/x.demo#box']])
    const [open] = facts.uncertainties
    assert.equal(open.subject.effectBound,'may-write')
    assert.deepEqual(open.evidence.flow.targets,[])
    const read = await ask('effects',{start:'start',kind:'read'})
    const write = await ask('effects',{start:'start',kind:'write'})
    assert.deepEqual([read.staticTruth,write.staticTruth,write.complete],['true','unknown',false])
    return {actual:[read.total,write.total,write.counts.frontiers]}
  }),
  'invalid-transfer':trial(extension,async({ask,put})=>{
    const {generationId} = await ask('status')
    const invalid = [
      plugin.replace('index:0','index:-1'),plugin.replace('owner:symbol.id',"owner:file+'#absent'"),
      plugin.replace("kind:'receiver'","kind:'invoke'"),plugin.replace('from:symbol.id',"from:file+'#box'"),
      plugin.replace("symbol:file+'#box'","symbol:file+'#box',imported:true"),
      plugin.replace("symbol:file+'#box'","symbol:file+'#box',index:1"),
      plugin.replace("kind:'receiver'","kind:'argument'"),
      plugin.replace("kind:'receiver'","kind:'receiver',channel:'entry'")
    ]
    for (const source of invalid) {
      put({'custom.mjs':source})
      await assert.rejects(ask('plugin install',{source:'custom.mjs'}),{code:'PLUGIN_CONTRACT'})
      assert.equal((await ask('status')).generationId,generationId)
    }
    return {actual:{rejected:invalid.length}}
  })
}
