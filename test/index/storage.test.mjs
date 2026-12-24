import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import { join } from 'node:path'
import { fixture,project,run as processRun } from '../helpers.mjs'
import { run } from '../../src/index/store.mjs'

const file = 'src/f.ts'
function setup(t) {
  const {root,put} = fixture(t,{[file]:'function f(){return 1}'})
  const cache = fixture(t).root, path = join(cache,'index.sqlite')
  const sync = options=>run('sync',{root,cache,...options})
  return {root,cache,path,sync,put,cli:['src/index/cli.mjs','sync','--cache',cache,'--root',root]}
}

test('cache isolation, foreign stores and failed initialization',async t=>{
  const {root,cache,path,sync} = setup(t)
  const nested = join(root,'cache')
  const link = join(cache,'link')
  fs.symlinkSync(root,link)
  for (const dir of [root,nested,join(link,'cache'),link]) {
    await assert.rejects(sync({cache:dir}),{code:'INVALID_CACHE'})
    assert(!fs.existsSync(nested))
  }
  await assert.rejects(run('find',{cache,name:'f',snapshot:'x'}))
  assert(!fs.existsSync(path))
  fs.chmodSync(cache,0o755)
  await assert.rejects(sync(),{code:'INVALID_CACHE'})
  fs.chmodSync(cache,0o700)
  const foreign = new DatabaseSync(path)
  foreign.exec('PRAGMA user_version=1; CREATE TABLE unrelated(id)')
  foreign.close()
  const before = fs.readFileSync(path)
  await assert.rejects(sync(),{code:'INVALID_CACHE'})
  assert.deepEqual(fs.readFileSync(path),before)
  const a = setup(t)
  fs.symlinkSync(path,a.path+'-wal')
  await assert.rejects(a.sync(),{code:'INVALID_CACHE'})
  const b = setup(t)
  fs.linkSync(path,b.path)
  await assert.rejects(b.sync(),{code:'INVALID_CACHE'})
  const c = setup(t)
  await assert.rejects(c.sync({snapshot:'wrong'}),{code:'STALE_SNAPSHOT'})
  assert.equal((await c.sync()).g,1)
  const other = new DatabaseSync(c.path)
  other.exec("UPDATE head SET format='obsolete'")
  other.close()
  await assert.rejects(c.sync(),{code:'INVALID_CACHE'})
})

test('a WAL reader sees one committed generation while two stale writers compete',async t=>{
  const {sync,path,put,cli} = setup(t)
  await sync()
  const reader = new DatabaseSync(path,{readOnly:true})
  t.after(()=>reader.close())
  const state = ()=>reader.prepare('SELECT g,source FROM head,files').get()
  reader.exec('BEGIN')
  const old = state()
  put(file,'function f(){return 2}')
  const write = ()=>promisify(execFile)(process.execPath,[...cli,'--g','1'],{cwd:project,timeout:15000})
  const results = await Promise.allSettled([write(),write()])
  const ok = results.filter(x=>x.status === 'fulfilled')
  assert.equal(ok.length,1)
  assert.equal(JSON.parse(ok[0].value.stdout).g,2)
  const failed = results.find(x=>x.status === 'rejected')
  assert.equal(JSON.parse(failed.reason.stdout).error.code,'GENERATION_CHANGED')
  assert.deepEqual(state(),old)
  reader.exec('COMMIT')
  assert.deepEqual({...state()},{g:2,source:'function f(){return 2}'})
})

test('an interrupted real writer leaves head, symbols and dependency keys together',async t=>{
  const {sync,cache,put,cli} = setup(t)
  const {snapshot} = await sync()
  put(file,'function g(){return 2}')
  // Kill only this disposable test process, after updating head but before COMMIT.
  const interrupt = `import {StatementSync} from 'node:sqlite'
    const run = StatementSync.prototype.run
    StatementSync.prototype.run = function(...args) {
      const r = run.apply(this,args)
      if (this.sourceSQL.includes('INTO head')) process.kill(process.pid,'SIGKILL')
      return r
    }`
  const p = processRun(['--import','data:text/javascript,'+encodeURIComponent(interrupt),...cli])
  assert.equal(p.signal,'SIGKILL',p.stderr)
  const pin = {cache,g:1,snapshot}
  assert.deepEqual((await run('changes',{...pin,since:1})).items,[])
  assert.equal((await run('find',{...pin,name:'f'})).items.length,1)
  assert.equal((await run('find',{...pin,name:'g'})).items.length,0)
  assert.equal((await run('context',{...pin,ranges:[file+':1']})).items[0].source,'function f(){return 1}')
  assert.equal((await sync({g:1})).g,2)
})

test('missing parsers prevent a gate and explicit Core citations remain usable',t=>{
  const {root,cache} = setup(t)
  const src = fixture(t).root
  fs.cpSync(join(project,'src'),join(src,'src'),{recursive:true,filter:p=>!p.endsWith('node_modules')})
  fs.copyFileSync(join(project,'package.json'),join(src,'package.json'))
  const command = (entry,...args)=>processRun([join(src,'src',entry),...args,'--root',root])
  const missing = command('index/cli.mjs','sync','--cache',cache)
  assert.equal(missing.status,2)
  assert.equal(JSON.parse(missing.stdout).error.code,'PARSER_UNAVAILABLE')
  const invalid = command('cli.mjs','check','--state',fixture(t).root)
  assert.equal(invalid.status,2)
  assert.equal(JSON.parse(invalid.stderr).error.code,'PARSER_UNAVAILABLE')
  assert.equal(JSON.parse(command('cli.mjs','read',file,'--src','src').stdout).source,'function f(){return 1}')
  assert.equal(command('index/cli.mjs','sync','--cache',cache,'--g','1').status,1)
})

test('both front ends are pinned in the default package and share one state engine',()=>{
  const pkg = JSON.parse(fs.readFileSync(join(project,'package.json')))
  const lock = JSON.parse(fs.readFileSync(join(project,'package-lock.json')))
  for (const name of ['@babel/parser','@vscode/tree-sitter-wasm']) {
    const resolved = lock.packages['node_modules/'+name]
    assert.equal(pkg.dependencies[name],resolved.version)
    assert.match(resolved.integrity,/^sha512-/)
  }
  assert.equal(fs.existsSync(join(project,'src/index/package.json')),false)
})
