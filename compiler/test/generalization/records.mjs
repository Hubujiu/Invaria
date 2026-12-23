// No checkout or provider is needed to verify a sealed run. A different
// prediction, descriptor, request or paired judgment is a different run.
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {digest,hash} from '../../core/util.mjs'
import {here} from './predict.mjs'
import {evidence,read,score,verifySums} from './score.mjs'

export const batches = [
  {id:'main',data:here,root:'sources',history:'first'},
  {id:'unseen',data:join(here,'unseen'),root:'unseen-sources',history:'unseen',resourcesOnly:true},
  ...['third','fourth'].map(id=>({id,data:join(here,id),root:id+'-sources',history:id,resourcesOnly:true,inventory:true}))
]
export const artifacts = ['predictions.json','metadata.json','requests.json','answers.json','analysis.json']
export const archive = join(evidence,'regression')
export const names = batches.flatMap(({id})=>artifacts.map(f=>id+'/'+f))
export const fingerprint = file=>hash(readFileSync(file))

export function round(folder,batch,withReviews=true) {
  const load = name=>read(join(folder,name+'.json'))
  const predictions = load('predictions'), metadata = load('metadata')
  const analysis = withReviews ? load('analysis') : undefined
  const receipts = withReviews && {requests:load('requests'),answers:load('answers')}
  if (withReviews) {
    assert.equal(analysis.audit?.dryRun,true)
    assert.equal(analysis.live,undefined)
  }
  const assessment = score(predictions,metadata,analysis,batch.data,!!batch.resourcesOnly,receipts)
  return {name:'开封后回归',predictions,score:assessment,...(analysis && {analysis})}
}

export function regression(folder=archive) {
  verifySums(folder,names)
  return batches.map(batch=>round(join(folder,batch.id),batch))
}

// The request index can move when an unrelated case is added. Only the
// same project, input, uncertainty, source range, protocol and context can
// reuse the same independent opinions. The production replay revalidates
// both answers against each actual context.
function key({index,...source}) { return digest(source) }
export function align(requests,prior) {
  const pairs = new Map()
  if (prior?.version===requests.version && prior.protocolDigest===requests.protocolDigest) {
    for (const {proposer,reviewer,...row} of prior.rows) {
      assert(!pairs.has(key(row)),'duplicate frozen review')
      pairs.set(key(row),{proposer,reviewer})
    }
  }
  const rows = [], missing = []
  for (const input of requests.rows) {
    const votes = pairs.get(key(input))
    if (votes?.proposer && votes?.reviewer) rows.push({...input,...votes})
    else missing.push(input.index)
  }
  const {version,protocolDigest} = requests
  // Match the collector's byte order. The paired analysis records the
  // SHA-256 of the complete answer file, including its serialization.
  return {missing,answers:{version,protocolDigest,rows,dryRun:true}}
}

export function compareArtifacts(folder,reference=archive) {
  return names.filter(name=>!existsSync(join(folder,name)) ||
    fingerprint(join(folder,name))!==fingerprint(join(reference,name)))
}
