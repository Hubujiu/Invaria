// Offline diagnostic only. Pass the directory of a trusted, installed native
// driver. All trials run against fresh disposable files, never a supplied DB.
import assert from 'node:assert/strict'
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import {isAbsolute,join} from 'node:path'

const [addon,...extra]=process.argv.slice(2)
assert(addon && isAbsolute(addon) && !extra.length,
  'Use node diagnose.mjs /absolute/path/to/better-sqlite3')
const pkg=JSON.parse(readFileSync(join(addon,'package.json'),'utf8'))
assert.equal(pkg.name,'better-sqlite3')
assert.equal(pkg.version,'12.6.2')
const require=createRequire(import.meta.url)
const drivers={node:require('node:sqlite').DatabaseSync,better:require(addon)}
const versions={platform:process.platform,arch:process.arch,node:process.version,betterSqlite3:pkg.version,sqlite:{}}
const report={versions,beginImmediate:[],deleteJournal:[],messages:{},integrityChecks:0}
const root=mkdtempSync(join(tmpdir(),'invaria-sqlite-diagnose-'))
const scalar=(db,sql)=>Object.values(db.prepare(sql).get())[0]
const begin='BEGIN IMMEDIATE', update='UPDATE stock SET qty=qty-1 WHERE qty>0'

// Preserve the native result (number for node:sqlite, name for better-sqlite3).
function observe(db,sql,allowed){
  try {db.exec(sql);return 'OK'}
  catch(error){
    const code=error.errcode??error.code
    if(!allowed.includes(code))throw error
    report.messages[code]=error.message
    return code
  }
}

function trial(first,second,mode,scenario){
  const file=join(root,report.integrityChecks+'.db')
  const a=new drivers[first](file)
  if(mode==='wal')a.exec('PRAGMA journal_mode=WAL')
  a.exec('CREATE TABLE stock(qty INTEGER CHECK(qty>=0)); INSERT INTO stock VALUES(3)')
  const b=new drivers[second](file)
  for(const [db,name] of [[a,first],[b,second]]){
    db.exec('PRAGMA busy_timeout=0; PRAGMA temp_store=MEMORY')
    versions.sqlite[name]=scalar(db,'SELECT sqlite_version()')
    assert.equal(scalar(db,'PRAGMA journal_mode'),mode)
  }

  const result={first,second}
  a.exec(begin)
  if(scenario!=='lock'){
    assert.equal(mode,'delete')
    a.exec(update)
    assert(existsSync(file+'-journal'))
    if(scenario==='serial')a.exec('COMMIT')
  }
  result.beginB=observe(b,begin,[5,'SQLITE_BUSY'])
  if(result.beginB==='OK'){
    if(scenario!=='lock' && scenario!=='empty')b.exec(update)
    b.exec(scenario==='commit'||scenario==='serial'?'COMMIT':'ROLLBACK')
  }
  if(scenario==='lock'){
    a.exec('ROLLBACK')
    b.exec('BEGIN IMMEDIATE; ROLLBACK') // After release every pair can acquire.
  } else if(scenario!=='serial'){
    // Observe only the existence of our own disposable rollback journal.
    result.journalBeforeCommitA=existsSync(file+'-journal')
    result.commitA=observe(a,'COMMIT',[5898,'SQLITE_IOERR_DELETE_NOENT'])
  }
  b.close()
  a.close()
  const reopened=new drivers[first](file)
  const qty=scalar(reopened,'SELECT qty FROM stock')
  assert.deepEqual(reopened.prepare('PRAGMA integrity_check').all().map(r=>r.integrity_check),['ok'])
  reopened.close()
  report.integrityChecks++
  if(scenario==='lock'){
    assert.equal(qty,3)
    report.beginImmediate.push({mode,...result})
  } else report.deleteJournal.push({scenario,...result,qty})
  if(scenario==='serial')assert.equal(qty,1)
  else if(first===second)assert.notEqual(result.beginB,'OK')
}

try {
  for(const first of Object.keys(drivers))for(const second of Object.keys(drivers)){
    for(const mode of ['delete','wal'])trial(first,second,mode,'lock')
    trial(first,second,'delete','serial')
    if(first!==second){
      trial(first,second,'delete','empty') // B begins and rolls back without an update.
      trial(first,second,'delete','rollback') // B updates then rolls back.
    }
    trial(first,second,'delete','commit') // B attempts to write and commit before A.
  }
  assert.equal(report.beginImmediate.length,8)
  assert.equal(report.deleteJournal.length,12)
  assert.equal(report.integrityChecks,20)
  console.log(JSON.stringify(report,null,2))
} finally {rmSync(root,{recursive:true,force:true})}
