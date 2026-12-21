import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { snapshot, sourceDirectories, json } from '../snapshot.mjs'
import { draft, compile } from '../model.mjs'
import { review } from '../pr.mjs'
import { route } from '../route.mjs'
import { sarif } from '../report.mjs'
import { repository, root } from './fixture.mjs'
import { variations } from './variations.mjs'
const example=id=>path.join(root,'examples/polyglot',id)
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-layout-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}
function cli(dir,expected,...args){
  const p=spawnSync(process.execPath,[path.join(root,'compiler/cli.mjs'),...args,'--root',dir],
    {cwd:dir,encoding:'utf8'})
  assert.equal(p.status,expected,args.join(' ')+' '+p.stderr+p.stdout.slice(0,160))
  return expected===2?p.stderr:p.stdout
}
test('nested Unicode scope in Git and disk preserves native symbols, diffs, SARIF and fresh routes',t=>{
  const dir=temp(t), scope='应用/main'
  const {commit}=repository(dir,example('hybrid'))
  const policy=fs.readFileSync(path.join(dir,'invaria.json'),'utf8').replaceAll('src/',scope+'/')
  fs.mkdirSync(path.join(dir,'应用'))
  fs.renameSync(path.join(dir,'src'),path.join(dir,scope))
  const good=commit('base',{'invaria.json':policy})
  const input=snapshot(dir,undefined,scope)
  assert.equal(input.digest,snapshot(dir,good,scope).digest)
  const m=compile(input)
  assert.deepEqual(m.diagnostics,[])
  assert(m.facts.calls.every(c=>[c.file,c.from,c.to].every(v=>v.startsWith(scope+'/'))))
  assert.deepEqual(draft(m.facts,m.sources,m.sourceRoots).entities.Stock,JSON.parse(policy).entities.stock)
  const file=scope+'/orders/checkout.py'
  const bad=commit('direct',{[file]:variations('hybrid',input.sources[file]).direct})
  const diff=review(input,snapshot(dir,bad,scope))
  assert.deepEqual(diff.diagnostics.map(d=>[d.rule,d.file,d.line]),[['OWNER_WRITE',file,12]])
  assert.equal(diff.pr.patches[0].file,file)
  assert.equal(sarif(diff).runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    encodeURI(file))
  assert.equal(sarif(diff,'系统/库存').runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    encodeURI('系统/库存/'+file))
  const args=['pr','--sources',scope,'--base',good,'--head',bad]
  const verdict=JSON.parse(cli(dir,1,...args,'--out','review'))
  assert.equal(verdict.diagnostics[0].file,file)
  assert.deepEqual(verdict,JSON.parse(cli(dir,1,...args,'--full')))
  const reader=['route','stock','Reserve','--model','review/model.json','--sources',scope]
  const text=cli(dir,1,...reader)
  assert(text.includes('invaria check --sources '+scope))
  assert(text.includes('WRITE via Reserve → Validate → Hold '+scope+'/inventory/hold.c'))
  fs.appendFileSync(path.join(dir,file),'\n')
  assert.match(cli(dir,2,...reader),/Stale model/)
})
test('multiple source directories retain relative imports, root ownership and analysis paths',t=>{
  const dir=temp(t)
  const {commit}=repository(dir,example('typescript'))
  const folders=['orders','inventory','catalog','ledger']
  for(const name of folders)fs.renameSync(path.join(dir,'src',name),path.join(dir,name))
  const policy=fs.readFileSync(path.join(dir,'invaria.json'),'utf8').replaceAll('src/','')
  const options=json({ecmascript:{paths:{'@inventory/*':['inventory/*']}}})
  const origin='orders/checkout.ts'
  const checkout=fs.readFileSync(path.join(dir,origin),'utf8').replace('../inventory/','@inventory/')
  const base=commit('packages',{'invaria.json':policy,'invaria.analysis.json':options,[origin]:checkout})
  const args=['--sources',folders.join(',')]
  const spec=JSON.parse(cli(dir,0,'draft',...args))
  assert.deepEqual(spec.modules,JSON.parse(policy).modules)
  assert.deepEqual(spec.entities.Stock,JSON.parse(policy).entities.stock)
  const m=compile(snapshot(dir,base,folders))
  assert.deepEqual(m.diagnostics,[])
  assert.equal(m.digest,snapshot(dir,undefined,folders.toReversed()).digest)
  assert.match(route(m,'stock','Reserve'),/CALL orders\/checkout\.ts:4/)
  const next=commit('bypass',{[origin]:`import {Stock} from '../ledger/data.ts'
${checkout.replace('return Reserve','Stock.clear(); return Reserve')}`})
  const result=JSON.parse(cli(dir,1,'pr',...args,'--base',base,'--head',next))
  assert.equal(result.diagnostics[0].rule,'OWNER_WRITE')
  assert.equal(result.diagnostics[0].file,origin)
  assert.throws(()=>review(snapshot(dir,base,folders),snapshot(dir,next,folders.slice(1))),/scope changed/)
  assert.match(cli(dir,2,'check',...args,'--out','inventory/docs'),/outside the source tree/)
  assert(!fs.existsSync(path.join(dir,'inventory/docs')))
})
test('scope cannot traverse, overlap, silently drop missing roots, read symlink ancestors or accept unknown files',t=>{
  for(const dirs of ['.','..','src/..','a/../b','/var','-path','src,src','src,src/core','app/.git',
      'a,','a,,b','.invaria','node_modules/lib','app\\root','src/**','guide.json','x'.repeat(1025)])
    assert.throws(()=>sourceDirectories(dirs),/directory/)
  const dir=temp(t)
  const {commit}=repository(dir,example('typescript'))
  const id=commit('start')
  for(const ref of [id,undefined])assert.throws(()=>snapshot(dir,ref,'src,absent'),/No source/)
  fs.symlinkSync(path.join(dir,'src'),path.join(dir,'linked'))
  assert.throws(()=>snapshot(dir,undefined,'linked/orders'),/symbolic/)
  fs.writeFileSync(path.join(dir,'src/orders/new.unseen'),'')
  assert.throws(()=>compile(snapshot(dir)),/No trusted source adapter/)
})
