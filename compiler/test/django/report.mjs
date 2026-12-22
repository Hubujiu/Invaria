import assert from 'node:assert/strict'
import fs from 'node:fs'
import { singleFile } from '../../web/embed.mjs'
import { strictJSON } from '../../core/util.mjs'
import { cohorts, currentVotes, frozenVotes, promptReplay, referenceRows, scoreHoldout } from '../validate-django-holdout.mjs'
import { forecast, forecastChains, recordedItems } from '../write-evaluation.mjs'
import { secondOpinion } from '../django-reference.mjs'

const asset = file=>fs.readFileSync(new URL(file,import.meta.url),'utf8')

// Load the labels only after reconstructing each prediction from the
// static decisions and the independent votes. Share labels across reruns.
export function reviewData() {
  const reports = {}, references = {}
  function include(name,suffix='',answers=frozenVotes(name)) {
    const {prefix,chain} = cohorts[name]
    const report = strictJSON(asset('../../../docs/gate/evidence/django-'+(chain?name:prefix)+suffix+'.json'))
    const {baseline,runs,statusById,predictionsDigest} = report
    const votes = recordedItems(answers,statusById)
    const result = (chain?forecastChains:forecast)(baseline,votes)
    assert.equal(result.predictionsDigest,predictionsDigest)
    assert.equal(result.votesDigest,report.votesDigest)
    const {scores,reviewSha} = scoreHoldout(baseline,result.outputs,name)
    assert.equal(reviewSha,report.reviewSha)
    assert.deepEqual(scores,report.scores)
    references[prefix] ??= Object.fromEntries(referenceRows(name).map(row=>[row.id,row]))
    reports[name+suffix] = {prefix,runs,predictionsDigest,baseline,votes:Object.fromEntries(votes.map(v=>[v.id,v])),
      predictions:result.outputs.consensusTriage}
  }
  for (const name of Object.keys(cohorts)) include(name)
  for (const name of ['accounts','final','chain','framework']) include(name,'-bound',currentVotes(name))
  include('chain','-prompt',promptReplay().answers)
  const second = secondOpinion().map(({file,line,column,end,method,...label})=>[file+':'+line+':'+column+'-'+end+'#'+method,label])
  assert.deepEqual(second.map(([id])=>id).sort(),Object.keys(references.history).sort())
  return {reports,references,second:Object.fromEntries(second)}
}

export function reviewPage(data=reviewData()) {
  const css = ['../../web/map.css','../../eval/dashboard.css','report.css'].map(asset).join('\n')
  const script = ['../../web/dom.js','report.js'].map(asset).join('\n')
  return singleFile('Invaria · Django 写入复核',data,css,"(()=>{\n'use strict'\n"+script+'\n})()')
}

if (import.meta.main) process.stdout.write(reviewPage())
