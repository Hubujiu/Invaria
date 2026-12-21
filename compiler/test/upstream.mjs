import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { extract } from '../facts.mjs'
import { root } from './fixture.mjs'
import { hash } from '../snapshot.mjs'

const dir = path.join(root,'compiler/test/upstream')
const manifest = JSON.parse(fs.readFileSync(path.join(dir,'sources.json')))
for(const [name, files] of Object.entries(manifest.cases)){
  test('rust-lang/rust '+manifest.ref+' offline source slice '+name,()=>{
    const sources = {}
    for(const [file,stamp] of Object.entries(files)){
      const body = fs.readFileSync(path.join(dir,name,file))
      assert.equal(hash(body),stamp.sha256)
      assert.equal(createHash('sha1').update('blob '+body.length+'\0').update(body).digest('hex'),stamp.gitBlob)
      sources['src/'+file] = body.toString()
    }
    const g = extract(sources)
    const pairs = g.calls.map(c=>[c.from,c.to,c.via?.signature])
    if(name.startsWith('c-static-')) {
      assert.deepEqual(pairs,[['src/bar.rs#main','src/foo.rs#rsfoo',undefined]])
      assert.equal(g.problems.length,1)
      assert.equal(g.problems[0].line,9)
      assert.match(g.problems[0].message,/void\(\) vs i32\(\)/)
    } else if(name.startsWith('c-link-to-rust-')) {
      assert.deepEqual(g.problems,[])
      assert.deepEqual(pairs,[['src/bar.c#main','src/foo.rs#foo','void()']])
    } else {
      assert.deepEqual(g.problems,[])
      assert.deepEqual(pairs,[
        ['src/bar.c#bar','src/foo.c#foo',undefined], ['src/bar.rs#doit','src/bar.c#bar','void()'],
        ['src/foo.rs#doit','src/foo.c#foo','void()'], ['src/main.rs#main','src/bar.rs#doit',undefined]
      ])
    }
    console.log(name,JSON.stringify({pairs,problems:g.problems}))
  })
}
