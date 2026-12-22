import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { hash, strictJSON } from '../core/util.mjs'
import { checkCitations, secondOpinion } from './django-reference.mjs'
import { cohorts, currentVotes, frozenVotes, predict, promptReplay, scoreHoldout, sitesDigest } from './validate-django-holdout.mjs'
import { aggregateChain, forecast, forecastChains, operations, recordedItems, updateVotes } from './write-evaluation.mjs'

const read = name=>fs.readFileSync(new URL(name,import.meta.url),'utf8')
const archive = name=>read('../../docs/gate/evidence/django-'+name+'.json')
// Freeze the actual misses and unreported resources too. Low coverage
// cannot turn into a passing claim by shrinking an archive's denominator.
const rounds = [
  // cohort, first, missing calls, TP/TN/FP/FN/abstained writes/other abstentions,
  // target TP/FP/FN/abstained/exact/incomplete, immutable first report (if any)
  ['accounts',true,12,[4,39,0,0,1,14],[4,0,0,3,1,3],'a17b4b4afbdf3edcaccc0307b4f407ae10ff0c06c64dcd76ee7e531712344748'],
  ['accounts',false,3,[5,50,0,0,0,3],[7,1,0,0,1,4]],
  ['files',true,58,[1,5,0,0,13,45],[1,0,0,14,0,1],'519a28a8baa1ea9588b3e8a526ad1ee6c6a7b5061f405dc615d83f23337a39b7'],
  ['files',false,31,[6,18,0,0,8,32],[6,0,0,9,1,5]],
  ['final',false,80,[4,2,0,1,28,52],[4,0,1,81,1,3]],
  ['chain',false,80,[4,2,0,1,28,52],[4,0,1,81,1,3]],
  ['framework',false,61,[11,15,0,0,22,39],[14,0,0,72,7,4]],
  ['history',false,16,[8,3,0,0,13,4],[8,0,0,19,1,7]],
  ['history-models',false,10,[14,3,0,0,7,4],[14,0,6,7,1,7]]
]

for (const [cohort,first,missing,decisions,targets,sha] of rounds)
  test('Reconstruct the '+(first?'initial ':'')+cohort+' predictions without consulting the reference',()=>{
    const {prefix,projects,count,answerSha,updatesSha,chain,framework} = cohorts[cohort]
    const raw = archive((chain?cohort:prefix)+(first?'-first':''))
    if (sha) assert.equal(hash(raw),sha)
    const r = strictJSON(raw), {runs,baseline} = r
    assert.equal(r.mode,'replay')
    assert.equal(r.answerSha,answerSha)
    assert.equal(r.updatesSha,first?undefined:updatesSha)
    assert.equal(baseline.length,count)
    assert.equal(new Set(baseline.map(s=>s.id)).size,count)
    assert.equal(baseline.filter(s=>s.missing).length,missing)
    assert.deepEqual(baseline.filter(s=>s.missing).map(s=>s.id),runs.flatMap(run=>run.missing))
    const members = baseline.flatMap(operations)
    if (chain) {
      assert.equal(r.scope,'chain')
      assert.deepEqual(r.framework,framework)
      assert.equal(members.length,runs.reduce((n,run)=>n+run.members,0))
      assert.equal(members.filter(m=>m.missing).length,runs.reduce((n,run)=>n+run.unmatchedMembers,0))
    }
    assert(members.every(row=>row.effect!=='unknown' || !!row.issueId!==!!row.missing))
    const answers = frozenVotes(cohort,first)
    assert.equal(answers.length,r.verifiedContexts)
    assert.deepEqual(answers.map(v=>v.id).sort(),members.flatMap(s=>s.issueId ?? []).sort())
    // The first account run predates the per-site status column. Both
    // votes agreed and no one claimed completeness in this round.
    const status = r.statusById ?? Object.fromEntries(answers.map(a=>{
      assert(first && cohort==='accounts' && !a.proposer.complete && !a.reviewer.complete)
      assert.equal(a.proposer.effect,a.reviewer.effect)
      return [a.id,{unknown:'abstained','no-write':'no-write',write:'partial'}[a.proposer.effect]]
    }))
    const result = (chain?forecastChains:forecast)(baseline,recordedItems(answers,status))
    assert.equal(result.votesDigest,r.votesDigest)
    assert.equal(result.predictionsDigest,r.predictionsDigest)
    assert.deepEqual(result.results,r.results)
    assert(!result.outputs.accepted)

    const refs = strictJSON(read('./django/'+prefix+'-review.json'))
    assert.equal(runs.length,projects.length)
    for (const [i,project] of projects.entries()) {
      const run = runs[i]
      for (const [k,v] of Object.entries(project)) assert.equal(run[k],v)
      const rows = refs.filter(s=>s.file.startsWith(run.directory+'/'))
      assert.equal(rows.length,run.sites)
      assert(rows.every(s=>s.reason && s.evidence?.length))
      assert.equal(sitesDigest(rows.map(({file,line,column,end,method})=>({file,line,column,end,method}))),run.sitesSha)
    }
    const {scores,reference,reviewSha} = scoreHoldout(baseline,result.outputs,cohort)
    assert.deepEqual({scores,reference,reviewSha},{scores:r.scores,reference:r.reference,reviewSha:r.reviewSha})
    const {decisions:d,targets:t} = scores.consensusTriage
    assert.deepEqual([d.tp,d.tn,d.fp,d.fn,d.abstainedWrites,d.abstainedNonWrites],decisions)
    assert.deepEqual([t.tp,t.fp,t.fn,t.abstained,t.exact,t.incomplete],targets)
    assert.equal(d.tp+d.tn+d.fp+d.fn+d.abstained+reference.unknown,count)
    assert.equal(t.unverified,0)
    assert.throws(()=>scoreHoldout(baseline.slice(1),result.outputs,cohort))
  })

test('A bound manager displaces a homonym without erasing the first prediction or changing the sample',()=>{
  const inputs = new Set()
  for (const name of ['accounts','final','chain','framework']) {
    const {prefix,chain} = cohorts[name], base = chain ? name : prefix
    const prior = strictJSON(archive(base)), r = strictJSON(archive(base+'-bound'))
    assert.equal(r.boundSha,hash(read('./django/bound-answers.json')))
    assert.equal(r.reviewSha,prior.reviewSha)
    assert.deepEqual(r.baseline,prior.baseline)
    assert.deepEqual(r.runs.map(({results,...row})=>row),prior.runs.map(({results,...row})=>row))
    const before = frozenVotes(name), votes = currentVotes(name)
    assert.equal(r.verifiedContexts,votes.length)
    assert.deepEqual(votes.map(v=>v.id),before.map(v=>v.id))
    const changed = votes.filter((v,i)=>v.contextDigest!==before[i].contextDigest)
    assert.equal(changed.length,name==='framework'?5:1)
    for (const v of changed) inputs.add(v.contextDigest)
    const result = (chain?forecastChains:forecast)(r.baseline,recordedItems(votes,r.statusById))
    assert.equal(result.predictionsDigest,r.predictionsDigest)
    assert.equal(result.votesDigest,r.votesDigest)
    assert.notEqual(r.votesDigest,prior.votesDigest)
    assert.deepEqual(result.results,r.results)
    assert.deepEqual(scoreHoldout(r.baseline,result.outputs,name).scores,r.scores)
    if (name!=='framework') assert.deepEqual(r.scores,prior.scores)
    else {
      assert.deepEqual(r.scores.consensusTriage.decisions,prior.scores.consensusTriage.decisions)
      const {targets} = r.scores.consensusTriage
      assert.deepEqual([targets.tp,targets.fp,targets.fn,targets.abstained,targets.exact,targets.incomplete],[14,0,0,72,3,8])
      assert.deepEqual(r.results,{proposed:2,'no-write':3,partial:8})
    }
  }
  assert.equal(inputs.size,7)
})

test('Adding missing model inputs recovers direct writes but misses the generated history models',()=>{
  const before = strictJSON(archive('history')), after = strictJSON(archive('history-models'))
  assert.deepEqual(after.models,cohorts['history-models'].models)
  assert.equal(after.votesDigest,before.votesDigest)
  assert.equal(after.verifiedContexts,11)
  assert.deepEqual(after.statusById,before.statusById)
  assert.deepEqual(after.runs.map(r=>r.sitesSha),before.runs.map(r=>r.sitesSha))
  assert.deepEqual(after.baseline.flatMap(operations).map(m=>m.id),before.baseline.flatMap(operations).map(m=>m.id))
  assert.equal(after.baseline.flatMap(operations).filter(m=>m.missing).length,12)
  const report = after.scores.consensusTriage
  assert.equal(report.targets.wrong,6)
  assert.deepEqual(report.targetErrors.map(e=>e.missing.map(s=>s.split('#')[1])),[
    ['HistoricalPoll'],['HistoricalChoice'],['HistoricalPoll'],['HistoricalChoice'],['HistoricalVoter'],['HistoricalUUIDRegisterModel']])
  assert.deepEqual(report.abstainedWrites.filter(id=>id.includes('/registry_tests/')),
    ['simple_history/registry_tests/tests.py:54:16-54#create','simple_history/registry_tests/tests.py:66:16-66#create'])
})

test('Missing model sources stay in each cohort denominator, separately from unknown calls',()=>{
  const scope = strictJSON(archive('target-scope'))
  assert.deepEqual(scope.map(r=>[r.cohort,r.known,r.missing]),[
    ['accounts',7,0],['files',15,6],['final',86,28],['chain',86,28],['framework',86,0],
    ['history',27,16],['history-models',27,0]])
  for (const {cohort,projects} of scope) {
    const {count,prefix,framework,models} = cohorts[cohort]
    const labels = strictJSON(read('./django/'+prefix+'-review.json'))
    assert.equal(projects.reduce((sum,p)=>sum+p.sites,0),count)
    for (const p of projects) {
      const {directory} = cohorts[cohort].projects.find(project=>project.name===p.project)
      const rows = labels.filter(row=>row.file.startsWith(directory+'/'))
      assert.equal(p.sites,rows.length)
      const paths = rows.flatMap(r=>r.writeTargets).map(id=>id.split('#')[0])
      assert.equal(p.known,paths.length)
      assert.equal(Object.values(p.byFile).reduce((sum,n)=>sum+n,0),p.missing)
      for (const [file,n] of Object.entries(p.byFile)) {
        assert.equal(paths.filter(path=>path===file).length,n)
        assert(!framework?.files.includes(file) && !models?.files.includes(file))
      }
    }
  }
})

test('Keep cross-project false negatives and extra targets separately attributable',()=>{
  const result = name=>strictJSON(archive(name)).scores.consensusTriage
  const accounts = result('holdout')
  assert.deepEqual(accounts.falsePositives,[])
  assert.deepEqual(accounts.targetErrors.map(e=>e.extra),[['allauth/account/models.py#EmailConfirmation']])
  const final = result('final')
  assert.deepEqual(final.falseNegatives,['auditlog/mixins.py:142:13-144#order_by'])
  assert.equal(final.decisions.overallRecall,4/33)
  assert.equal(final.targets.overallRecall,4/86)
  assert.equal(final.abstainedWrites.length,28)
  assert.equal(strictJSON(archive('final')).predictionsDigest,'96671441dc2737c4792754df29d254badbb828ff6aa461d0cf9b964d0205d4aa')
})

test('Django source and the entire receiver chain affect different parts of the prediction',()=>{
  const plain = strictJSON(archive('final')), chain = strictJSON(archive('chain')), augmented = strictJSON(archive('framework'))
  assert.equal(augmented.chainSha,chain.updatesSha)
  for (const result of [chain,augmented]) {
    assert.deepEqual(result.baseline.map(r=>r.id),plain.baseline.map(r=>r.id))
    assert.equal(result.reviewSha,plain.reviewSha)
    assert.equal(result.baseline.flatMap(operations).length,108)
  }
  const [miss] = plain.scores.consensusTriage.falseNegatives
  assert.deepEqual(chain.scores.consensusTriage.falseNegatives,[miss])
  assert.deepEqual(augmented.scores.consensusTriage.falseNegatives,[])
  const site = augmented.baseline.find(r=>r.id===miss)
  assert.deepEqual(operations(site).map(o=>augmented.statusById[o.issueId]),['partial','no-write','no-write'])
  const items = recordedItems(frozenVotes('framework'),augmented.statusById)
  const {outputs} = forecastChains(augmented.baseline,items)
  assert.deepEqual(outputs.consensusTriage.find(r=>r.id===miss),{id:miss,effect:'write',
    writeTargets:['django/contrib/contenttypes/models.py#ContentType'],targetsComplete:false})
  assert.equal(outputs.consensusTriage.filter(r=>r.effect==='unknown').length,61)
})

test('A missing target stays uncovered even if revised instructions turn a false negative into abstention',async()=>{
  const prior = strictJSON(archive('chain-bound')), report = strictJSON(archive('chain-prompt'))
  const {answers,protocolDigest} = promptReplay()
  assert.equal(report.answerSha,hash(read('./django/chain-prompt-answers.json')))
  assert.equal(report.protocolDigest,protocolDigest)
  assert.equal(report.verifiedContexts,6)
  assert.deepEqual(report.baseline,prior.baseline)
  const staticRuns = r=>r.runs.map(({results,...rest})=>rest)
  assert.deepEqual(staticRuns(report),staticRuns(prior))
  const result = forecastChains(report.baseline,recordedItems(answers,report.statusById))
  assert.equal(report.predictionsDigest,result.predictionsDigest)
  assert.equal(report.votesDigest,result.votesDigest)
  assert.deepEqual(report.results,result.results)
  assert.deepEqual(report.scores,scoreHoldout(report.baseline,result.outputs,'chain').scores)
  const [miss] = prior.scores.consensusTriage.falseNegatives
  const issue = report.baseline.find(r=>r.id===miss).prefixes[0].issueId
  assert.equal(prior.statusById[issue],'no-write')
  assert.deepEqual(report.statusById,{...prior.statusById,[issue]:'abstained'})
  const score = report.scores.consensusTriage
  assert(score.abstainedWrites.includes(miss))
  assert.deepEqual(score.falseNegatives,[])
  assert.deepEqual([score.decisions.tp,score.decisions.tn,score.decisions.fp,score.decisions.abstained,
    score.decisions.abstainedWrites,score.targets.tp,score.targets.abstained],[4,2,0,81,29,4,82])
  await assert.rejects(predict(null,'framework',false,true),/--prompt-replay/)
  await assert.rejects(predict(null,'chain',true,true),/--prompt-replay/)
})

test('Every chain step matters, including an unknown prefix and a write followed by a query',()=>{
  const write = {effect:'write',writeTargets:['B']}, query = {effect:'query'}, missing = {effect:'unknown'}
  const score = (...steps)=>aggregateChain('call',steps)
  assert.deepEqual(score(missing,query),{id:'call',effect:'unknown'})
  assert.deepEqual(score(query,{effect:'no-write'}),{id:'call',effect:'no-write'})
  assert.deepEqual(score(write,missing),{id:'call',effect:'write',writeTargets:['B'],targetsComplete:false})
  assert.deepEqual(score(write,{effect:'write',writeTargets:['A','B']},query),
    {id:'call',effect:'write',writeTargets:['A','B'],targetsComplete:true})
  assert(!score({...write,targetsComplete:false},query).targetsComplete)
  assert.throws(()=>score())
  assert.throws(()=>score({effect:'typo'}))
})

test('Both independent history reviews agree on effects but leave two runtime models open',()=>{
  const first = strictJSON(read('./django/history-review.json')), second = secondOpinion()
  const decisions = rows=>rows.map(({file,line,column,end,method,effect,targetsComplete})=>
    [file,line,column,end,method,effect,targetsComplete])
  assert.deepEqual(decisions(first),decisions(second))
  assert.equal(first.length,28)
  const differing = first.filter((r,i)=>[...r.writeTargets].sort().join()!==[...second[i].writeTargets].sort().join())
  assert.deepEqual(differing.map(s=>s.file+':'+s.line),['simple_history/manager.py:257','simple_history/models.py:736'])
  assert(differing.every(s=>!s.targetsComplete && !s.writeTargets.length))
  const r = strictJSON(archive('history'))
  assert.equal(r.predictionsDigest,'c5b36e309fca749c42203d6fd381df1a86edd196a46bee08fe682ac2ae882ca1')
  assert.equal(r.runs.reduce((n,run)=>n+run.members,0),52)
  assert.equal(r.scores.consensusTriage.abstainedWrites.filter(id=>id.includes('/registry_tests/')).length,8)
})

test('Source citations require an actual line in the pinned project and must cover the reviewed operation',()=>{
  const check = evidence=>checkCitations([{file:'a.py',line:2,evidence}],{'a.py':'first\nsecond\n'})
  check(['a.py:1-2'])
  check(['a.py:2'])
  for (const ref of ['b.py:2','a.py:3','a.py:2-1','a.py:1','a.py:0-2','a.py:2-3','invalid'])
    assert.throws(()=>check([ref]))
})

test('A new evaluation round cannot silently overwrite unchanged votes, drop IDs, or promote partial opinions',()=>{
  const [first,second] = frozenVotes('final')
  const changed = {...first,contextDigest:second.contextDigest}
  assert.throws(()=>updateVotes([first],[first]),/Repeated input/)
  assert.throws(()=>updateVotes([first],[changed,changed]))
  assert.throws(()=>updateVotes([first],[second]))
  assert.deepEqual(updateVotes([first],[changed,second],1),[changed,second])
  const [partial] = frozenVotes('accounts').filter(a=>a.proposer.effect==='write' && !a.proposer.complete)
  assert.throws(()=>recordedItems([partial],{[partial.id]:'proposed'}))
  assert.throws(()=>recordedItems([partial],{}))
})
