// The HTML is a read-only rendering of the scored denominators. It contains
// declaration coordinates and independent reasons, not repository checkouts.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {singleFile} from '../../web/embed.mjs'
import {digest} from '../../core/util.mjs'
import {references} from './independent/verify.mjs'
import {here} from './predict.mjs'
import {evidence,frozen,frozenSecond,frozenThird,read} from './score.mjs'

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

export function second() {
  const {base,first} = frozenSecond()
  const get = name=>read(join(evidence,'unseen',name+'.json'))
  return [{name:'基线＋路径修补',score:base,predictions:get('baseline')},
    {name:'第二批盲测',score:first,predictions:get('predictions'),analysis:get('analysis')}]
}

export function third() {
  const {base,first} = frozenThird()
  const get = name=>read(join(evidence,'third',name+'.json'))
  return [{name:'第二批引擎',score:base,predictions:get('baseline')},
    {name:'第三批盲测',score:first,predictions:get('predictions'),analysis:get('analysis')}]
}

export function comparison(main=[],unseen=[],additional=[]) {
  return {main:batch([...original(),...main]),
    unseen:batch([...second(),...unseen],join(here,'unseen'),true),
    third:batch([...third(),...additional],join(here,'third'),true)}
}

export function page(data) {
  return singleFile('Invaria · 跨项目语义验证',data,asset('report.css'),asset('report.js'))
}
