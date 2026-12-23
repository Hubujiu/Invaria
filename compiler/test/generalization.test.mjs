import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {digest} from '../core/util.mjs'
import {binding,evaluateStorage} from './generalization/storage-score.mjs'
import {predictions} from './generalization/predict.mjs'
import {compareAnalysis,evaluationRows} from './generalization/review-score.mjs'
import {population} from './generalization/population.mjs'
import {effects} from '../model/navigation.mjs'
import {counts,outcome} from './generalization/outcomes.mjs'
import {align,archive,batches,regression} from './generalization/records.mjs'
import {evidence,frozen,frozenSecond,frozenThird,frozenFourth,read,score} from './generalization/score.mjs'

test('post-disclosure regression covers the same populations without converting a hypothesis into a proof',()=>{
  const rounds=regression()
  const projects=rounds.flatMap(r=>r.predictions.projects)
  assert.equal(new Set(projects.map(p=>p.repo)).size,39)
  assert.equal(new Set(projects.map(p=>p.lang)).size,6)
  assert.equal(projects.reduce((n,p)=>n+p.rows.length,0),707)
  assert(projects.every(p=>!p.errors.length))
  const totals = key=>rounds.reduce((n,r)=>n+r.score.summary.review[key],0)
  assert.deepEqual(['contexts','admitted','completeDrafts'].map(totals),[67,0,0])
  for (const [i,{id,history}] of batches.entries()) {
    const {review}=rounds[i].score.summary
    const requests=read(join(archive,id,'requests.json'))
    const prior=read(join(evidence,history,'answers.json'))
    const {answers,missing}=align(requests,prior)
    assert.equal(missing.length,[33,9,4,6][i])
    const fresh=read(join(archive,id,'answers.json'))
    assert.deepEqual(fresh.rows.filter(row=>!missing.includes(row.index)),answers.rows)
    assert.equal(review.live,false)
    assert.equal(review.statuses.partial+review.statuses.abstained,review.contexts)
  }
  for (const [key,yes,no,confirmed,candidate,extra] of [
    ['read',274,243,32,201,3],['write',221,270,19,161,2]
  ]) {
    const rows=rounds.map(r=>r.score.summary.byGroup.resources.metrics[key])
    const sum=field=>rows.reduce((n,r)=>n+r[field],0)
    assert.deepEqual(['total','yes','no','confirmed','candidate','missed','extra'].map(sum),
      [540,yes,no,confirmed,candidate,yes-confirmed-candidate,extra])
    assert.equal(sum('falseNegative'),0)
    assert.equal(sum('falsePositive'),0)
  }
})

test('fourth blind pass retains every entry, original parser failures and independently disputed labels',()=>{
  const {base,first}=frozenFourth()
  const {byGroup:{resources:{sites,errors,metrics:m}},review}=first.summary
  assert.equal(base.references,first.references)
  assert.deepEqual([sites,errors,first.projects.length,m.entry.confirmed],[132,5,8,132])
  const count=({total,yes,confirmed,candidate,missed,falseNegative,no,falsePositive,extra,disputed,initial,unknown})=>
    [total,yes,confirmed,candidate,missed,falseNegative,no,falsePositive,extra,disputed,initial,unknown]
  assert.deepEqual(count(m.read),[240,99,14,40,45,2,126,0,0,3,0,12])
  assert.deepEqual(count(m.write),[240,86,10,43,33,0,127,0,0,6,12,9])
  const prior=base.summary.byGroup.resources
  assert.equal(prior.errors,5)
  assert.deepEqual(count(prior.metrics.read),[240,99,14,38,47,2,126,0,0,3,0,12])
  assert.deepEqual(count(prior.metrics.write),[240,86,10,41,35,0,127,0,0,6,12,9])
  assert.deepEqual(review.statuses,{partial:7,abstained:5})
  assert.deepEqual([review.contexts,review.matching,review.differing,review.bothUnknown,review.admitted],[12,7,0,5,0])
})

test('third unseen pass keeps the two source readings and counts every erroneous complete exclusion',()=>{
  const {base,first} = frozenThird()
  const {byGroup:{resources:{sites,errors,metrics:m}},review} = first.summary
  assert.equal(base.references,first.references)
  assert.deepEqual([sites,errors,first.projects.length,m.entry.confirmed],[85,0,6,85])
  const count = ({total,yes,confirmed,candidate,missed,falseNegative,no,falsePositive,extra,disputed,initial})=>
    [total,yes,confirmed,candidate,missed,falseNegative,no,falsePositive,extra,disputed,initial]
  assert.deepEqual(count(m.read),[124,81,2,33,46,4,42,0,0,1,0])
  assert.deepEqual(count(m.write),[124,60,2,28,30,0,56,0,0,1,7])
  assert.equal(m.write.unscoredPredictions,1)
  assert.equal(base.summary.byGroup.resources.metrics.read.falseNegative,5)
  assert.deepEqual(review.statuses,{partial:6,abstained:2})
  assert.deepEqual([review.contexts,review.matching,review.differing,review.bothUnknown,review.admitted],[8,5,1,2,0])
})

test('second blind pass preserves false negatives, abstentions and unmatched baseline entries',()=>{
  const {base,first} = frozenSecond()
  assert.equal(base.references,first.references)
  assert.equal(base.summary.byGroup.resources.metrics.entry.missed,7)
  const {byGroup:{resources:{sites,errors,metrics:m}},review} = first.summary
  assert.deepEqual([sites,errors,first.projects.length,m.entry.confirmed],[89,0,6,89])
  const counts = ({yes,confirmed,candidate,missed,falseNegative,no,falsePositive,extra,disputed,initial})=>
    [yes,confirmed,candidate,missed,falseNegative,no,falsePositive,extra,disputed,initial]
  assert.deepEqual(counts(m.read),[60,5,2,53,11,48,0,0,2,0])
  assert.deepEqual(counts(m.write),[49,4,7,38,8,55,0,1,0,6])
  assert.deepEqual([m.readEndpoint.confirmed,m.writeEndpoint.confirmed],[4,4])
  assert.deepEqual([review.contexts,review.matching,review.differing,review.bothUnknown,review.admitted],[7,4,1,2,0])
})

test('frozen predictions, two independent annotation passes and the review receipts use the original denominators',()=>{
  const {base,first} = frozen()
  assert.equal(base.references,first.references)
  const {byGroup:g,review,byCohort} = first.summary
  assert.equal(first.projects.length,19)
  assert.deepEqual(Object.values(g).map(v=>v.sites),[266,23,59,53])
  assert.equal(byCohort.calibration.sites,144)
  assert.equal(byCohort.holdout.sites,122)
  const event = g.events.metrics
  assert.deepEqual([event.local.yes,event.local.confirmed,event.local.candidate,event.local.missed],[69,17,40,12])
  assert.deepEqual([event.writeTarget.yes,event.writeTarget.no,event.writeTarget.disputed,event.writeTarget.unknown],
    [89,396,19,44])
  assert.equal(event.writeTarget.extra,3)
  const routes = g.routes.metrics
  assert.deepEqual([routes.handler.confirmed,routes.wrappedEntry.missed,routes.registrationAsExecution.falsePositive],[23,3,0])
  const paths = g.delegates.metrics
  assert.deepEqual([paths.parameterPath.yes,paths.parameterPath.candidate,paths.parameterPath.no,paths.parameterPath.extra],[49,48,10,0])
  assert.deepEqual([paths.parameterTarget.total,paths.parameterTarget.no,paths.assumedInvocation.total],[55,6,20])
  const {read,write} = g.resources.metrics
  assert.deepEqual([read.yes,read.no,read.unknown,write.yes,write.no,write.unknown,write.initial],[34,27,5,26,32,5,3])
  assert.deepEqual([review.contexts,review.matching,review.bothUnknown,review.completeDrafts,review.admitted],[33,27,6,0,0])
  assert.equal(paths['reviewTarget.draft'].candidate,48)
  assert.equal(paths['reviewTarget.draft'].extra,0)
})

test('a stale descriptor, wrong input, dropped negative or mismatched issue cannot earn credit',()=>{
  const original = read(join(evidence,'first/predictions.json')), meta = read(join(evidence,'first/metadata.json'))
  for (const mutate of [
    d=>d.projects.pop(),
    d=>d.projects[0].inputs='0'.repeat(64),
    d=>d.projects.find(p=>p.group==='delegates').rows.pop(),
    d=>d.projects[0].rows[0].site=1,
    d=>d.projects[0].rows[0].issues.push('unknown')
  ]) {
    const copy = structuredClone(original)
    mutate(copy)
    assert.throws(()=>score(copy,meta),/different prediction batch|Expected values to be strictly equal/)
    assert.throws(()=>score(copy,{...meta,predictions:digest(copy)}),assert.AssertionError)
  }
  const analysis = read(join(evidence,'first/analysis.json'))
  analysis.rows[0].id = 'unc_0000000000000000'
  assert.throws(()=>score(original,meta,analysis),assert.AssertionError)
})

test('source coordinates, declaring owner and resource kind are all necessary for a file hit',()=>{
  const slot = {owner:'pkg.Store',member:'private:path',kind:'value'}
  const address = ['api.ts',5,3,'Store.private:path']
  const reference = {file:'api.ts',line:5,owner:'Store',member:'#path'}
  const evaluate = (location,overrides={},duplicate=false)=>{
    const row = {address,slot,location}
    return binding(address,'file',{declarations:[{...reference,...overrides}]},
      {declarations:duplicate?[row,row]:[row]})
  }
  assert.equal(evaluate('file'),'target')
  assert.equal(evaluate(undefined),'carrier')
  assert.equal(evaluate('directory'),'carrier')
  assert.equal(evaluate('file',{},true),'ambiguous')
  for (const change of [{owner:'Remote'},{member:'path'},{line:4},{file:'other.ts'}]) {
    assert.equal(evaluate('file',change),'outside')
  }
})

test('an unknown, an initial allocation and a disputed example cannot serve as confirmed negatives',()=>{
  const sample = [
    outcome('op',0,'initial',true,false),outcome('op',1,'unknown',false,true),
    outcome('op',2,'disputed',true,false),outcome('op',3,'no',false,true),
    outcome('op',4,'no',true,false),outcome('op',5,'yes',false,false),
    outcome('op',6,'yes',false,false,{complete:true}),outcome('op',7,'yes',true,true)
  ]
  assert.deepEqual(counts(sample).op,{total:8,yes:3,confirmed:1,candidate:0,missed:2,falseNegative:1,
    no:2,falsePositive:1,extra:1,unknown:1,disputed:1,initial:1,unscoredPredictions:3})
})

test('one resource declaration cannot earn two credits or borrow the endpoint of an open path',()=>{
  const slot = {owner:'Store',member:'dir',kind:'value'}, address = ['src/a.ts',2,3,'Store.dir::directory']
  const meta = {declarations:[{address,slot,location:'directory'}]}
  const evidence = {file:'src/a.ts',line:6,end:6,mode:'indirect'}
  const proved = {kind:'write',target:address,path:[['src/a.ts',7]]}
  const possible = {kind:'write',target:address,path:[['src/a.ts',4],['src/a.ts',6]]}
  const row = {site:0,declaration:['src/a.ts',4],confirmed:[proved],possible:[possible]}
  function check(keys) {
    const definitions = {}, locations = {}, primary = [], second = [], items = [], flags = []
    for (const resource of keys) {
      definitions[resource] = {storage:'directory'}
      locations[resource] = {declarations:[{...slot,file:address[0],line:address[1]}]}
      primary.push({site:0,resource,read:'none',readAt:[],write:'indirect',writeAt:[evidence]})
      second.push({site:0,resource,read:'no',write:'yes'})
    }
    evaluateStorage({definitions,locations,primary,second},[row],meta,items,flags)
    return {writes:items.filter(i=>i.metric==='write'),flags,totals:counts(items)}
  }
  const one = check(['a'])
  assert.deepEqual(one.writes.map(i=>[i.result,i.endpoint,i.mode]),[['confirmed',false,false]])
  assert.equal(one.totals.writeMode.candidate,1)
  assert.equal(one.totals.writeEndpoint.confirmed,0)
  const two = check(['a','b'])
  assert.equal(two.totals.write.missed,2)
  assert.equal(two.totals.write.confirmed,0)
  assert.deepEqual(two.flags.map(f=>f.type),['ambiguous'])
})

test('review scoring needs unchanged requests, paired answers and the original analysis indices',()=>{
  const data = population()
  const load = name=>read(join(evidence,'first',name+'.json'))
  const pair = {requests:load('requests'),answers:load('answers')}
  const analysis = load('analysis')
  assert(evaluationRows(analysis,data,pair))
  assert.throws(()=>evaluationRows(analysis,data),assert.AssertionError)
  for (const mutate of [
    a=>a.rows.pop(), a=>a.rows[0].contextDigest='1'.repeat(64), a=>a.rows[0].proposer.effect='call',
    a=>a.protocolDigest='0'.repeat(64), a=>a.answersSha256='0'.repeat(64),
    a=>a.rows.find(r=>r.group==='resources').id='unc_0000000000000000',
    a=>a.rows.find(r=>r.group==='resources').sites=[900], a=>a.rows.at(-1).status='failed',
    a=>a.rows.find(r=>r.draft).draft.targets[0][1]++,
    a=>a.rows.find(r=>r.draft).reviewer.targets[0][1]++,
    a=>a.audit={dryRun:true,reviewed:a.rows.length,pending:a.rows.length,admitted:1}
  ]) {
    const copy = structuredClone(analysis)
    mutate(copy)
    assert.throws(()=>evaluationRows(copy,data,pair),assert.AssertionError)
  }
  const changed = structuredClone(pair)
  changed.answers.rows[0].proposer.rationale += ' changed'
  assert.throws(()=>evaluationRows(analysis,data,changed),assert.AssertionError)
})

test('replay selects only identical independent inputs, even when requests move between pages',()=>{
  const readBatch = name=>read(join(evidence,'third',name+'.json'))
  const requests = readBatch('requests'), answers = readBatch('answers')
  assert.deepEqual(align(requests,answers),{missing:[],answers})
  assert.equal(JSON.stringify(align(requests,answers).answers),JSON.stringify(answers))
  const changed = structuredClone(requests)
  changed.rows.reverse()
  changed.rows.forEach((row,i)=>row.index=i)
  changed.rows[1].bound = 'unknown-effect'
  changed.rows[2].contextDigest = '0'.repeat(64)
  changed.rows[3].inputs = '1'.repeat(64)
  changed.rows[4].sites = [888]
  const result = align(changed,answers)
  assert.deepEqual(result.missing,[1,2,3,4])
  assert.deepEqual(result.answers.rows[0],{...answers.rows.at(-1),index:0})
  assert.equal(align({...requests,protocolDigest:'other'},answers).answers.rows.length,0)
  assert.throws(()=>align(requests,{...answers,rows:[...answers.rows,answers.rows[0]]}),assert.AssertionError)
})

test('a failed independent reading has no predictions and stays in the comparison denominator',()=>{
  const ref = {kind:'local',target:{file:'a',line:2,name:'send'}}
  const items = [], flags = [], reviewer = {effect:'call',targets:[['a',2,1,'send']]}
  const failed = {id:'u',status:'failed',sites:[0],proposer:reviewer,reviewer}
  compareAnalysis({group:'events',primary:[ref],second:[ref]},undefined,[{issues:['u']}],[failed],items,flags)
  assert.deepEqual(items.map(i=>[i.result,i.truth]),Array(3).fill(['absent','yes']))
  assert.equal(flags[0].type,'reviewFailure')
})

test('predicted calls and writes use the same exclusions and closed candidates as the effects query',()=>{
  const file = 'a.ts', at = line=>({file,line,column:1,end:line,endColumn:9})
  const symbol = (name,line,kind='function')=>({...at(line),id:file+'#'+name,name,kind})
  const owner = symbol('run',1), call = at(2), fn = symbol('send',5), state = symbol('log',7,'state')
  const facts = {files:[{file}],symbols:[owner,fn,state],resources:[],entities:[],diagnostics:[],topology:{modules:[]},
    calls:[],accesses:[{from:fn.id,...at(6),binding:state.id,kind:'write',provenance:'static'}],references:[]}
  for (const [kind,bound,count] of [['conditional-inactive','may-call',0],['dynamic-dispatch','may-escape',0],
    ['dynamic-dispatch','may-call',1],['mutable-alias','may-write',1]]) {
    const write = bound==='may-write'
    const subject = {kind:write?'access':'call',effectBound:bound}
    const evidence = {candidateSetClosed:true,candidates:[{symbolId:write?state.id:fn.id}]}
    const issue = {id:'u',site:call,enclosing:owner.id,kind,status:'pending',subject,evidence,reason:{summary:'review'}}
    const p = {...facts,uncertainties:[issue]}
    const [row] = predictions(p,[call],'',p,{})
    assert.equal(effects(p,{start:owner.id,view:'possible'}).total,count)
    assert.equal(row.candidates.length,write ? 0 : count)
    assert.equal((row.possibleWrites?.length ?? 0)+(row.possibleIndirectWrites?.length ?? 0),count)
  }
})

test('a parameter transfer cannot borrow a different call span or declaring column',()=>{
  const file = 'a.ts', via = {file,line:1,column:2,end:1,endColumn:9}
  const carrier = {file,line:3,column:4,end:4,id:'a.ts#pass',kind:'function'}
  const cb = {file,line:6,column:2,end:6,id:'a.ts#cb',name:'cb',kind:'function'}
  const site = {file,line:4,column:7,end:4,endColumn:14,slot:0,via,carrier,candidate:cb}
  const step = {...via,index:0,kind:'argument',source:cb.id,to:carrier.id}
  function predict(change,decl) {
    const flow = {role:'invoke',targets:[cb.id],steps:[{...step,...change}]}
    const u = {id:'u',site,enclosing:carrier.id,kind:'dynamic-dispatch',subject:{kind:'call',effectBound:'may-call'},
      reason:{summary:'review'},evidence:{candidates:[],flow}}
    const p = {symbols:[cb,{...carrier,...decl}],resources:[],uncertainties:[u],calls:[],accesses:[]}
    return predictions(p,[site],'',p,{})[0].passed
  }
  assert.equal(predict().length,1)
  assert.deepEqual(predict({endColumn:16}),[])
  assert.deepEqual(predict({},{column:6}),[])
})

test('consumption gains and extra hypotheses use the original denominator without changing the primary score',()=>{
  const slot={owner:'Pager',member:'pages',kind:'collection'}, address=['lib.ts',1,10,'Pager.pages']
  const metadata={declarations:[{address,slot}]}
  const definitions={table:{storage:'memory'}}
  const locations={table:{declarations:[{...slot,file:address[0],line:1}]}}
  const primary=[{site:0,resource:'table',read:'indirect',readAt:[{file:'lib.ts',line:9,mode:'indirect'}],
    write:'none',writeAt:[]}]
  const second=[{...primary[0],read:'yes',write:'no'}]
  const deferred=['read','write'].map(kind=>({kind,target:address,consumption:'sync',
    path:[['lib.ts',3,1,'consume','conditional'],['lib.ts',9,1,kind,'static']]}))
  const row={site:0,declaration:['lib.ts',2],confirmed:[],possible:[],deferred}
  const items=[]
  evaluateStorage({primary,second,definitions,locations},[row],metadata,items,[],true)
  const m=counts(items)
  assert.equal(m.read.missed,1)
  assert.equal(m.readEndpoint.missed,1)
  assert.equal(m.write.extra,0)
  assert.equal(m.readWithConsumption.candidate,1)
  assert.equal(m.readWithConsumption.confirmed,0)
  assert.equal(m.readWithConsumptionMode.candidate,1)
  assert.equal(m.writeWithConsumption.extra,1)
  for (const kind of ['read','write']) assert.equal(m[kind].total,m[kind+'WithConsumption'].total)
})
