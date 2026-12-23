import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { bus } from '../commands/index.mjs'
import { dependencyDigests, emptyFacts } from '../core/facts.mjs'
import { downstreamEvidence } from '../core/transitive-evidence.mjs'
import { fixture } from './helpers.mjs'

const config = 'invaria.bindings.json'
const entry = 'src/entry.ts', api = 'src/api.ts', leaf = 'src/leaf.ts'
const dispatch = entry+'#Dispatch', deliver = api+'#Deliver'
const declaration = {id:'dispatch',kind:'call',from:dispatch,expression:'cb()',target:deliver,
  complete:true,evidence:[dispatch],rationale:'The registered implementation handles this callback.'}
const route = {
  [entry]:'export function Dispatch(cb:any){ return cb() }',
  [api]:"import { tag } from './helper'; export function Deliver(){ return tag() }",
  'src/helper.ts':"import { name } from './leaf'; export function tag(){ return name() }",
  [leaf]:"export function name(){ return 'original' }"
}
const change = "export function name(){ return 'changed' }"
const declared = (...bindings)=>({[config]:{version:1,bindings}})
const workspace = (files,body)=>fixture(files,async(root,put)=>{
  const run = (name,args={},analysts)=>bus.dispatch(name,args,{root,analysts})
  const inspect = async id=>(await run('uncertainty inspect',{id})).uncertainty
  return body({root,run,put,inspect})
})

test('a reviewed target keeps its second-hop dependencies, without binding the whole source file',()=>
  workspace({...route,...declared(declaration)},async({run,put,inspect})=>{
    const {change:{imported:[id]}} = await run('bindings import')
    const initial = await inspect(id)
    assert.equal(initial.status,'resolved')
    put({[leaf]:"// moved\nexport function name( ){ return 'original' }\nexport function other(){return 2}"})
    assert.deepEqual((await run('sync')).stale,[])
    assert.equal((await inspect(id)).status,'resolved')
    put({[leaf]:change})
    const edit = await run('sync')
    assert.deepEqual(edit.stale,[id])
    const stale = await inspect(id)
    assert.equal(stale.resolution.staleReason,'business-evidence-changed')
    assert.equal(stale.dependencyDigest,initial.dependencyDigest)
    assert.equal(stale.astDigest,initial.astDigest)
    assert.equal(edit.factsSha,(await run('sync',{full:true})).factsSha)
    assert(!(await run('model')).model.calls.some(e=>e.uncertaintyId===id))
    put({[leaf]:route[leaf]})
    await run('sync')
    assert.equal((await inspect(id)).status,'stale')
    await assert.rejects(run('bindings import'),{code:'BINDING_REVIEW_REQUIRED'})
  }))

test('a separate evidence file, named guard or enclosing argument each binds its own dependencies',async()=>{
  const guard = 'src/guard.ts'
  for (const mode of ['file','symbol','argument','caller']) {
    const guardBody = "import { tag } from './helper'; export function allowed(){return tag()}"
    const evidence = mode==='file' ? [guard] : mode==='symbol' ? [guard+'#allowed'] : [deliver]
    const rule = {...declaration,complete:mode==='caller',evidence,
      ...(mode==='argument' && {expression:'cb(tag())'})}
    const files = {...route,...declared(rule),[api]:'export function Deliver(){return true}',
      [guard]:mode==='caller' ? "import { Dispatch } from './entry'; import { tag } from './helper';"+
        "export function call(cb:any){ if (tag()) return Dispatch(cb) }" : guardBody}
    if (mode==='argument') files[entry] = "import { tag } from './helper'; export function Dispatch(cb:any){return cb(tag())}"
    await workspace(files,async({run,put})=>{
      const {change:{imported}} = await run('bindings import')
      put({[leaf]:change})
      assert.deepEqual((await run('sync')).stale,imported,mode)
    })
  }
})

test('cyclic guards track the resolved export identity and recover on a fresh review',()=>
  workspace({...route,'src/barrel.ts':"export { name } from './leaf'",
    'src/helper.ts':"import { name } from './barrel'; export function tag(){return step(1)}\n"+
      "function step(n:number){return n ? name() : tag()}",
    'src/alternate.ts':route[leaf],...declared(declaration)},async({run,put,inspect})=>{
    const {change:{imported:[id]}} = await run('bindings import')
    put({'src/barrel.ts':"export { name } from './alternate'"})
    assert.deepEqual((await run('sync')).stale,[id])
    const {reviewDigest} = await run('bindings preview')
    await run('bindings import',{reviewDigest})
    put({[leaf]:change})
    assert.deepEqual((await run('sync')).stale,[])
    assert.equal((await inspect(id)).status,'resolved')
    put({'src/alternate.ts':null})
    assert.deepEqual((await run('sync')).stale,[id])
  }))

test('only the affected build variant loses a binding with a shared dispatch and target',()=>
  workspace({...route,'src/other.ts':route[leaf],
    'src/helper.ts':"import { name } from '@active'; export function tag(){return name()}",
    'invaria.analysis.json':{ecmascript:{paths:{'@active':[leaf]},variants:{alt:{paths:{'@active':['src/other.ts']}}}}},
    ...declared(declaration,{...declaration,id:'alternate',variant:'alt'})},async({run,put})=>{
    const {items} = await run('bindings preview')
    const alternate = items.find(i=>i.variant==='alt')
    await run('bindings import')
    put({'src/other.ts':change})
    const result = await run('sync')
    assert.deepEqual(result.stale,[alternate.uncertaintyId])
    assert.deepEqual(result.builds.map(b=>[b.variant,b.bindings]),[['default',{resolved:1}],['alt',{stale:1}]])
    assert.equal(result.factsSha,(await run('sync',{full:true})).factsSha)
  }))

test('registry origin guards can change below the flow preview, including at module scope',async()=>{
  for (const scope of ['<module>','activate']) {
    const registration = 'src/register.ts'
    const body = "if(tag()) routes['go'] = Deliver"
    const source = "import {routes} from './routes'; import {Deliver} from './api'; import {tag} from './helper'; "+
      (scope==='<module>' ? body : 'export function activate(){'+body+'}')
    const selector = "routes['go']()"
    await workspace({...route,'src/routes.ts':'export const routes = {}',
      [entry]:"import {routes} from './routes'; export function Dispatch(){return "+selector+"}",
      [api]:'export function Deliver(){}',[registration]:source,
      ...declared({...declaration,complete:false,expression:selector})},async({run,put,inspect})=>{
      const {change:{imported:[id]}} = await run('bindings import')
      const original = await inspect(id)
      assert.equal(original.status,'partial')
      assert(original.evidence.flow.origins.includes(registration+'#'+scope))
      assert.deepEqual(original.evidence.flow.targets,[deliver])
      assert(!(await run('model')).model.calls.some(e=>e.to===deliver))
      put({[registration]:'// moved\n'+source})
      assert.deepEqual((await run('sync')).stale,[])
      put({[leaf]:change})
      assert.deepEqual((await run('sync')).stale,[id])
      const current = await inspect(id)
      assert.equal(current.evidence.flow.digest,original.evidence.flow.digest)
      assert.equal(current.resolution.staleReason,'business-evidence-changed')
    })
  }
})

for (const language of ['ts','py']) for (const cite of ['downstream','caller']) {
  test(language+' a caller-only argument origin keeps its own review but cannot pull an unrelated branch downstream ('+cite+')',async()=>{
    const py=language==='py', file='src/main.'+language, id=name=>file+'#'+name
    const source=py?`def Dispatch(cb): cb()
def Deliver(): Relay(Save)
def Relay(cb): cb()
def Save(): Commit()
def Commit(): return True
def Other(): return 1
def Enabled(): return Other()
def Sibling():
    if Enabled(): Relay(Drop)
def Drop(): return None
`:`export function Dispatch(cb){ cb() }
export function Deliver(){ Relay(Save) }
export function Relay(cb){ cb() }
export function Save(){ Commit() }
function Commit(){return true}
function Other(){return 1}
function Enabled(){return Other()}
export function Sibling(){ if (Enabled()) Relay(Drop) }
export function Drop(){return null}
`
    const first={...declaration,from:id('Dispatch'),target:id('Deliver'),
      evidence:[id('Dispatch'),...(cite==='caller'?[id('Sibling')]:[])]}
    const second={...declaration,id:'callee',from:id('Relay'),complete:false,target:id('Save'),evidence:[id('Relay')]}
    await workspace({[file]:source,...declared(first,second)},async({run,put,inspect})=>{
      const {items}=await run('bindings preview')
      const [caller,helper]=items.map(i=>i.uncertaintyId)
      await run('bindings import')
      const flow=(await inspect(helper)).evidence.flow
      assert.deepEqual(flow.argumentOrigins,[id('Deliver'),id('Sibling')])
      assert.deepEqual(flow.targets,[id('Drop'),id('Save')])
      const edit=source.replace('return 1','return 2')
      put({[file]:edit})
      const changed=await run('sync')
      const expected=cite==='caller'?[caller,helper]:[helper]
      assert.deepEqual(changed.stale.sort(),expected.sort())
      assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
      assert.equal((await inspect(helper)).resolution.staleReason,'business-evidence-changed')
      if(cite==='downstream') {
        assert.equal((await inspect(caller)).status,'resolved')
        put({[file]:edit.replace(py?'return True':'return true',py?'return False':'return false')})
        assert.deepEqual((await run('sync')).stale,[caller])
        assert.equal((await inspect(caller)).resolution.staleReason,'business-evidence-changed')
      }
    })
  })
}

test('a relay on another branch keeps its input gap while isolating its guard from the selected caller',async()=>{
  const id=name=>api+'#'+name
  const source=`import {tag} from './helper'
export function Deliver(){ Relay(Save) }
export function Relay(cb){ cb() }
export function Save(){}
export function Drop(){}
function Forward(cb){ if(tag()) Relay(cb) }
export function Sibling(input){ Forward(Drop); Forward(input) }`
  const relay={...declaration,id:'relay',from:id('Relay'),complete:false,target:id('Save'),evidence:[id('Relay')]}
  await workspace({...route,[api]:source,...declared(declaration,relay)},async({run,put,inspect})=>{
    const {items}=await run('bindings preview')
    const [caller,helper]=items.map(i=>i.uncertaintyId)
    await run('bindings import')
    const {flow}=(await inspect(helper)).evidence
    assert.deepEqual(flow.argumentOrigins,[id('Deliver'),id('Forward'),id('Sibling')])
    assert.deepEqual(flow.targets,[id('Drop'),id('Save')])
    assert(flow.unboundInputs)
    put({[leaf]:change})
    const edit=await run('sync')
    assert.deepEqual(edit.stale,[helper])
    assert.equal((await inspect(helper)).resolution.staleReason,'business-evidence-changed')
    assert.equal(edit.factsSha,(await run('sync',{full:true})).factsSha)
    assert.equal((await inspect(caller)).status,'resolved')
    put({[api]:source.replace('Drop(){}','Drop(){ return 1 }')})
    assert.deepEqual((await run('sync')).stale,[caller])
  })
})

test('a different reviewed edge never enters the static dependency closure',()=>
  workspace({...route,[api]:'export function Deliver(next:any){return next()}',
    ...declared(declaration,{...declaration,id:'second',from:deliver,expression:'next()',target:'src/helper.ts#tag',
      evidence:[deliver]})},async({run,put,inspect})=>{
    const {items} = await run('bindings preview')
    const [first,second] = items.map(i=>i.uncertaintyId)
    await run('bindings import')
    put({[leaf]:change})
    assert.deepEqual((await run('sync')).stale,[second])
    assert.equal((await inspect(first)).status,'resolved')
    assert.equal((await inspect(second)).status,'stale')
  }))

test('dynamic guards bind all static candidates, including implementations beyond the preview',async()=>{
  const guard = 'src/guard.ts'
  for (const count of [1,22]) {
    const extras = Array.from({length:count-1},(_,i)=>'export function fn'+i+'(){}').join('\n')
    const target = "import {name} from './leaf';\n"+extras+"\nexport function tag(){return name()}"
    await workspace({...route,[api]:'export function Deliver(){}','src/helper.ts':target,
      [guard]:"import * as helper from './helper'; export function allowed(key:any){return helper[key]()}",
      ...declared({...declaration,evidence:[count===1 ? guard+'#allowed' : guard]})},async({run,put})=>{
      const {change:{imported}} = await run('bindings import')
      const {facts} = await run('facts')
      const check = facts.uncertainties.find(u=>u.enclosing===guard+'#allowed')
      assert.equal(check.evidence.flow,undefined)
      assert.equal(check.evidence.candidates.length,Math.min(count,16))
      assert.equal(check.evidence.candidates.some(c=>c.symbolId==='src/helper.ts#tag'),count===1)
      assert(!facts.calls.some(c=>c.from===check.enclosing))
      put({[leaf]:change})
      assert.deepEqual((await run('sync')).stale,imported)
    })
  }
})

test('a missing named import follows its exact key, not search hints for neighboring exports',()=>
  workspace({...route,[api]:"import {missing} from './helper'; export function Deliver(){return missing()}",
    ...declared(declaration)},async({run,put})=>{
    const {change:{imported}} = await run('bindings import')
    const issue = (await run('facts')).facts.uncertainties.find(u=>u.enclosing===deliver)
    assert.equal(issue.evidence.missingLinkKey,'source:src/helper.ts#missing')
    assert.equal(issue.evidence.candidates[0].symbolId,'src/helper.ts#tag')
    put({[leaf]:change})
    assert.deepEqual((await run('sync')).stale,[])
    put({'src/helper.ts':route['src/helper.ts'].replace('return name()','return false')})
    assert.deepEqual((await run('sync')).stale,[])
    put({'src/helper.ts':route['src/helper.ts']+'; export function missing(){return true}'})
    assert.deepEqual((await run('sync')).stale,imported)
  }))

function resourceFixture() {
  // A declarative extension supplies resource identity, with no framework
  // heuristic for these class names or members in the analysis core.
  const type = 'src/bucket.py', root = 'src/run.py', method = 'src/client.py', bound = type+'#Bucket'
  const rule = {...declaration,from:root+'#Dispatch',target:root+'#Deliver',evidence:[root+'#Dispatch']}
  const plugin = {id:'fw-test',kind:'framework',version:'1',languages:['lang-python'],rules:[
    {match:{kind:'decl-anchor',name:'Bucket'},emit:{kind:'resource',domain:'sql',name:'$name'}},
    {match:{kind:'call-anchor',root:'Bucket',method:'put'},emit:{kind:'write',domain:'sql',name:'Bucket'}}
  ]}
  const source = {
    'plugin.json':plugin,
    [root]:'from client import write\ndef Deliver(): write()\ndef Dispatch(cb): cb()',
    [method]:'from bucket import Bucket\ndef write(): Bucket.put()',
    'src/limit.py':'def permit(): return True',
    [type]:'from limit import permit\nclass Bucket:\n    label="main"\n    def __init__(self): self.level=5\n'+
      '    def put(self=None): return permit()\n    def unrelated(): return 1\n    @property\n    def value(self): return 2'
  }
  return {type,method,bound,rule,source}
}

test('an indirect resource access tracks the declaration and selected implementation independently',async()=>{
  const {type,method,bound,rule,source} = resourceFixture()
  for (const [before,after,explicit] of [
    ['label="main"','label="copy"'],['self.level=5','self.level=6'],['return 2','return 3'],
    ['def unrelated()','def unrelated(x)'],['return permit()','return False'],['return 1','return 9',true],
    ['True','False']
  ]) await workspace({...source,...declared(explicit?{...rule,evidence:[bound]}:rule)},async({run,put})=>{
    await run('plugin install',{source:'plugin.json'})
    const {change:{imported}} = await run('bindings import')
    const {facts} = await run('facts')
    const initial = facts.symbols.find(s=>s.id===bound)
    assert(initial.declarationDigest)
    assert(facts.accesses.some(a=>a.from===method+'#write' && a.binding===bound))
    if (!explicit) {
      put({[type]:source[type].replace('return 1','return 9')})
      assert.deepEqual((await run('sync')).stale,[])
      const edited = (await run('facts')).facts.symbols.find(s=>s.id===bound)
      assert.equal(edited.declarationDigest,initial.declarationDigest)
      assert.notEqual(edited.astDigest,initial.astDigest)
    }
    const file = before==='True' ? 'src/limit.py' : type
    put({[file]:source[file].replace(before,after)})
    assert.deepEqual((await run('sync')).stale,imported,before)
  })
})

test('implicit hooks, field initializers and re-exported factories retain their dependencies',async()=>{
  const {type,method,rule,source} = resourceFixture()
  for (const scenario of ['constructor','property','initializer','reexport']) {
    const direct = source[type].replace('from limit','from barrel').replace('return permit()','return True')
    const body = scenario==='constructor' ? direct.replace('self.level=5','self.level=permit()') :
      scenario==='property' ? direct.replace('return 2','return permit()') : direct.replace('label="main"','label=permit()')
    const barrel = 'src/barrel.py', limit = 'src/limit.py'
    await workspace({...source,...declared(rule),[type]:body,
      [method]:scenario==='constructor' ? source[method].replace('Bucket.put()','Bucket().put()') : source[method],
      [barrel]:'from limit import permit as permit','src/copy.py':source[limit]},async({run,put})=>{
      await run('plugin install',{source:'plugin.json'})
      const {change:{imported}} = await run('bindings import')
      const {facts} = await run('facts')
      assert.equal(facts.exports[barrel+'#permit'],limit+'#permit')
      put(scenario==='reexport' ? {[barrel]:'from copy import permit as permit'} : {[limit]:'def permit(): return False'})
      assert.deepEqual((await run('sync')).stale,imported,scenario)
    })
  }
})

test('reading a field and executing a method on the same re-exported type bind different bodies',async()=>{
  const {type,rule,source} = resourceFixture()
  const values = 'src/values.py', declaration = 'class Values:\n    limit=1\n    def permit(): return 1'
  for (const expression of ['Values.permit()','Values.limit']) {
    const body = source[type].replace('from limit import permit','from barrel import Values')
      .replace('label="main"','label='+expression).replace('return permit()','return True')
    await workspace({...source,...declared(rule),[type]:body,[values]:declaration,
      'src/barrel.py':'from values import Values as Values'},async({run,put})=>{
      await run('plugin install',{source:'plugin.json'})
      const {change:{imported}} = await run('bindings import')
      put({[values]:declaration.replace('return 1','return 2')})
      assert.deepEqual((await run('sync')).stale,expression==='Values.limit'?[]:imported)
      if (expression==='Values.limit') {
        put({[values]:declaration.replace('limit=1','limit=2')})
        assert.deepEqual((await run('sync')).stale,imported)
      }
    })
  }
})

test('ordinary single-site decisions retain the existing one-hop semantics',()=>
  workspace(route,async({run,put,inspect})=>{
    await run('sync')
    const {id} = (await run('facts')).facts.uncertainties.find(i=>i.enclosing===dispatch)
    await run('uncertainty resolve',{id,to:deliver,rationale:'Direct target only.'})
    put({[leaf]:change})
    assert.deepEqual((await run('sync')).stale,[])
    assert.equal((await inspect(id)).status,'resolved')
  }))

test('cross-language evidence follows static ABI links, ending at the accessed resource',()=>
  workspace('polyglot/bridge',async({root,run,put})=>{
    const file = 'src/orders/trigger.py', data = 'src/ledger/data.c'
    put({[file]:'def invoke(cb): return cb(1, 2)\n',
      ...declared({...declaration,from:file+'#invoke',expression:'cb(1, 2)',target:'src/orders/checkout.py#Checkout',
        evidence:[file+'#invoke']})})
    const {change:{imported}} = await run('bindings import')
    const {facts} = await run('facts')
    assert.equal(facts.calls.filter(e=>e.via?.domain==='abi').length,3)
    assert(facts.accesses.some(e=>e.binding===data+'#Stock' && e.kind==='write'))
    put({[data]:fs.readFileSync(path.join(root,data),'utf8').replace('12','11')})
    const result = await run('sync')
    assert.deepEqual(result.stale,imported)
    assert.equal(result.factsSha,(await run('sync',{full:true})).factsSha)
  }))

test('languages with different front ends share the same lexical drift contract',async()=>{
  const programs = {
    py:'limit=1\ndef leaf(): return limit\ndef step(): return leaf()\ndef deliver(): return step()\ndef dispatch(cb): return cb()',
    go:'package service\nconst limit=1\nfunc leaf() int {return limit}\nfunc step() int {return leaf()}\n'+
      'func deliver() int {return step()}\nfunc dispatch(cb func() int) int {return cb()}',
    java:'class Run { static final int limit=1; static int leaf(){return limit;} static int step(){return leaf();}'+
      'static int deliver(){return step();} static void dispatch(Runnable cb){cb.run();} }'
  }
  for (const [extension,source] of Object.entries(programs)) {
    const file = 'src/run.'+extension, from = file+'#dispatch'
    await workspace({[file]:source},async({run,put})=>{
      await run('sync')
      const {facts} = await run('facts')
      const {id} = facts.uncertainties.find(i=>i.enclosing===from)
      assert(facts.calls.some(e=>e.from===file+'#deliver' && e.to===file+'#step'))
      put(declared({id:'callback',kind:'call',from,uncertaintyId:id,target:file+'#deliver',evidence:[from],
        rationale:'This callback relies on the selected limit.',complete:true}))
      await run('bindings import')
      put({[file]:source.replace('limit=1','limit=2')})
      assert.deepEqual((await run('sync')).stale,[id],extension)
    })
  }
})

test('PR and archive replay revalidate each side against its original graph and lexical inputs',()=>
  workspace({...route,...declared(declaration)},async({run,root,put})=>{
    const git = (...args)=>execFileSync('git',['-c','user.name=Invaria','-c','user.email=test@example.invalid',
      '-c','commit.gpgSign=false','-c','core.hooksPath=/dev/null',...args],{cwd:root,encoding:'utf8',stdio:'pipe'}).trim()
    git('init','-q')
    git('add','src',config)
    git('commit','-qm','Original')
    const base = git('rev-parse','HEAD')
    const {change:{imported:[id]}} = await run('bindings import')
    const {file} = await run('resolutions export')
    put({[leaf]:change})
    const review = async()=>(await run('pr',{base,head:'WORKTREE'})).review.resolutionsBecameStale
    assert.deepEqual((await review()).map(r=>[r.id,r.reason]),[[id,'business-evidence-changed']])
    await run('sync')
    assert.deepEqual((await review()).map(r=>r.id),[id])
    await assert.rejects(run('resolutions import'),{code:'RESOLUTION_CONFLICT'})
    const archive = fs.readFileSync(file,'utf8')
    await workspace({...route,...declared(declaration),[leaf]:change,'invaria.resolutions.json':archive},
      async({run,put})=>{
        await run('sync')
        await assert.rejects(run('resolutions import'),{code:'STALE_RESOLUTION'})
        put({[leaf]:route[leaf]})
        await run('sync')
        assert.deepEqual((await run('resolutions import')).change.imported,[id])
      })
  }))

// These replies deliberately cite no distant helper. The basis must extend
// beyond the snippets actually transmitted to model sessions.
const helpers = Object.fromEntries(Array.from({length:13},(_,i)=>['src/h'+i+'.ts',
  i===12 ? "export function h12(){return 'old'}" :
    "import {h"+(i+1)+"} from './h"+(i+1)+"'; export function h"+i+"(){return h"+(i+1)+"()}"]))
const hidden = 'src/h12.ts'
const analysts = (read)=>Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,analyze:ctx=>read(ctx,id)}]))

test('approvals and pending drafts cannot survive a hidden helper edit',async()=>{
  for (const approved of [false,true]) {
    await workspace({...helpers,[api]:"import {h0} from './h0'; export function Deliver(){return h0()}",
      [entry]:"import {Deliver} from './api'; export function Dispatch(cb:any){if(cb===Deliver) return cb()}"},
    async({run,put,inspect})=>{
      const responses = analysts(ctx=>{
        assert(!ctx.sources.some(s=>s.file===hidden))
        return {effect:'call',targets:[deliver],complete:true,evidence:[deliver],rationale:'Only the guarded target.'}
      })
      await run('sync')
      const first = await run('bindings generate',{},responses)
      assert.deepEqual(first.counts,{proposed:1})
      const {id,rule} = first.items[0]
      if (approved) {
        const {generationId,reviewDigest} = await run('bindings preview')
        await run('bindings import',{generationId,reviewDigest})
      }
      put({[hidden]:helpers[hidden].replace('old','new')})
      await assert.rejects(run('bindings preview'),{code:'STALE_PROPOSAL'})
      const update = await run('sync',{reanalyze:true},responses)
      assert.deepEqual(update.stale,approved?[id]:[])
      assert.deepEqual(update.reanalysis.counts,{proposed:1})
      assert.notEqual(update.reanalysis.items[0].rule.analysis.basisDigest,rule.analysis.basisDigest)
      assert.equal((await inspect(id)).status,approved?'stale':'pending')
      assert.equal((await run('sync',{reanalyze:true},responses)).reanalysis.total,0)
    })
  }
})

test('no-write, disputed and abstained receipts refresh once even with unchanged model inputs',async()=>{
  const plugin = {id:'fw-test',kind:'framework',version:'1',languages:['lang-ecmascript'],imports:['change'],
    rules:[{match:{kind:'call-anchor',module:'change',chain:['write']},emit:{kind:'write',domain:'sql',name:'$arg0'}}]}
  for (const status of ['no-write','abstained','disputed']) await workspace({...helpers,'plugin.json':plugin,
    [entry]:"import {write} from 'change'; import {h0} from './h0'; export function Dispatch(){write(h0())}"},
  async({run,put,inspect})=>{
    await run('plugin install',{source:'plugin.json'})
    const votes = []
    const responses = analysts((ctx,role)=>{
      votes.push(role)
      assert(!ctx.sources.some(s=>s.file===hidden))
      const positive = status==='disputed' && role==='proposer'
      // Explicitly disagree by effect. This is an artificial protocol test.
      return {effect:positive?'call':status==='abstained'?'unknown':'no-write',
        targets:positive?[dispatch]:[],evidence:[dispatch],complete:false,rationale:'Check the selector.'}
    })
    const first = await run('bindings generate',{},responses)
    assert.deepEqual(first.counts,{[status]:1})
    const id = first.items[0].id
    const latest = async()=>(await run('bindings reviews',{id})).items[0]
    const initial = await latest()
    put({[hidden]:helpers[hidden].replace('old','new')})
    const {reanalysis} = await run('sync',{reanalyze:true},responses)
    assert.deepEqual(reanalysis.counts,{[status]:1})
    assert.equal(reanalysis.written,false)
    const next = await latest()
    assert.equal(next.inputDigest,initial.inputDigest)
    assert.notEqual(next.basisDigest,initial.basisDigest)
    assert.equal((await inspect(id)).status,'pending')
    assert.equal((await run('sync',{reanalyze:true},responses)).reanalysis.total,0)
    assert.equal(votes.length,4)
  })
})

test('deep cycles are stack safe, deterministic and shared across overlapping reviews',()=>{
  const facts = emptyFacts('default')
  const count = 12000, file = 'src/generated.ts', id = i=>file+'#n'+i
  for (let i=0; i<count; i++) {
    facts.symbols.push({id:id(i),file,kind:'function',astDigest:String(i)})
    facts.calls.push({from:id(i),to:id(i===count-1 ? count-50 : i+1)})
  }
  let lookups = 0
  const lookup = ()=>{ lookups++ }
  function makeReader() {
    const read = downstreamEvidence(facts,lookup,dependencyDigests(facts,lookup),new Map())
    return start=>read(new Set([id(start)]),[])
  }
  const read = makeReader(), first = read(0)
  const once = lookups
  for (let i=1; i<count; i++) read(i)
  assert.equal(lookups,once)
  assert(once<=count*2)
  const reverse = makeReader()
  reverse(count-1)
  assert.deepEqual(reverse(0),first)
  facts.symbols.at(-1).astDigest = 'edited'
  assert.notDeepEqual(makeReader()(0),first)
})
