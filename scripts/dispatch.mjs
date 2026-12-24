// Compare declaration positions, argument paths and shared writes at the original sites.
import assert from 'node:assert/strict'
import { reviews } from './reviews.mjs'

const summary = {projects:0, files:0, entries:0, checked:0}
const groups = [['','','events'],['','route-','routes'],['','delegate-','delegates']]
const digest = '2d1995b5b0550083a6c54b764e6ebc22971513c5b09cc19692e262e298d6b2eb'
const results = Object.create(null), differences = [], outside = []
const point = p => p && p.file+':'+p.line
const span = s => point(s)+(s.line===s.end ? ':'+s.column+'-'+(s.endColumn-1) : '-'+s.end)
for (const {suite,repo,rows,sites,first,second,resources} of reviews('dispatch',digest,groups,summary)) {
  assert.equal(first.length,rows.length)
  for (const [site,row] of rows.entries()) {
    const a = first[site], b = second[site], s = sites[site]
    assert.deepEqual([a.site,b.site,row.evidence[0]],[site,site,span(s)])
    const count = (field,expected,answer,resource) => {
      const r = results[field] ??= {positive:0,hit:0,negative:0,extra:0,unknown:0,disputed:0}
      if (expected===true) { r.positive++; if (answer) r.hit++ }
      else if (expected===false) { r.negative++; if (answer) r.extra++ }
      else { r[expected]++; return }
      if (expected!==answer) differences.push({repo,site,field,resource,expected,answer})
    }
    if (suite==='delegates') {
      for (const cite of [point(s.carrier),span(s.via),point(s.candidate)]) assert(row.evidence.includes(cite))
      assert(['yes','no'].includes(row.kind))
      count('parameterPath',a.bound===b.bound?a.bound:'disputed',row.kind==='yes')
      continue
    }
    if (suite==='events') {
      const kind = a.kind===b.kind ? a.kind : 'disputed'
      count('eventKind',kind==='disputed'?'disputed':true,kind===row.kind)
      if (kind==='local' || kind==='constructor') {
        count(kind,point(a.target)===point(b.target)?true:'disputed',kind===row.kind && row.target===point(a.target))
      } else if (kind==='callback') {
        count(kind,true,row.kind===kind)
        for (const c of a.candidates ?? []) count('candidateA',true,row.kind===kind && row.target===point(c))
      } else if (kind==='external' || kind==='conversion') count('externalAsLocal',false,!!row.target)
    } else {
      count('handler',point(a.handler)===point(b.handler)?true:'disputed',row.target===point(a.handler))
      const entry = point(a.entry ?? a.handler)
      count(a.entry?'wrappedEntry':'plainEntry',entry===point(b.entry ?? b.handler)?true:'disputed',
        (row.entry ?? row.target)===entry)
    }
    const key = (address,source) => {
      const [path,line] = address.split(':')
      const matches = Object.keys(resources).filter(k=>{
        const r = resources[k], n = +line.split('-')[0]
        return r.file===path && r.line<=n && n<=(r.end ?? r.line)
      })
      if (matches.length!==1) outside.push({repo,site,address,source})
      else return matches[0]
    }
    const secondWrites = b.writes.map(p=>key(point(p),'B')), answer = row.writes.map(p=>key(p,'answer'))
    for (const name in resources) {
      const x = a.writes.includes(name), y = secondWrites.includes(name)
      const truth = a.doubtful||b.doubtful||x!==y?'disputed':x?true:a.open||b.open?'unknown':false
      count(suite+'Write',truth,answer.includes(name),name)
    }
  }
}
assert.deepEqual([summary.projects,summary.files,summary.entries],[15,46,348])
for (const [metric,positive,negative] of [
  ['eventKind',266,0],['local',69,0],['constructor',6,0],['callback',14,0],['externalAsLocal',0,173],
  ['eventsWrite',89,396],['handler',23,0],['wrappedEntry',3,0],['routesWrite',8,36],['parameterPath',49,10]
]) assert.deepEqual([results[metric].positive,results[metric].negative],[positive,negative])
console.log(JSON.stringify({...summary,results,differences,outside},null,2))
