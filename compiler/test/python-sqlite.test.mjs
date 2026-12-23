import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/client.py', table = 'src/schema.sql#ledger'
const id = name=>file+'#'+name
const pool = new WorkerPool()
test.after(()=>pool.close())
const inspect = (source,check)=>fixture({[file]:source,'src/schema.sql':'CREATE TABLE ledger (k INT, v TEXT)'},async(root,put)=>{
  const ask = (cmd,args={},actor='human')=>pool.run(()=>bus.dispatch(cmd,args,{root,actor}))
  async function scan(full=false) {
    const {factsSha,stale} = await ask('sync',{full})
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    assert(!facts.resources.some(s=>s.location),'SQL table evidence must not imply a disk path')
    const uses = facts.accesses.filter(s=>s.binding===table).map(s=>[s.from,s.kind])
    const issues = facts.uncertainties.filter(u=>u.plugin==='fw-py-sqlite')
    assert(issues.every(u=>!u.evidence.candidateSetClosed))
    return {facts,factsSha,uses,issues,stale}
  }
  await check(await scan(),{scan,ask,put})
})

test('standard connections and cursors preserve table evidence, aliases and iterator timing',()=>inspect(`
import sqlite3 as sql
from sqlite3 import connect as build, Cursor as View
def first():
    db = build('unit.db')
    db.execute('SELECT k FROM ledger')
def second(value):
    constructor = sql.connect
    db = constructor('unit.db', timeout=5, isolation_level=None, factory=sql.Connection)
    cursor = db.cursor(factory=View)
    change = cursor.execute
    change('UPDATE ledger SET v=:v', {'v':value})
    db.rollback()
def multiple(rows):
    with sql.connect('unit.db') as db:
        db.executemany('INSERT INTO ledger (k,v) VALUES (?,?)',rows)
def script():
    sql.connect('unit.db').executescript('DELETE FROM ledger;')
def delayed():
    yield from sql.connect('unit.db').cursor().execute('SELECT * FROM ledger')
def control_only():
    db=build('unit.db')
    db.commit()
    db.rollback()
    db.close()
`,async({uses,issues},{ask})=>{
  assert.deepEqual(uses,[
    [id('first'),'read'],[id('second'),'write'],[id('multiple'),'write'],[id('script'),'write'],
    [id('delayed.<generator>'),'read']
  ])
  assert.deepEqual(issues,[])
  assert.equal((await ask('effects',{start:'delayed',view:'confirmed'})).total,0)
  const result = await ask('effects',{start:'delayed',view:'deferred'})
  assert.deepEqual(result.items.map(x=>[x.kind,x.binding,x.consumption]),[['read',table,'sync']])
}))

test('a typed-looking chain with a foreign factory or invalid call remains an open client',()=>inspect(`
import sqlite3 as sql
from sqlite3 import Other as alt, connect as make
def check(factory,extra):
    alt.connect('unit.db').execute('DELETE FROM ledger')
    make.connect('unit.db').execute('DELETE FROM ledger')
    make('unit.db',factory=factory).execute('DELETE FROM ledger')
    make('unit.db',1,0,None,True,factory).execute('DELETE FROM ledger')
    sql.connect('unit.db',**extra).execute('DELETE FROM ledger')
    sql.connect('unit.db',*extra).execute('DELETE FROM ledger')
    sql.connect('unit.db',bad=1).execute('DELETE FROM ledger')
    sql.connect('unit.db',database='other.db').execute('DELETE FROM ledger')
    db=sql.connect('unit.db')
    db.cursor(factory).execute('DELETE FROM ledger')
    db.cursor(factory=factory).execute('DELETE FROM ledger')
    db.cursor.execute('DELETE FROM ledger')
    db.execute('DELETE FROM ledger', (), False)
    db.execute('DELETE FROM ledger',*extra)
    db.execute('DELETE FROM ledger',**extra)
    db.execute('DELETE FROM ledger',parameters=extra)
    db.executemany('DELETE FROM ledger')
    db.executescript('DELETE FROM ledger',())
`,async({facts,uses,issues},{ask})=>{
  assert.deepEqual(uses,[])
  assert.deepEqual(facts.operations,[])
  const terminals = issues.filter(u=>u.reason.expression.includes('DELETE FROM ledger'))
  assert.equal(terminals.length,17)
  assert(terminals.every(u=>u.kind==='unbound-client' && !u.evidence.candidates.length))
  await assert.rejects(ask('uncertainty resolve',{id:terminals[0].id,binding:table,kind:'write',
    rationale:'Deliberately unsupported invocation in a fixture.'},'ai'),{code:'HUMAN_REQUIRED'})
}))

const direct = `import sqlite3 as sql
from sqlite3 import Cursor as View
db = sql.connect('unit.db')
def read(): db.execute('SELECT * FROM ledger')
def update(): db.cursor(factory=View).execute('DELETE FROM ledger')
`

test('third-party writes invalidate just the relevant connection, cursor or alias and undo cleanly',
  ()=>inspect(direct,async({uses,factsSha},{put,scan})=>{
    assert.deepEqual(uses,[[id('read'),'read'],[id('update'),'write']])
    const patch = 'src/replace.py'
    for (const [code,expected] of [
      ['import sqlite3 as api\napi.connect = other',[]],
      ['import sqlite3 as api\nsetattr(api, dynamic, other)',[]],
      ['import sqlite3\ndel sqlite3.connect',[]],
      ['import sqlite3 as api\napi.__dict__["connect"] = other',[]],
      ['import sqlite3 as api\napi.Connection.execute = other',[uses[1]]],
      ['from sqlite3 import Cursor as Rows\nRows.execute = other',[uses[0]]],
      ['import sqlite3 as api\napi.Connection.cursor = other',[uses[0]]],
      ['from client import db as alias\nalias.execute = other',[]],
      ['import client as helper\nhelper.sql.connect = other',[]],
      ['import client as owner\nowner.View = custom',[uses[0]]],
      ['import sqlite3 as api\napi.noise = other',uses]
    ]) {
      put({[patch]:code+'\n'})
      const changed = await scan()
      assert.deepEqual(changed.uses,expected,code)
      if (expected.length<2) assert(changed.issues.some(u=>u.providerWrites?.includes(patch)),code)
      assert.equal(changed.factsSha,(await scan(true)).factsSha)
      put({[patch]:null})
      assert.equal((await scan()).factsSha,factsSha)
    }
  }))

test('changing a replacement invalidates review even when SQL and call sites are untouched',
  ()=>inspect(direct,async(_,{scan,put,ask})=>{
    const patch = 'src/patch.py'
    const assign = name=>'import sqlite3 as api\napi.connect = '+name+'\n'
    put({[patch]:assign('first')})
    const blocked = await scan()
    const u = blocked.issues.find(u=>u.enclosing===id('update'))
    const effects = ()=>ask('effects',{start:'update',view:'confirmed',kind:'write'})
    await ask('uncertainty resolve',{id:u.id,binding:table,kind:'write',rationale:'Exercise a synthetic local review.'})
    assert.equal((await effects()).total,1)
    put({[patch]:assign('second')})
    const changed = await scan()
    assert(changed.stale.includes(u.id))
    assert.notEqual(changed.issues.find(next=>next.id===u.id).dependencyDigest,u.dependencyDigest)
    assert.equal((await effects()).total,0)
    assert.equal(changed.factsSha,(await scan(true)).factsSha)
    put({[patch]:assign('first')})
    assert.equal((await scan()).factsSha,blocked.factsSha)
    assert.equal((await effects()).total,0)
  }))

test('the parser distinguishes argument expansion from an ordinary dynamic argument on incremental edits',
  ()=>inspect(`import sqlite3
def save(values):
    c=sqlite3.connect('unit.db')
    c.execute('UPDATE ledger SET v=:k', {'k':values})
`,async({uses},{scan,put})=>{
    assert.deepEqual(uses,[[id('save'),'write']])
    put({[file]:`import sqlite3
def save(values):
    c=sqlite3.connect('unit.db')
    c.execute('UPDATE ledger SET v=:k', *values)
`})
    const spread = await scan()
    assert.deepEqual(spread.uses,[])
    assert.equal(spread.factsSha,(await scan(true)).factsSha)
  }))

test('module and import shadowing cannot supply SQLite, including a late alias patch',
  ()=>inspect(`import sqlite3 as sql
from sqlite3 import connect as open_db
def alias():
    c=open_db('unit.db')
    c.execute('DELETE FROM ledger')
def parameter(sql):
    sql.connect('unit.db').execute('DELETE FROM ledger')
holder=sql
setattr(holder,'connect',replacement)
`,({uses,issues})=>{
    assert.deepEqual(uses,[])
    assert(issues.some(u=>u.enclosing===id('alias') && u.kind==='unbound-client'))
  }))

test('an in-memory table, ambiguous databases and unresolved paths never supply a disk resource',
  ()=>inspect(`import sqlite3 as sql
def memory(): sql.connect(':memory:').execute('SELECT * FROM ledger')
def transient(): sql.connect('file:cache?mode=memory', uri=True).execute('DELETE FROM ledger')
def choose(path): sql.connect(path).execute('DELETE FROM ledger')
`,async({uses,issues},{put,scan})=>{
    assert.deepEqual(uses,[[id('memory'),'read']])
    assert.deepEqual(issues.map(u=>u.enclosing),[id('transient'),id('choose')])
    put({'src/other.py':"import sqlite3\ndef other(): sqlite3.connect('other.db').execute('DELETE FROM ledger')\n"})
    const ambiguous = await scan()
    assert.deepEqual(ambiguous.uses,[])
    assert.equal(ambiguous.factsSha,(await scan(true)).factsSha)
  }))
