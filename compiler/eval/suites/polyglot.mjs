import { upstream } from '../../test/upstream.mjs'
import assert from 'node:assert/strict'
import { project } from './static-precision.mjs'
import { fixture } from '../../test/helpers.mjs'
import { bus } from '../../commands/index.mjs'

const samples = ['java','go','c','cpp','rust','csharp','kotlin','scala','swift','php','ruby','lua','dart',
  'interop','bridge','hybrid','cgo','native','dispatch','sqlalchemy','jdbc','mixed']
export const cases = Object.fromEntries(samples.map(name => [name,() => project(name)]))
cases['external-database-drivers'] = () => fixture({
  'src/db/schema.sql':'CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT);',
  'src/db/save.c':'#include <sqlite3.h>\nvoid save(void) {\n  sqlite3 *db;\n  sqlite3_open("notes.db",&db);\n  sqlite3_exec(db,"DELETE FROM notes",0,0,0);\n  sqlite3_close(db);\n}',
  'src/db/read.rs':'use rusqlite::Connection;\npub fn read() {\n  let db = Connection::open("notes.db").unwrap();\n  db.query_row("SELECT title FROM notes", [], |r| r.get(0));\n}'
},async root => {
  const run = (cmd,args = {}) => bus.dispatch(cmd,args,{root})
  await run('sync')
  const {facts} = await run('facts')
  assert.deepEqual(facts.parseErrors,[])
  assert.deepEqual(facts.accesses.map(a => [a.file,a.kind]).sort(),[['src/db/read.rs','read'],['src/db/save.c','write']])
  await run('plugin disable',{id:'fw-rusqlite'})
  const {facts:without} = await run('facts')
  assert.equal(without.accesses.length,1)
  assert(without.uncertainties.some(u => u.kind==='unmodeled-boundary' && u.site.file.endsWith('.rs')))
})

Object.assign(cases,upstream)
