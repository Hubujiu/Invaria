// Compare fixed, caller-written answers to both historical reviews. No prediction happens here.
import assert from 'node:assert/strict'
import { reviews } from './reviews.mjs'

const label = (row,d) => row.initializes && d==='write' ? 'initial' :
  ({direct:'yes', indirect:'yes', both:'yes', none:'no'})[row[d]] ?? row[d]
const results = Object.fromEntries(['read','write'].map(d=>[d,{
  positive:0, hit:0, endpointOverlap:0, negative:0, extra:0, abstained:0,
  initial:0, unknown:0, disputed:0
}]))
const differences = []
const summary = {projects:0, files:0, entries:0, checked:0}
const groups = ['resources','unseen','third','fourth'].map(d=>[d,'','resources'])
const digest = 'cf0878204bf4c11a1926e3aa5566e03496885d0bfd0ad45a881ea9cc349d967b'
for (const {repo,rows,sites,first,second} of reviews('resources',digest,groups,summary)) {
  assert.equal(rows.flatMap(r=>Object.keys(r.effects)).length,first.length)
  for (const [j,{entry}] of rows.entries()) {
    const {name,line,owner} = sites[j]
    assert.equal(entry,owner+'.'+name+'@'+line)
  }
  for (const [j,a] of first.entries()) {
    const {site,resource} = a, b = second[j]
    assert.deepEqual([b.site,b.resource],[site,resource])
    const {entry,effects,evidence} = rows[site]
    for (const [direction,r] of Object.entries(results)) {
      const truth = label(a,direction)===label(b,direction) ? label(a,direction) : 'disputed'
      const answer = effects[resource][direction]
      assert.ok(['yes','no','unknown','initial'].includes(answer))
      if (truth==='yes') {
        r.positive++
        if (answer==='yes') {
          r.hit++
          if (a[direction+'At'].some(({file,line,end})=>evidence.some(cite=>{
            const [path,range] = cite.split(':')
            const [start,stop=start] = range.split('-').map(Number)
            return path===file && start<=(end??line) && stop>=line
          }))) r.endpointOverlap++
        }
      } else if (truth==='no') {
        r.negative++
        if (answer==='yes') r.extra++
      } else {
        r[truth]++
        continue
      }
      if (answer==='unknown' || answer==='initial') r.abstained++
      if (truth!==answer) differences.push({repo,entry,resource,direction,truth,answer})
    }
  }
}
assert.deepEqual([summary.projects,summary.files,summary.entries],[24,112,359])
assert.deepEqual(Object.values(results).map(r=>[r.positive,r.negative,r.initial,r.unknown,r.disputed]),
  [[274,243,0,17,6],[221,270,28,14,7]])
console.log(JSON.stringify({...summary,results,differences},null,2))
