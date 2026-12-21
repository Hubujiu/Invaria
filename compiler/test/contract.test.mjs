import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { compile } from '../model.mjs'
import { project } from '../architecture.mjs'
import { review } from '../pr.mjs'
import { verdict } from '../verdict.mjs'
import { hash, json, snapshot } from '../snapshot.mjs'
import { route } from '../route.mjs'
import { sample, root } from './fixture.mjs'

const owner = 'src/owner/api.js'
const inv = snapshot(sample)
const entry = json({
  modules:{ledger:'src/ledger', owner:'src/owner', orders:'src/orders'},
  entities:{ a:{binding:'ledger#A',owner:'owner',public:['first']},
    b:{binding:'ledger#B',owner:'owner',public:['second']} }
})
const input = { policy:entry, sources:{
  'src/ledger/state.js':"export const A=new Map([['x',1]])\nexport const B=new Map([['x',1]])",
  [owner]: "import {A,B} from '../ledger/state.js'\n"+
    "function helper(){ B.clear() }\nexport function first(){ A.clear() }\nexport function second(){ helper() }",
  'src/orders/main.js':"import {first,second} from '../owner/api.js'\nfirst(); second()"
}}
const moved = { ...input, sources:{...input.sources,[owner]:input.sources[owner].replace('A.clear()','A.clear(); helper()')} }
const shared = compile(moved)
const tools = (args) => spawnSync(process.execPath,['compiler/cli.mjs',...args],{cwd:root,encoding:'utf8'})
test('a public entry cannot borrow the same owner’s other entity through a helper',()=>{
  const expected = [['ENTRY_SCOPE','b',owner,3]]
  assert.deepEqual(shared.diagnostics.map(d=>[d.rule,d.entity,d.file,d.line]),expected)
  const [d] = shared.diagnostics
  assert.equal(d.status,'violation')
  assert.equal(d.trace[0].line,3)
  assert.equal(d.trace.at(-1).line,2)
  assert(shared.edges.find(e=>e.to==='owner').evidence[0].breach)
  const p = JSON.parse(entry)
  p.entities.b.public.push('first')
  const allowed = project({...moved,policy:json(p)},shared.facts)
  assert.equal(verdict(allowed).exit,0)
  assert.match(route(allowed,'b','first'),/WRITE via first → helper/)
})
test('base policy catches a new cross-entity path and cannot be waived by widening its entry list',()=>{
  const p=JSON.parse(entry)
  p.entities.b.public.push('first')
  const m=review(input,{...moved,policy:json(p)})
  assert.equal(verdict(m).exit,1)
  assert.equal(m.pr.added[0].rule,'ENTRY_SCOPE')
  assert.deepEqual(m.pr.policy.candidate,[])
  assert(m.pr.policy.requiresApproval)
})
test('repeated JSON keys are rejected even via unicode escapes and arrays are type checked',()=>{
  for (const key of ['"owner"','"\\u006fwner"']) {
    assert.throws(()=>project({...input,policy:entry.replace('"owner": "owner"',key+': "orders", "owner": "owner"')},shared.facts),
      /duplicate.*owner/i)
  }
  assert.throws(()=>project({...input,policy:entry.replace('"src/owner"','[["src/owner"]]')},shared.facts),/invalid/)
})
test('removing the last proven write path requires investigation even if the exported entry still exists',()=>{
  const m=review(input,{...input,sources:{...input.sources,[owner]:input.sources[owner].replace('B.clear()','B.has("x")')}})
  assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.entity,d.line]),[['LOST_WRITE_PATH','b',4]])
  assert.equal(verdict(m).exit,1)
})
test('reader rejects corrupted model or non-matching external digest before showing any snippet',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-contract-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const file=path.join(dir,'model.json'), model=compile(inv)
  const args=['route','stock','reserve','--model',file,'--root',sample]
  fs.writeFileSync(file,json(model))
  const pin=hash(fs.readFileSync(file))
  assert.equal(tools([...args,'--sha256',pin]).status,0)
  assert.equal(tools([...args,'--sha256','0'.repeat(64)]).status,2)
  for(const change of [
    m=>{m.sources['src/inventory/index.ts']+='// changed'},
    m=>{m.diagnostics.push({status:'bogus'})},
    m=>{m.entities[0].owner='orders'},
    m=>{m.facts.calls=[]},
    m=>{delete m.integrity}
  ]){
    const next=structuredClone(model)
    change(next)
    fs.writeFileSync(file,json(next))
    const result=tools(args)
    assert.equal(result.status,2)
    assert.equal(result.stdout,'')
    assert.match(result.stderr,/integrity/i)
  }
})
test('compiler resolves extensionless directory imports and emitted JS specifiers back to local TS',()=>{
  const changed=Object.fromEntries(Object.entries(inv.sources).map(([file,text])=>[
    file,text.replaceAll("/index.ts'","'").replaceAll(".ts'",".js'")
  ]))
  const m=compile({...inv,sources:changed})
  assert.deepEqual(m.diagnostics,[])
  assert.match(route(m,'stock','reserve'),/WRITE via reserve → hold/)
})
