// The HTML is a read-only rendering of the scored denominators. It contains
// declaration coordinates and independent reasons, not repository checkouts.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {singleFile} from '../../web/embed.mjs'
import {digest} from '../../core/util.mjs'
import {references} from './independent/verify.mjs'
import {here} from './predict.mjs'
import {evidence,frozen,frozenSecond,frozenThird,frozenFourth,read} from './score.mjs'

const asset = name=>readFileSync(join(here,name),'utf8')
export function batch(rounds,data=here,resourcesOnly=false) {
  const catalog = references(data,resourcesOnly)
  const referenceDigest = digest(catalog)
  const projects = catalog.map(({identity,sites,primary,second,definitions,locations})=>
    ({...identity,sites,primary,second,...(definitions && {definitions}),...(locations && {locations})}))
  const runs = rounds.map(({name,score,predictions,analysis})=>{
    assert.equal(score.references,referenceDigest)
    assert.equal(score.predictions,digest(predictions))
    if (analysis) assert.equal(score.summary.review.digest,digest(analysis))
    return {name,digest:score.predictions,...(analysis && {review:score.summary.review,answers:analysis.rows}),
      groups:score.summary.byGroup,
      projects:score.projects.map(({items,flags,errors,repo},i)=>{
        assert.equal(projects[i].repo,repo)
        return {items,flags,errors,rows:predictions.projects[i].rows}
      })}
  })
  return {referenceDigest,projects,runs}
}

export function original() {
  const {base,first} = frozen()
  const get = name=>read(join(evidence,name+'.json'))
  return [{name:'交接后基线',score:base,predictions:get('baseline')},
    {name:'首次盲测',score:first,predictions:get('first/predictions'),analysis:get('first/analysis')}]
}

function resourceBatch(id,{base,first},prior,name,runs) {
  const get = file=>read(join(evidence,id,file+'.json'))
  return batch([{name:prior,score:base,predictions:get('baseline')},
    {name,score:first,predictions:get('predictions'),analysis:get('analysis')},...runs],join(here,id),true)
}

export function comparison(main=[],unseen=[],third=[],fourth=[]) {
  return {main:batch([...original(),...main]),
    unseen:resourceBatch('unseen',frozenSecond(),'基线＋路径修补','第二批盲测',unseen),
    third:resourceBatch('third',frozenThird(),'第二批引擎','第三批盲测',third),
    fourth:resourceBatch('fourth',frozenFourth(),'第三批引擎','第四批盲测',fourth)}
}

export function page(data) {
  return singleFile('Invaria · 跨项目语义验证',data,asset('report.css'),asset('report.js'))
}
