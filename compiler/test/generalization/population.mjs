// These inputs have no annotations. Keep the compiler and source enumeration
// independent of the scoring pass, including when rerunning archived engines.
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {digest} from '../../core/util.mjs'
import {frames,here} from './predict.mjs'
import {manifestReader} from './sources.mjs'

export function population(data=here,resourcesOnly=false) {
  return frames(resourcesOnly).flatMap(([group,stem])=>{
    const read = manifestReader(stem.endsWith('/') ? join(data,stem) : data)
    const load = name=>read((stem.endsWith('/')?'':stem)+name+'.json')
    const projects = load('projects'), census = load('sites')
    assert.equal(projects.length,census.length)
    return projects.map((project,index)=>{
      const {repo,rev,lang,cohort} = project
      const {sites,...identity} = census[index]
      assert.deepEqual(identity,{repo,rev,lang,cohort},repo)
      return {group,index,project,sites,identity:{group,...identity,inputs:digest([project,sites])}}
    })
  })
}

export function checkBatch(batch,identity,sites) {
  const {rows,errors,...input} = batch
  assert.deepEqual(input,identity,'Different project, revision or input digest for '+identity.repo)
  assert(Array.isArray(errors),identity.repo)
  assert.equal(rows.length,sites.length,identity.repo)
  for (const [i,row] of rows.entries()) {
    assert.equal(row.site,i,identity.repo)
    if (identity.group==='resources') {
      if ('unmatched' in row) assert(Number.isSafeInteger(row.unmatched) && row.unmatched>=0 && row.unmatched!==1)
      else {
        const [file,line,column] = row.declaration
        assert.deepEqual([file,line,column],[sites[i].file,sites[i].line,sites[i].column])
        assert(Array.isArray(row.possible) && Array.isArray(row.confirmed))
      }
      continue
    }
    const fields = ['calls','candidates','writes','issues']
    if (identity.group==='routes') fields.push('inputs','referencesInside','effects')
    if (identity.group==='delegates') fields.push('passed')
    for (const key of fields) assert(Array.isArray(row[key]),identity.repo+' '+i+' '+key)
  }
}
