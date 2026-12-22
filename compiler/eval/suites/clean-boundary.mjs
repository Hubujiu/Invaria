import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { audit, root, filesUnder } from '../audit.mjs'
import { schemas } from '../../core/schema.mjs'
import { json } from '../../core/util.mjs'
import { fixture } from '../../test/helpers.mjs'
import { bus } from '../../commands/index.mjs'

export const cases = {
  'prototype-removal'() {
    for (const name of ['panorama','formal','ui','lib','model','skills','vendor','tests','index.html',
      'atlas.html','server.mjs','integrations/verifier','compiler/eval/runtime','compiler/eval/stock']) {
      assert.equal(fs.existsSync(path.join(root,name)),false, name)
    }
    const config = JSON.parse(fs.readFileSync(path.join(root,'package.json')))
    assert(!Object.keys(config.scripts).some(k => /^(?:build|start|panorama|atlas|test:runtime)/.test(k)))
    assert(!Object.keys(config.dependencies).some(k => /knex|kysely|drizzle/.test(k)))
    assert(!filesUnder('examples').some(file => file.endsWith('/guide.json')))
  },
  'static-boundary'() { audit() },
  'target-is-data':()=>fixture({},async (root,put)=>{
    const mark = path.join(root,'unexpected-initialization')
    const script = "import {writeFileSync} from 'node:fs'\nwriteFileSync("+JSON.stringify(mark)+",'executed')\nthrow Error()"
    put({
      'package.json':{scripts:{build:'node src/main.mjs',test:'node src/main.mjs',prepare:'node src/main.mjs'}},
      'src/main.mjs':script,
      'src/schema.sql':'CREATE TABLE notes(id INTEGER PRIMARY KEY)',
      'src/notes.py':[
        'import sqlite3','open('+JSON.stringify(mark)+', "w").close()',
        'db = sqlite3.connect("notes.db")','db.execute("DELETE FROM notes")'
      ].join('\n')
    })
    await bus.dispatch('check',{out:'report'},{root})
    const {facts} = await bus.dispatch('facts',{},{root})
    assert.deepEqual(facts.parseErrors,[])
    assert(facts.accesses.some(a=>a.kind==='write' && a.binding==='src/schema.sql#notes'))
    for (const file of [mark,path.join(root,'notes.db'),path.join(root,'src/notes.db')])
      assert.equal(fs.existsSync(file),false,file)
  }),
  'published-schema'() {
    assert.equal(fs.readFileSync(path.join(root,'docs/schema-v3.json'),'utf8'), json({ schema:3, definitions:schemas }))
  }
}
