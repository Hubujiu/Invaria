// Offline comparison with archived manifests. The baseline directory is only used for data.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { invoke } from '../src/tools.mjs'
import { snapshotId } from '../src/snapshot.mjs'
import { hash } from '../src/util.mjs'

const {values: {baseline,root}} = parseArgs({options:{baseline:{type:'string'},root:{type:'string'}}})
assert(baseline, 'Pass --baseline with the 0.7 source directory')
function original(group, file) {
  const dir = join(baseline,'compiler/test/generalization',group)
  const expected = readFileSync(join(dir,'SHA256SUMS'),'utf8').split('\n').find(line=>line.endsWith('  '+file))
  const bytes = readFileSync(join(dir,file))
  assert.equal(hash(bytes),expected?.slice(0,64),file)
  return JSON.parse(bytes)
}

export function *reviews(kind, digest, groups, summary) {
  const bytes = readFileSync(new URL('../docs/evaluation/'+kind+'.review.json', import.meta.url))
  assert.equal(hash(bytes), digest, 'Frozen answers changed')
  const answers = JSON.parse(bytes)
  for (const [group,prefix,suite] of groups) {
    const manifest = original(group,prefix+'projects.json')
    const sites = original(group,prefix+'sites.json')
    const first = original(group,suite+'-reference.json')
    const second = original(join(group==='resources'?'':group,'independent'),suite+'.json')
    for (const [i,{repo,rev,files}] of manifest.entries()) {
      const {rows,src,ref,snapshot} = answers[summary.projects]
      const names = Object.keys(files).sort()
      for (const data of [sites,first,second]) assert.deepEqual([data[i].repo,data[i].rev],[repo,rev])
      assert.deepEqual([answers[summary.projects].repo,ref,src.split(',').sort()],[repo,rev,names])
      assert.equal(snapshot,snapshotId({revision:rev, roots:names, files:names.map(n=>[n,files[n]])}))
      assert.equal(rows.length,sites[i].sites.length)
      assert.equal(first[i].rows.length,second[i].rows.length)
      summary.projects++
      summary.files+=names.length
      summary.entries+=rows.length
      if (root) {
        const dir = join(root,repo.split('/')[1])
        for (let start=0;start<rows.length;start+=4) {
          const claims = rows.slice(start,start+4).map(r=>({layer:'L2',text:r.reason,evidence:r.evidence}))
          invoke('verify',{src,ref,snapshot,question:repo,claims,unknowns:[]},dir)
          summary.checked+=claims.length
        }
      }
      yield {suite,repo,rows,sites:sites[i].sites,first:first[i].rows,second:second[i].rows,resources:first[i].resources}
    }
  }
  assert.equal(answers.length,summary.projects)
}
