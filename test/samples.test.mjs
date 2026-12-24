import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { invoke } from '../src/tools.mjs'
import { project } from './helpers.mjs'
import saleor from './saleor/sources.json' with {type:'json'}
import upstream from './upstream/sources.json' with {type:'json'}

const examples = path.join(project,'examples')
const groups = ['polyglot','boundaries'].flatMap(dir =>
  fs.readdirSync(path.join(examples,dir)).map(name=>path.join(dir,name)))

for (const folder of [...groups,'market','operands','bindings','review']) {
  test('text retrieval agrees with the original files in '+folder, () => {
    const root = path.join(examples,folder)
    const {items,total,snapshot} = invoke('files',{limit:50},root)
    const files = fs.readdirSync(path.join(root,'src'),{recursive:true,withFileTypes:true})
      .filter(d=>d.isFile()).map(d=>path.relative(root,path.join(d.parentPath,d.name)).split(path.sep).join('/')).sort()
    assert.deepEqual(items.map(f=>f.file),files)
    assert.ok(total > 0)
    const ranges = files.map(f=>f+':1')
    const first = invoke('context',{ranges,snapshot},root).items
    for (const [i,item] of first.entries()) {
      const raw = fs.readFileSync(path.join(root,files[i]),'utf8')
      assert.equal(item.source, raw.split(/\r\n?|\n/)[0])
      assert.equal(item.cite,ranges[i])
    }
  })
}

test('Saleor and Rust source slices still match the upstream receipts', () => {
  for (const [src,files] of [['saleor',saleor.files], ...Object.entries(upstream.cases)]) {
    const root = src==='saleor'?import.meta.dirname:path.join(import.meta.dirname,'upstream')
    const data = invoke('files',{src,hashes:true,limit:50}, root)
    const results = Object.fromEntries(data.items.map(item=>[item.file,item.sha256]))
    for (const [file,{sha256}] of Object.entries(files)) assert.equal(results[src+'/'+file],sha256)
  }
})
