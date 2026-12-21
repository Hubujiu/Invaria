import fs from 'node:fs'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
const read=f=>JSON.parse(fs.readFileSync(f))
// Usage: node release-ts-params-summary.mjs FOCUSED_JSON ALL_JSON SOURCE_ROOT
const [focusedFile,allFile,source]=process.argv.slice(2)
assert(focusedFile&&allFile&&source,'Provide focused and full output files plus the source checkout')
const cold=read(focusedFile),full=read(allFile)
const pin=f=>createHash('sha256').update(fs.readFileSync(f)).digest('hex')
for(const key of ['archiveSHA256','sealSHA256','rowsSHA256','version','tools','offline','emptyInitialCache','columns'])
  assert.deepEqual(cold[key],full[key])
assert.deepEqual(full.ts.matrix,full.js.matrix)
assert.deepEqual(full.stats,{check:68,pr:68,verify:136,badPinRejected:2})
const file=source+'/docs/gate/evidence/ts-params-comparison.json'
assert.equal(pin(file),'ffef5834f9d38cc4f911b95f792ecb90518dfd159a35097421d965da57ba6964')
const comparison=read(file)
const controls={}
for(const ext of ['ts','js']){
 const a=cold[ext],b=full[ext]
 for(const key of ['sourceSHA256','matched','matrix','details'])assert.deepEqual(a[key],b[key])
 assert.equal(a.verifiedManifestsSHA256,b.primaryManifestsSHA256)
 assert.equal(b.isolated,30)
 assert.equal(b.commits,35)
 const rows=comparison.data.filter(r=>r.id.startsWith(ext+'-'))
 const totals=Object.fromEntries(Object.entries(Object.groupBy(rows,r=>r.after.category)).map(([k,v])=>[k,v.length]))
 assert.deepEqual(totals,{precise:19,review:5,allowed:6})
 const d=b.details
 controls[ext]={isolatedMatches:b.isolated,groupedMatches:b.matched,...totals,
  direct:d.paramDirect.gate,unknown:d.paramChoice.gate,rest:d.paramRest.gate,plain:d.paramPlain.gate}
}
const report={
 archiveSHA256:full.archiveSHA256,sealSHA256:full.sealSHA256,offlineColdInstalls:2,
 matchingReportManifests:cold.stats.verify,completeRun:full.stats,
 cases:controls,matrixColumns:full.columns,perLanguage:full.ts.matrix,
 runnerSHA256:pin(new URL('./release-ts-params.mjs',import.meta.url)),rawReportSHA256:pin(allFile)
}
const out='{\n'+Object.entries(report).map(([k,v])=>'  '+JSON.stringify(k)+': '+JSON.stringify(v)).join(',\n')+'\n}\n'
process.stdout.write(out)
