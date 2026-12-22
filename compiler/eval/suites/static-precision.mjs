import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fixture } from '../../test/helpers.mjs'
import { bus } from '../../commands/index.mjs'
import { variants,variations,additional } from '../variations.mjs'
import manifest from '../manifest.json' with { type:'json' }

const loc = row => path.basename(row.file) + ':' + row.line + ':' + row.column
export function project(name) {
  const oracle = manifest.projects[name]
  const example = ['market'].includes(name) ? name :
    (['native','jdbc','sqlalchemy','dispatch'].includes(name) ? 'boundaries/' : 'polyglot/') + name
  return fixture(example,async (root,put) => {
    const run = (key,input = {}) => bus.dispatch(key,input,{root})
    const sync = await run('sync',{initFromRepo:true})
    const {facts} = await run('facts')
    const {projection:p} = await run('projection')
    assert(!p.coverage.parseErrors.length,JSON.stringify(p.coverage.parseErrors))
    assert(p.topology.modules.every(m => m.summary.length > 0))
    for (const entry of p.entities.flatMap(e => e.targets))
      assert(p.capabilities.some(c => c.id === entry),String(entry))
    if (['market','mixed'].includes(name)) {
      assert.equal(sync.verdict,'pass')
      assert.equal(p.entities.length,name === 'market' ? 1 : 4)
      for (const e of p.entities) assert(e.paths.every(Boolean))
      return { actual:{calls:facts.calls.length,writes:facts.accesses.filter(a => a.kind === 'write').map(loc)} }
    }
    const entry = facts.symbols.find(s => s.id === p.entities[0].targets[0])
    if (name==='bridge') {
      const path = await run('route',{entity:p.entities[0].id})
      assert.equal(path.externalSites,1)
      assert.equal(path.incoming[0].file,'src/orders/checkout.py')
      assert.equal(path.incoming[0].to,entry.id)
      assert.deepEqual(path.items.map(edge=>edge.file.split('.').at(-1)),['rs','cpp','c'])
    }
    assert.equal(loc(entry),oracle.entry)
    assert.equal(entry.signature,oracle.signature)
    const write = facts.accesses.find(a => a.kind === 'write' && a.binding === p.entities[0].binding)
    assert(write,'Missing protected write: ' + JSON.stringify(facts.uncertainties))
    assert.equal(path.basename(write.file) + ':' + write.line,oracle.write)
    if (!['native','dispatch','jdbc'].includes(name)) {
      assert.equal(sync.verdict,'pass',JSON.stringify(p.diagnostics))
      assert(p.entities[0].paths[0])
      assert(facts.calls.some(c => c.to === entry.id),'Missing external entry call')
    }
    const actual = { entry:loc(entry),signature:entry.signature,write:loc(write),
      calls:facts.calls.map(c => [loc(c),c.to]) }
    if (example.startsWith('polyglot/')) {
      const file = 'src/orders/' + oracle.file
      const body = fs.readFileSync(path.join(root,file),'utf8')
      const {direct,uncertain} = additional.includes(name) ? variations(name,body) : variants(file,body)
      put({[file]:direct})
      await run('sync')
      const directHit = (await run('model')).model.diagnostics.find(d => d.rule === 'OWNER_WRITE' && d.file === file)
      assert(directHit,'Missing ownership violation ' + name)
      assert.equal(loc(directHit),oracle.file + ':' + oracle.direct)
      actual.direct = loc(directHit)
      put({[file]:uncertain})
      await run('sync')
      const dynamic = (await run('facts')).facts
      const hit = dynamic.uncertainties.find(u => u.site.file === file && loc(u.site) === oracle.file + ':' + oracle.unknown)
      assert(hit,'Missing uncertainty ' + name + ' ' + JSON.stringify(dynamic.uncertainties))
      assert(!dynamic.accesses.some(a => a.file === file && a.kind === 'write'))
      actual.unknown = [loc(hit.site),hit.kind]
    }
    return {actual}
  })
}
export const cases = Object.fromEntries(['typescript','javascript','python','django','sqlite','market'].map(name => [name,() => project(name)]))
