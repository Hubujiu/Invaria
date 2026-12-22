import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { bus } from '../commands/index.mjs'
import { digest, hash, stable, strictJSON } from '../core/util.mjs'
import { forecast, replay, summarize } from './write-evaluation.mjs'
import { scoreReferences } from './write-score.mjs'

const read = name=>fs.readFileSync(new URL('./saleor/indirect-'+name+'.json',import.meta.url),'utf8')
const raw = read('sites')
export const sitesSha256 = hash(raw)
assert.equal(sitesSha256,'f791db398d455743a46694cf118319c0fc5989af6dd177aca1b1d642dabd8ef9')
export const inheritedSample = strictJSON(raw)
assert.equal(new Set(inheritedSample.sites.map(s=>s.id)).size,28)

// Independent check on the Git source. Distinguish two nested calls even
// when they share their start column and end on the same line.
export function checkInherited(files,original) {
  const {sites,saleor,sourceSha256} = inheritedSample
  assert.equal(saleor,original.saleor)
  assert.equal(sourceSha256,original.sourceSha256)
  const key = s=>stable([s.site,s.enclosing,s.method,s.expression])
  const existing = new Set(original.sites.map(key))
  assert.equal(new Set(sites.map(key)).size,28)
  assert(!sites.some(s=>existing.has(key(s))))
  const inputs = Object.fromEntries(sites.map(s=>[s.site.file,files[s.site.file]]))
  execFileSync('python3',['-I','-B','-c',String.raw`
import ast, json, sys
files, sites = json.load(sys.stdin)
for file, text in files.items():
    lines = text.splitlines()
    def col(row, offset):
        return len(lines[row-1].encode()[:offset].decode().encode('utf-16-le'))//2 + 1
    tree = ast.parse(text, filename=file)
    calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)]
    for s in sites:
        t = s['site']
        if t['file'] != file:
            continue
        [node] = [n for n in calls if n.lineno == t['line'] and n.end_lineno == t['end']
                  and col(n.lineno, n.col_offset) == t['column'] and n.func.attr == s['method']]
        assert s['endColumn'] == col(node.end_lineno, node.end_col_offset)
        member = s['memberSite']
        assert member['file'] == file and member['line'] == node.func.end_lineno
        assert s['memberEndColumn'] == col(node.func.end_lineno, node.func.end_col_offset)
        assert member['column'] + len(node.func.attr) == s['memberEndColumn']
        assert s['expression'] == ' '.join(line.strip() for line in ast.get_source_segment(text, node).splitlines())[:360]
`],{input:JSON.stringify([inputs,sites])})
}

export const answersSha256 = '9e04f2e753860c96abeae2a99e5847a618a5ecc958549960a70353854da1094e'
export function inheritedVotes() {
  const text = read('answers')
  assert.equal(hash(text),answersSha256)
  return strictJSON(text)
}

export async function trial(root,baseline) {
  const ids = baseline.flatMap(r=>r.issueId ?? [])
  const playback = replay(inheritedVotes(),ids,'inherited')
  const batch = await bus.dispatch('bindings generate',{ids,dryRun:true,limit:512},{root,analysts:playback.analysts})
  playback.verify()
  assert.deepEqual(batch.items.map(i=>i.id).sort(),ids.sort())
  assert(!batch.written && !batch.counts.failed)
  return {baseline,sitesSha256,answersSha256,verifiedContexts:ids.length,...forecast(baseline,batch.items)}
}

export function scoreInherited(result) {
  const {outputs,...summary} = result
  assert.deepEqual(summary.baseline.map(s=>s.id),inheritedSample.sites.map(s=>s.id))
  assert.equal(summary.predictionsDigest,digest(outputs))
  const text = read('review'), reviewSha256 = hash(text)
  assert.equal(reviewSha256,'62271f3b2f72c4c6a5784fa65ba2b9a1106c72fe45f6e39178190e3d3bf37cf7')
  const reviews = strictJSON(text)
  assert.deepEqual(reviews.map(r=>r.id),inheritedSample.sites.map(s=>s.id))
  const score = rows=>scoreReferences(reviews,rows)
  const scores = Object.fromEntries(Object.entries(outputs).map(([name,rows])=>[name,summarize(rows,score)]))
  assert.equal(summary.verifiedContexts,28)
  assert.deepEqual(summary.results,{partial:11,'no-write':14,proposed:3})
  for (const [name,[tp,tn,partial]] of Object.entries({
    l2:[0,0,0],proposer:[14,14,6],reviewer:[14,14,3],consensusTriage:[14,14,11],writeCandidates:[14,0,11]
  })) {
    const {decisions:d,targets:t,targetErrors} = scores[name]
    assert.deepEqual([d.tp,d.tn,d.fp,d.fn,d.abstainedWrites,d.abstainedNonWrites],[tp,tn,0,0,14-tp,14-tn],name)
    assert.deepEqual([t.tp,t.fp,t.fn,t.abstained,t.exact,t.incomplete,t.unverified],[tp,0,0,14-tp,tp-partial,partial,0],name)
    assert.deepEqual(targetErrors,[],name)
  }
  return {...summary,reviewSha256,reference:score([]).reference,scores}
}
