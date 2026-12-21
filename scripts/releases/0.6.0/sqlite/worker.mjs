import assert from 'node:assert/strict'
import {createRequire} from 'node:module'

assert(process.send,'use node run.mjs')
const writer = process.argv[2]
assert(['node','better'].includes(writer))
const require = createRequire(import.meta.url)
const addon = process.argv[3]
// An individual worker imports exactly one implementation of SQLite.
const builtin = writer === 'node'
const DB = builtin ? require('node:sqlite').DatabaseSync : require(addon)
let db
const scalar = sql => Object.values(db.prepare(sql).get())[0]
const balance = () => scalar('SELECT qty FROM stock WHERE id=1')
const state = () => [balance(),scalar('SELECT COUNT(*) FROM events')]

function reserve(id, hold=false){
  db.exec('BEGIN IMMEDIATE')
  try {
    const before = balance()
    const ok = db.prepare('UPDATE stock SET qty=qty-1 WHERE id=1 AND qty>0').run().changes
    const after = balance()
    db.prepare('INSERT INTO events(req,writer,ok,pre,post) VALUES (?,?,?,?,?)').run(id,writer,ok,before,after)
    if (!hold) db.exec('COMMIT')
    return {req:id,writer,ok,pre:before,post:after}
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

function rejected(fn, code, extended) {
  assert.throws(fn, e => builtin ? e.errcode===extended : e.code===code)
  return code
}

function run(op,arg){
  switch (op) {
    case 'open':
      db = new DB(arg)
      db.exec('PRAGMA busy_timeout=2500; PRAGMA temp_store=MEMORY; PRAGMA synchronous=FULL')
      return true
    case 'init':
      if (arg.mode==='wal') assert.equal(scalar('PRAGMA journal_mode=WAL'),'wal')
      // DELETE is the default. No journal mode setter in that branch.
      db.exec('CREATE TABLE stock(id INTEGER PRIMARY KEY CHECK(id=1),qty INTEGER NOT NULL CHECK(qty>=0)) STRICT')
      db.exec('CREATE TABLE events(seq INTEGER PRIMARY KEY,req TEXT NOT NULL UNIQUE,writer TEXT NOT NULL,'+
        'ok INTEGER NOT NULL CHECK(ok IN (0,1)),pre INTEGER NOT NULL,post INTEGER NOT NULL CHECK(post>=0),'+
        'CHECK(pre=post+ok),CHECK(ok=1 OR pre=0)) STRICT')
      db.prepare('INSERT INTO stock VALUES(1,?)').run(arg.stock)
      return state()
    case 'version':
      return {driver:builtin?process.version:require(addon+'/package.json').version,
        sqlite:scalar('SELECT sqlite_version()'),mode:scalar('PRAGMA journal_mode')}
    case 'hold': reserve('rollback-test',true); return state()
    case 'locked':
      db.exec('PRAGMA busy_timeout=0')
      try { return rejected(()=>db.exec('BEGIN IMMEDIATE'),'SQLITE_BUSY',5) }
      finally { db.exec('PRAGMA busy_timeout=2500') }
    case 'rollback': db.exec('ROLLBACK'); return state()
    case 'reserve': return reserve(arg)
    case 'duplicate': return rejected(()=>reserve(arg),'SQLITE_CONSTRAINT_UNIQUE',2067)
    case 'negative': return rejected(()=>db.exec('UPDATE stock SET qty=-1'),'SQLITE_CONSTRAINT_CHECK',275)
    case 'state': return state()
    case 'audit':
      return {qty:balance(),events:db.prepare('SELECT * FROM events ORDER BY seq').all(),
        integrity:db.prepare('PRAGMA integrity_check').all().map(row=>row.integrity_check)}
    case 'close': db.close(); return true
    default: throw Error(op)
  }
}
process.on('message',([op,arg])=>{
  try { process.send({data:run(op,arg)}) }
  catch (e) { process.send({error:e.stack}) }
})
