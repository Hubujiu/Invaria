// Trusted lock and test fixtures only. The Rust frontend never starts Cargo.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {root} from './fixture.mjs'
import {cases,file,probes} from './rusqlite-cases.mjs'
import {json,hash} from '../snapshot.mjs'
import {compare} from './database-oracle.mjs'

export function verifyRusqlite({cwd,assets,run,save,dir,model,python}) {
  const fixture=path.join(root,'compiler/test/rusqlite')
  const deps=JSON.parse(run(python,['-IB',path.join(fixture,'vendor.py'),assets('rusqlite')]))
  assert.equal(fs.readFileSync(path.join(cwd,file),'utf8'),probes)
  save('src/dispatch.rs',`match id.as_str() {
    ${cases.map(c=>`"${c.id}" => probes::${c.id},`).join('\n    ')}
    _ => panic!("Unknown fixture")
}
`)
  const cargo=process.env.INVARIA_CARGO||'cargo'
  const rustc=process.env.INVARIA_RUSTC||'rustc'
  const empty=path.join(cwd,'cargo-home')
  fs.mkdirSync(empty)
  run(cargo,['build','--frozen','--offline','--jobs','2','--target-dir','target'],{
    CARGO_HOME:empty,CARGO_NET_OFFLINE:'true',CARGO_INCREMENTAL:'0',RUSTC:rustc,
    RUSTC_WRAPPER:'',RUSTC_WORKSPACE_WRAPPER:'',RUSTFLAGS:'',CARGO_ENCODED_RUSTFLAGS:'',
    CARGO_PROFILE_DEV_DEBUG:'0',CARGO_TERM_COLOR:'never'
  })
  const probe='./target/debug/invaria-rust-sample'
  const [sqlite,first,fromJDBC]=run(probe,[]).split('\t')
  assert.equal(first,'')
  assert.equal(fromJDBC,'9')
  // A second engine reads the same file after every process exits. The
  // hook observes attempted writes. Commit and rollback are checked here.
  const db=new DatabaseSync(path.join(cwd,'warehouse.db'))
  try {
    const balance=db.prepare("SELECT quantity FROM warehouse_stock WHERE sku='tea'")
    const reset=db.prepare("INSERT OR REPLACE INTO warehouse_stock VALUES ('tea',12)")
    assert.equal(balance.get().quantity,9)
    const {summary,records}=compare(model,{cases,file},c=>{
      reset.run()
      const [version,hook,left,...trace]=run(probe,[c.id]).split('\t')
      assert.equal(version,sqlite)
      const sql=trace.map(encoded=>Buffer.from(encoded,'hex').toString('utf8'))
      const operation=sql.map(s=>s.trim().split(/\s+/)[0].toUpperCase())
        .filter(verb=>['UPDATE','DELETE','INSERT'].includes(verb)).join(' ')
      assert.equal(hook,c.id==='no_rows'?'':operation,c.id)
      const remaining=balance.get()?.quantity??null
      assert.equal(remaining,JSON.parse(left),c.id)
      return {id:c.id,sql,hook,operation,remaining}
    })
    const lockSHA256=hash(fs.readFileSync(path.join(fixture,'Cargo.lock')))
    fs.writeFileSync(path.join(dir,'rusqlite-runtime.json'),json({
      driver:deps.rusqlite,sqlite,lockSHA256,fromJDBC:Number(fromJDBC),summary,records
    }))
    console.log('PASS rusqlite',deps.rusqlite,'SQLite',sqlite,run(rustc,['--version']),run(cargo,['--version']),
      'receives Java balance',fromJDBC,'and cross-checks every result with node:sqlite',json(summary).trim())
  } finally {
    db.prepare("INSERT OR REPLACE INTO warehouse_stock VALUES ('tea',9)").run()
    db.close()
  }
}
