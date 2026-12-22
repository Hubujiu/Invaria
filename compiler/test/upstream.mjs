import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { fixture,repo } from './helpers.mjs'
import { hash } from '../core/util.mjs'
import { bus } from '../commands/index.mjs'

const manifest = name => JSON.parse(fs.readFileSync(path.join(repo,'compiler/test',name,'sources.json')))
function sources(dir,files) {
  const input = {}
  for (const [file,stamp] of Object.entries(files)) {
    const body = fs.readFileSync(path.join(repo,'compiler/test',dir,file))
    assert.equal(hash(body),stamp.sha256)
    assert.equal(createHash('sha1').update('blob '+body.length+'\0').update(body).digest('hex'),stamp.gitBlob)
    if (file!=='LICENSE') input['src/'+file] = body.toString()
  }
  return input
}

// Pinned source slices are data. No build scripts, imports or test drivers
// from either upstream project run in the evaluation.
export const upstream = {}
for (const [name,files] of Object.entries(manifest('upstream').cases)) {
  upstream['upstream-'+name] = ()=>fixture(sources('upstream/'+name,files),async root=>{
    await bus.dispatch('sync',{},{root})
    const {facts} = await bus.dispatch('facts',{},{root})
    const pairs = facts.calls.map(c=>[c.from,c.to,c.via?.key ?? null])
    assert.deepEqual(facts.parseErrors,[])
    if (name.startsWith('c-static-')) {
      assert.deepEqual(pairs,[['src/bar.rs#main','src/foo.rs#rsfoo',null]])
      const [issue] = facts.uncertainties
      assert.equal(facts.uncertainties.length,1)
      assert.equal(issue.kind,'ambiguous-link')
      assert.equal(issue.site.line,9)
      assert.match(issue.reason.summary,/ABI signature abi:foo/)
      assert.deepEqual(issue.evidence.candidates.map(c=>c.symbolId),['src/cfoo.c#foo'])
    } else {
      assert.deepEqual(facts.uncertainties,[])
      assert.deepEqual(pairs,name.startsWith('c-link-to-rust-') ?
        [['src/bar.c#main','src/foo.rs#foo','abi:foo']] : [
          ['src/bar.c#bar','src/foo.c#foo',null],['src/bar.rs#doit','src/bar.c#bar','abi:bar'],
          ['src/foo.rs#doit','src/foo.c#foo','abi:foo'],['src/main.rs#main','src/bar.rs#doit',null]
        ])
    }
    return {actual:{pairs,uncertainties:facts.uncertainties.map(u=>u.kind)}}
  })
}
upstream['saleor-warehouse'] = ()=>fixture(sources('saleor',manifest('saleor').files),async root=>{
  await bus.dispatch('sync',{},{root})
  const {facts} = await bus.dispatch('facts',{},{root})
  assert.deepEqual(facts.parseErrors,[])
  const prefix = 'src/saleor/warehouse/management.py#'
  const callees = facts.calls.filter(c=>c.from===prefix+'allocate_stocks').map(c=>c.to)
  assert(callees.includes(prefix+'_create_allocations'))
  assert(callees.includes(prefix+'sort_stocks'))
  return {actual:{callees}}
})
