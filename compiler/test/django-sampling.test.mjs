import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { digest } from '../core/util.mjs'
import { fixture } from './helpers.mjs'
import { observations, selectSites, sitesDigest } from './validate-django-holdout.mjs'
import { summarize } from './write-evaluation.mjs'
import { scoreReferences } from './write-score.mjs'

const file = 'src/service.py'
const models = 'src/models.py'
const repeated = '    return ("🐍", Entry.objects.filter(label="🐍").filter(active=True))'
const code = `from models import Entry
def same_line():
${repeated}
def nested():
    return (Entry.objects.filter(parent=Entry.objects.get(pk=1))
            .filter(active=True))
`

test('The holdout matches only the outer member of a repeated chain and keeps argument calls separate',async()=>{
  const files = {[file]:code,[models]:'from django.db import models\nclass Entry(models.Model): pass\n'}
  const sites = selectSites(files)
  const start = repeated.indexOf('Entry')+1, outer = repeated.lastIndexOf('filter')+1
  const coordinates = [
    {file,line:3,column:start,end:3,method:'filter'},
    {file,line:5,column:13,end:6,method:'filter'},
    {file,line:5,column:41,end:5,method:'get'}
  ]
  assert.equal(sitesDigest(sites),digest(coordinates))
  assert.deepEqual(sites.map(s=>s.memberSite),[
    {file,line:3,column:outer,end:3},{file,line:6,column:14,end:6},{file,line:5,column:55,end:5}
  ])
  await fixture(files,async root=>{
    await bus.dispatch('sync',{src:'src'},{root})
    const {facts} = await bus.dispatch('facts',{},{root})
    const [site] = sites, id = file+':3:'+start+'-3#filter'
    const same = facts.anchors.filter(a=>a.kind==='call-anchor' && a.file===file && a.line===3)
    assert.equal(same.length,2)
    const terminal = same.find(a=>a.memberSite.column===outer)
    assert(terminal)
    assert.deepEqual(observations(sites,facts),[
      {id,effect:'query'},{id:file+':5:13-6#filter',effect:'query'},{id:file+':5:41-5#get',effect:'read'}
    ])
    const innerOnly = facts.anchors.filter(a=>a!==terminal)
    assert.deepEqual(observations([site],{...facts,anchors:innerOnly}),[{id,effect:'unknown',missing:true}])
    assert.throws(()=>observations([site],{...facts,anchors:[...facts.anchors,terminal]}),/Ambiguous call/)
  })
})

test('A third module replacing a manager keeps the outer call pending in the holdout',async()=>{
  const expression = 'Entry.objects.filter(a=True).filter(b=True)'
  const files = {
    [file]:'from models import Entry\ndef example():\n    return '+expression+'\n',
    [models]:'from django.db import models\nclass Entry(models.Model): pass\n',
    'src/patch.py':'from models import Entry\nEntry.objects = replacement()\n'
  }
  await fixture(files,async root=>{
    await bus.dispatch('sync',{src:'src'},{root})
    const {facts} = await bus.dispatch('facts',{},{root})
    const issues = facts.uncertainties.filter(u=>u.plugin==='fw-django-orm')
    assert.equal(issues.length,2)
    const pending = issues.find(u=>u.reason.expression===expression)
    assert.equal(pending.subject.effectBound,'may-write')
    assert.deepEqual(observations(selectSites(files),facts),[
      {id:file+':3:12-3#filter',effect:'unknown',issueId:pending.id}
    ])
  })
})

test('A reference must name a unique site, a supported effect and a consistent set of write targets',()=>{
  const ok = {id:'site',effect:'write',writeTargets:['A']}
  assert.throws(()=>scoreReferences([ok,ok],[]),/Duplicate reference/)
  for (const patch of [
    {id:' '},{id:42},{effect:'writ'},{effect:'__proto__'},{effect:'unknown'},{effect:'no-write'},
    {writeTargets:[]},{writeTargets:[' ']},{writeTargets:['A','A']},{writeTargets:null},
    {targetsComplete:0},{effect:'query',writeTargets:[],targetsComplete:false}
  ]) assert.throws(()=>scoreReferences([{...ok,...patch}],[]),JSON.stringify(patch))
  const cache = {id:'cache',effect:'no-write',writeTargets:[]}
  const unverified = {id:'unverified',effect:'unknown',writeTargets:[]}
  const score = scoreReferences([cache,unverified],[{id:'cache',effect:'query'},{...ok,id:'unverified'}])
  assert.deepEqual(score.reference,{write:0,nonWrite:1,unknown:1})
  assert.equal(score.decisions.tn,1)
  assert.equal(score.decisions.fp,0)
  assert.equal(score.targets.fp,0)
  assert.throws(()=>summarize([{...cache,writeTargets:['A']}],rows=>scoreReferences([cache],rows)),
    /Only positive decisions/)
})

test('A known write with open targets stays in the abstention list even if no target is known',()=>{
  const open = {effect:'conditional-write',writeTargets:[],targetsComplete:false}
  const sites = [
    {...open,id:'abstained'},{...open,id:'missing'},{...open,id:'missed'},
    {id:'negative',effect:'no-write',writeTargets:[]},
    {id:'detected',effect:'write',writeTargets:['Model']}
  ]
  const result = summarize([
    {id:'abstained',effect:'unknown'},{id:'missed',effect:'no-write'},
    {id:'detected',effect:'write',writeTargets:['Model']}
  ],rows=>scoreReferences(sites,rows))
  assert.deepEqual(result.abstainedWrites,['abstained','missing'])
  assert.deepEqual(result.falseNegatives,['missed'])
  assert.equal(result.decisions.abstainedWrites,2)
  assert.equal(result.decisions.abstainedNonWrites,1)
  assert.equal(result.decisions.recall,1/2)
  assert.equal(result.decisions.overallRecall,1/4)
  assert.equal(result.targets.abstained,0)
  assert.equal(result.targets.overallRecall,1)
})
