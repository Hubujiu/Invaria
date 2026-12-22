import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { bus } from '../commands/index.mjs'
import { analysisProtocol } from '../ai/analysts.mjs'
import { gitFiles } from '../core/snapshot.mjs'
import { digest, group, hash, json, siteOf, stable, strictJSON } from '../core/util.mjs'
import { fixture } from './helpers.mjs'
import { decisionsFor, forecast, forecastChains, operations, replay, summarize, updateVotes } from './write-evaluation.mjs'
import { scoreReferences } from './write-score.mjs'

export const projects = [
  {name:'django-allauth',revision:'0770788e9dc68a65a94262e5cbf90fce8ee73c5a',directory:'allauth/account',
    sourceSha:'e7cc6a7a66a866412d9acbd59c7094315a7daffa9c0f45a6c25ac1d420919f28'},
  {name:'django-celery-beat',revision:'2a20e5a9d2233236af73a4058cb140a733bbf5d3',directory:'django_celery_beat',
    sourceSha:'70a1d0314d36f00c816b0b03c5bfc2c805a7a4f428459e1248ef31894d87cfab'}
]
export const secondProjects = [
  {name:'django-filer',revision:'6ea5d6d49563563453102938266152ec2ab3e463',directory:'filer',
    sourceSha:'1f9bd00a5b24239a7d808fb3027ca0cd91611734cdc4e1fde541f2aa82d8f87e'},
  {name:'django-taggit',revision:'4e5f7de6922eb859aa94c0ee10d468af1fcd14df',directory:'taggit',
    sourceSha:'bc029bd7f547e370059045e16e85332e651f81c262fec5f653bae2788bb015db'}
]
export const finalProjects = [
  {name:'django-guardian',revision:'4120d00c28c1b6d3bacb988f6db86bacf91ed0f1',directory:'guardian',
    sourceSha:'582c4883f608f0e23a5aa038cc1159a936b4a4e7bab34ff627a138868afcedf9'},
  {name:'django-auditlog',revision:'d87b92923ee253317a6ff81b9b3a5cd4bb6e47a8',directory:'auditlog',
    sourceSha:'f17c5612f20c78e6ce0cb3c35dd789fa19123789d0e84a4bdc0cb0d93e7a3bde'}
]
const historyProjects = [
  {name:'django-reversion',revision:'206ba33f0132bd6810b5ebc2468c23545ddd9f66',directory:'reversion',
    sourceSha:'fbd6218d4b6741d6cfc4f76993050a4efdd9b6d3658a5fba942e27f8620a7799'},
  {name:'django-simple-history',revision:'6afee6dc7f23a45e4f1198bb908dd5659ae1a7a3',directory:'simple_history',
    sourceSha:'ed951f040fc1d094853b189da5e234ae442405e33f587bf2d90051e22cb52578'}
]
const source = file => new URL('./django/'+file,import.meta.url)
const key = ({file,line,column,end,method})=>file+':'+line+':'+column+'-'+end+'#'+method
const counts = (rows,by)=>Object.fromEntries([...group(rows,by)].map(([k,v])=>[k,v.length]))

export function selectSites(files,prefixes=false) {
  return JSON.parse(execFileSync('python3',['-I','-B',fileURLToPath(source('holdout-sites.py')),...(prefixes?['--prefixes']:[])],
    {input:JSON.stringify(files),encoding:'utf8'}))
}

// The member coordinate disambiguates the match against the analyzer. Keep
// the original independent sample IDs and their archived digest unchanged.
export const sitesDigest = sites=>digest(sites.map(({memberSite,prefixes,...site})=>site))

// Start from an independently enumerated call chain, never from the set
// of alerts. A completely unrecognised receiver remains in the denominator.
export function observations(sites,facts) {
  const calls = new Set(facts.anchors.filter(a=>a.kind==='call-anchor').map(a=>a.id))
  const decisions = group(decisionsFor(facts).filter(d=>calls.has(d.anchorId)),d=>key({...d.site,method:d.method}))
  function observation(site) {
    const id = key(site)
    assert(site.memberSite,'Missing outer member position '+id)
    const matches = (decisions.get(id) ?? []).filter(d=>stable(d.memberSite)===stable(site.memberSite))
    if (!matches.length) return {id,effect:'unknown',missing:true}
    assert.equal(matches.length,1,'Ambiguous call '+id)
    const [d] = matches
    if (d.kind==='lazy') return {id,effect:d.reason==='row-lock-option'?'lock':'query'}
    if (d.kind==='read' || d.kind==='write') {
      const edges = facts.accesses.filter(a=>a.provenance==='static' && a.binding===d.target && a.from===d.enclosing &&
        a.method===d.method && a.kind===d.kind && stable(siteOf(a))===stable(d.memberSite))
      assert.equal(edges.length,1,'Missing static evidence '+id)
      return {id,effect:d.kind,...(d.kind==='write' && {writeTargets:[d.target]})}
    }
    assert.equal(d.kind,'uncertain',id)
    const pending = facts.uncertainties.filter(u=>u.plugin==='fw-django-orm' && !u.subject.evaluation &&
      u.subject.effectBound==='may-write' && u.subject.targetSymbol===d.target && u.enclosing===d.enclosing &&
      stable(d.site)===stable(u.site) && u.reason.expression===d.expression)
    assert.equal(pending.length,1,'Missing or ambiguous review '+id)
    return {id,effect:'unknown',issueId:pending[0].id}
  }
  return sites.map(site=>{
    const row = observation(site)
    if (site.prefixes?.length) row.prefixes = site.prefixes.map(prefix=>({...observation(prefix),memberSite:prefix.memberSite}))
    return row
  })
}

export const cohorts = {
  accounts:{prefix:'holdout',projects,count:58,additional:9,
    answerSha:'4c38dd5f72590aa1c1e11d355e78af643f8dc1eae62b534282bb861dd56cf76e',
    updatesSha:'e36cb2b2cf87942412fc38d328dce04e818d8bb06c88c732e228df13d941620a',
    reviewSha:'1ef3fc3d52d6f5b619c12d18f291f1f22a4bb4e77d57b4af678c881c258dbf87'},
  files:{prefix:'second',projects:secondProjects,count:64,additional:27,
    answerSha:'21bd76ed7eb2a49d637c3639114326aff7e5fc1c92a9f7da01e640e6051dfc89',
    updatesSha:'e301cdbe7b093bb18a817346896223e729b7e753e4dc1e31574b3540cc869fb6',
    reviewSha:'0851db7789aacf97c21b1dd01cd76202fa917de2f7b715debbf738dd1e2eb9e4'},
  final:{prefix:'final',projects:finalProjects,count:87,
    answerSha:'dca58f6bc68fead4eee460bba4875fa8d841401b5fd80732ea24b7af1fd8e8c1',
    reviewSha:'1f9b7f71d4873887dbe09e6266bf4e0164ff842f64f25b0f5a7efea7b620a356'}
}

// Two follow-ups on exactly the same held-out positions. First include
// earlier operations on each receiver. Then include two source modules
// from a separately pinned Django snapshot, using the same L2 pipeline.
const framework = {
  name:'django',version:'5.2.20',revision:'54df3f09f88092c5de84791051dbb421fce5443c',
  files:['django/contrib/auth/models.py','django/contrib/contenttypes/models.py'],
  sourceSha:'567fcf3a2b055bd5b09406ab81ae61c5fa84fe91eca5d7d66b9f784a36307901'
}
cohorts.chain = {...cohorts.final,base:'final',chain:true,additional:2,
  updatesSha:'1b25e103b4f04ca962ea8926e95472a865a725edb8dc4fddab9a8b37fb1449ae'}
cohorts.framework = {...cohorts.final,base:'chain',chain:true,additional:7,framework,
  updatesSha:'4fb857978de6e2ead6a12c0394a9efea40fad190b694a1dc2c9562fa74d29324'}
cohorts.history = {prefix:'history',projects:historyProjects,chain:true,framework,count:28,
  answerSha:'308902fc5e0ae89fa2b66f97201ccbb5aa4c12415d6ce64dcc491a9ecce4f988',reviewSha:'203c0c4d4d86817cd9022f18263ec97a309be545a7beb89dfee6a57e1bbeb5da'}
// Input sensitivity on the original 28 sites. The declarations in these
// files were excluded along with tests, even though callers in registry_tests
// were sampled. Never enumerate additional positions from support files.
cohorts['history-models'] = {...cohorts.history,models:{
  name:'django-simple-history',revision:'6afee6dc7f23a45e4f1198bb908dd5659ae1a7a3',
  files:['simple_history/tests/custom_user/models.py','simple_history/tests/models.py'],
  sourceSha:'bd8b8752dec357ca6dad1aa5c326b2adc23e02457eff1ad1d2e9c9f38c1793cb'
}}

function verified(file,expected) {
  const text = fs.readFileSync(source(file),'utf8')
  assert.equal(hash(text),expected)
  return strictJSON(text)
}

export function frozenVotes(cohort,first=false) {
  const {prefix,answerSha,updatesSha,additional,base} = cohorts[cohort]
  const original = base ? frozenVotes(base) : verified(prefix+'-answers.json',answerSha)
  if (first || !updatesSha) return original
  return updateVotes(original,verified((base?cohort:prefix)+'-updates.json',updatesSha),additional)
}

// An identified method now takes precedence over unrelated homonyms.
// Keep the earlier, independently scored rounds intact. The two versions
// of log_create have the same ID, but different inputs with Django present.
const revised = {accounts:'accounts',final:'final',chain:'final',framework:'framework'}
const boundSha = 'bbb0dcf7e7cc38f58352af710a8b5ae66d7f2cd454da78e5d01a6e53cd461d08'
export function currentVotes(cohort) {
  const votes = frozenVotes(cohort)
  const key = revised[cohort]
  return key ? updateVotes(votes,verified('bound-answers.json',boundSha)[key]) : votes
}

// One controlled repeat changed only the instructions. It has a complete
// pair of new answers for every request. Do not merge it with prior votes.
const promptSha = '5f715f0c6b77181fa1abcfcb137e0b5eca8400086ecdd50c27eaac7c11b99e91'
export function promptReplay() {
  const {answers,protocolDigest} = verified('chain-prompt-answers.json',promptSha)
  assert.equal(protocolDigest,digest(['proposer','reviewer'].map(analysisProtocol)))
  const inputs = rows=>rows.map(({id,contextDigest})=>[id,contextDigest])
  assert.deepEqual(inputs(answers),inputs(currentVotes('chain')))
  return {answers,protocolDigest}
}

function supportFiles(sources,dependency) {
  if (!dependency) return {}
  const {entries} = gitFiles(path.join(sources,dependency.name),dependency.revision,dependency.files,()=>true)
  const files = Object.fromEntries(entries.map(([file,body])=>[file,body.toString()]))
  assert.deepEqual(Object.keys(files).sort(),[...dependency.files].sort())
  assert.equal(digest(files),dependency.sourceSha)
  return files
}

// Reuse the exact input selection in the separate audit of declarations
// outside the snapshot. Never consult reference labels while sampling.
export function* projectInputs(sources,cohort) {
  const {projects,framework:support,models} = cohorts[cohort]
  const dependencies = supportFiles(sources,support)
  for (const project of projects) {
    const {name,revision,directory,sourceSha} = project
    const {entries} = gitFiles(path.join(sources,name),revision,[directory],
      f=>f.endsWith('.py') && !/\/(tests?|migrations)\//.test(f))
    const files = Object.fromEntries(entries.map(([f,b])=>[f,b.toString()]))
    assert.equal(digest(files),sourceSha,name)
    const extra = name===models?.name ? supportFiles(sources,models) : {}
    if (name===models?.name) {
      assert.equal(revision,models.revision)
      assert(Object.keys(extra).every(file=>!(file in files)))
    }
    yield {project,files,snapshot:{...files,...dependencies,...extra}}
  }
}

export async function predict(sources,cohort,live=false,repeatPrompt=false) {
  assert(Object.hasOwn(cohorts,cohort),'Unknown evaluation cohort')
  assert(!repeatPrompt || cohort==='chain' && !live,'--prompt-replay requires --cohort chain without --live')
  const {count,answerSha,updatesSha,chain,base,framework:support,models} = cohorts[cohort]
  const baseline = [], votes = [], runs = []
  const repeat = repeatPrompt && promptReplay()
  const answers = live ? [] : repeat ? repeat.answers : currentVotes(cohort)
  for (const {project,files,snapshot} of projectInputs(sources,cohort)) {
    const sites = selectSites(files,chain)
    await fixture(snapshot,async root=>{
      const run = (cmd,args={},analysts)=>bus.dispatch(cmd,args,{root,analysts})
      const first = await run('sync',{src:project.directory.split('/')[0]+(support?','+support.name:'')})
      const {facts} = await run('facts')
      assert.deepEqual(facts.parseErrors,[])
      const rows = observations(sites,facts)
      const members = rows.flatMap(operations)
      const ids = members.flatMap(s=>s.issueId ?? [])
      assert.equal(new Set(ids).size,ids.length)
      const playback = live ? undefined : replay(answers.filter(a=>ids.includes(a.id)),ids,'holdout')
      const batch = ids.length ? await run('bindings generate',{ids,limit:512,dryRun:true},playback?.analysts) :
        {items:[],counts:{}}
      playback?.verify()
      assert.deepEqual(batch.items.map(i=>i.id).sort(),[...ids].sort())
      assert.equal((await run('status')).generationId,first.generationId)
      assert(!fs.existsSync(path.join(root,'invaria.bindings.json')))
      if (!live) assert.deepEqual(batch.items.filter(i=>i.status==='failed').map(i=>[i.id,i.reason]),[])
      baseline.push(...rows)
      votes.push(...batch.items)
      runs.push({...project,files:Object.keys(files).length,sites:rows.length,sitesSha:sitesDigest(sites),factsSha:first.factsSha,
        ...(chain && {members:members.length,unmatchedMembers:members.filter(m=>m.missing).length}),
        static:counts(members,r=>r.effect),missing:rows.filter(r=>r.missing).map(r=>r.id),results:batch.counts})
    })
  }
  assert.equal(baseline.length,count)
  assert.equal(new Set(baseline.map(s=>s.id)).size,count)
  if (!live) assert.deepEqual(votes.map(v=>v.id).sort(),answers.map(v=>v.id).sort())
  const {outputs,...summary} = (chain?forecastChains:forecast)(baseline,votes)
  const results = {mode:live?'live':'replay',runs,baseline,...summary,
    ...(chain && {scope:'chain'}),...(support && {framework:support,...(!live && base && {chainSha:cohorts.chain.updatesSha})}),
    ...(models && {models}),
    ...(repeat ? {answerSha:promptSha,protocolDigest:repeat.protocolDigest} :
      !live && {answerSha,...(updatesSha && {updatesSha}),...(revised[cohort] && {boundSha})}),
    ...(!live && {verifiedContexts:votes.length})}
  return {results,outputs}
}

export function referenceRows(cohort) {
  const {prefix,reviewSha} = cohorts[cohort]
  return verified(prefix+'-review.json',reviewSha).map(row=>({...row,id:key(row)}))
}

export function scoreHoldout(baseline,outputs,cohort) {
  const {reviewSha} = cohorts[cohort], references = referenceRows(cohort)
  assert.deepEqual(references.map(row=>row.id).sort(),baseline.map(row=>row.id).sort())
  const score = rows=>scoreReferences(references,rows)
  const scores = Object.fromEntries(Object.entries(outputs).map(([name,rows])=>[name,summarize(rows,score)]))
  return {reviewSha,reference:score([]).reference,scores}
}

if (import.meta.main) {
  const {values} = parseArgs({options:{sources:{type:'string'},out:{type:'string'},live:{type:'boolean'},
    'predict-only':{type:'boolean'},'prompt-replay':{type:'boolean'},cohort:{type:'string',default:'accounts'}}})
  const {results,outputs} = await predict(values.sources ?? 'output/sources',values.cohort,values.live,values['prompt-replay'])
  const report = values['predict-only'] ? {...results,outputs} : {...results,...scoreHoldout(results.baseline,outputs,values.cohort)}
  if (values.out) fs.writeFileSync(values.out,json(report))
  process.stdout.write(json(report))
  if (results.results.failed) process.exitCode = 2
}
