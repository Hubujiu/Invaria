
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { snapshot } from '../snapshot.mjs'
import { compile } from '../model.mjs'
import { review } from '../pr.mjs'
import { verdict } from '../verdict.mjs'
import { draft } from '../architecture.mjs'
import { route } from '../route.mjs'
import { root } from './fixture.mjs'

const policy=snapshot(path.join(root,'examples/polyglot/javascript')).policy
const ledger='src/ledger/data.cjs', api='src/inventory/api.cjs', file='src/orders/checkout.cjs'
const order="const lib = require('../inventory/api.cjs')\nfunction Checkout(sku, n){ return lib.Reserve(sku,n) }\nmodule.exports = {Checkout}"
const sources={
  [ledger]:'const Stock = new Map([["tea",12]])\nmodule.exports = { Stock, units: Stock }',
  [api]:[
    "const { units: stock } = require('../ledger/data.cjs')",
    'function Hold(sku, n){ const left=stock.get(sku)||0; if(left<n)return false; stock.set(sku,left-n); return true }',
    'function Reserve(sku, n){ return n>0 && Hold(sku,n) }',
    'exports.Reserve = Reserve', 'exports.Hold = Hold'
  ].join('\n'),
  'src/catalog/show.cjs':"const view = require('../ledger/data.cjs')\nfunction Available(){return view['Stock'].get('tea')}\nmodule.exports.Available=Available",
  [file]:order
}
const base={sources,policy}
const mutate=code=>({...base,sources:{...sources,[file]:order.replace('return lib.',code+'; return lib.')}})

test('CommonJS uses physical exports, destructured require aliases and a typed owner path, checked against Node', t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'interop-js-'))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const bad=mutate("require('../ledger/data.cjs').Stock.set(sku,0)")
  for(const change of [base,bad]){
    for(const [name,body] of Object.entries(change.sources)){
      fs.mkdirSync(path.dirname(path.join(tmp,name)),{recursive:true})
      fs.writeFileSync(path.join(tmp,name),body)
    }
    const proc=spawnSync(process.execPath,['-e',
      "const {Checkout}=require('./"+file+"');const {Available}=require('./src/catalog/show.cjs');"+
      "console.log(Available(),Checkout('tea',3),Available())"],{cwd:tmp,encoding:'utf8'})
    assert.equal(proc.status,0,proc.stderr)
    assert.equal(proc.stdout.trim(),change===base?'12 true 9':'12 false 0')
  }
  const model=compile(base)
  assert.deepEqual(model.diagnostics,[])
  assert.equal(model.counts.calls,2)
  assert.equal(model.facts.exports[ledger+'#units'],ledger+'#Stock')
  assert.deepEqual(draft(model.facts,model.sources).entities.Stock,JSON.parse(policy).entities.stock)
  assert.match(route(model,'stock','Reserve'),/WRITE via Reserve → Hold src\/inventory\/api.cjs:2/)
  const pr=review(base,bad)
  assert.deepEqual(pr.diagnostics.map(d=>[d.rule,d.line,d.column]),[['OWNER_WRITE',2,28]])
  assert.equal(verdict(pr).exit,1)
  assert.equal(verdict(review(bad,base)).exit,0)
})
test('CommonJS names, shadows, namespace reads, private imports and immutable aliases retain declaration identities',()=>{
  for(const ext of ['cjs','js']){
    const run=(body)=>compile({policy,sources:Object.fromEntries(Object.entries({...sources,[file]:body+'\n'+order})
      .map(([key,src])=>[key.replaceAll('.cjs','.'+ext),src.replaceAll('.cjs','.'+ext)]))})
    const alias="const { Stock: S } = require('../ledger/data.cjs'); const ref=S;"
    for(const [code,rule] of [
      [alias+' function f(S){ S.clear() } ref.has("tea")',null],
      [alias+' ref.clear()','OWNER_WRITE'],
      ["const ns=require('../ledger/data.cjs'); ns.units.delete('tea')",'OWNER_WRITE'],
      ["const db=require('../ledger/data.cjs'); const key='Stock'; db[key].clear()",'OWNER_WRITE'],
      ["const S=require('../ledger/data.cjs').Stock; S.clear()",'OWNER_WRITE'],
      ["const { Hold: hidden } = require('../inventory/api.cjs'); hidden('tea',-2)",'PRIVATE_ENTRY'],
      ["const db=require('../ledger/data.cjs'); const d=db.Stock; d.get('tea')",null],
      ["const db=require('../ledger/data.cjs'); const f=db.Stock.clear; f()",'UNCERTAIN']
    ]){
      const m=run(code)
      assert.deepEqual(m.diagnostics.map(d=>d.rule),rule?[rule]:[],code+' '+JSON.stringify(m.diagnostics))
    }
  }
})
test('dynamic CommonJS loading, shadowed loaders, export replacement and escaping module objects stop the gate',()=>{
  for(const code of [
    "const name='../ledger/data.cjs'; const db=require(name)",
    "const db=require('../ledger/data.cjs'); function f(key){db[key].clear()}",
    "const db=require('../ledger/data.cjs'); const copy=db; copy.Stock.clear()",
    "const db=require('../ledger/data.cjs'); db.Stock = new Map()",
    "const { ...db }=require('../ledger/data.cjs'); db.Stock.clear()",
    "const get=require; get('../ledger/data.cjs').Stock.clear()",
    "const http=require('node:http')",
    "function f(require){ return require('../ledger/data.cjs') }",
    "Object.assign(exports, {x:1})", 'module.exports = {thing:1}',
    "require('../ledger/data.cjs').unknown()"
  ]){
    const m=compile({...base,sources:{...sources,[file]:order+'\n'+code}})
    assert.equal(verdict(m).exit,1,code)
    assert(m.diagnostics.some(d=>d.status==='unknown'),code)
  }
})
