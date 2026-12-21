import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { sample, checkout, catalog, readWrite, normal } from '../../test/fixture.mjs'
import { hash, json, snapshot } from '../../snapshot.mjs'

export const base=snapshot(sample)
export const api='src/inventory/index.ts', helper='src/inventory/receipts.ts', verifier='invaria.tests/retry.mjs'
export const expected='(id: string, sku: string, qty: number): boolean'
export const testCode=fs.readFileSync(new URL('./retry.mjs',import.meta.url),'utf8')
const value=file=>base.sources[file]
export const sourcePatches={
  good:{},
  order_read:{[checkout]:"import { stock } from '../ledger/index.ts'\n"+normal+
    "\nexport function availableForOrder(sku: string) {\n  return stock.get(sku) ?? 0\n}\n"},
  signature:{[api]:value(api).replace('sku: string, qty: number)','sku: string, qty: number, trace?: string)')},
  catalog_write:{[catalog]:readWrite},
  retry:{[api]:value(api).replace("  if (previous) return previous.state === 'held'\n",'')},
  helper:{[helper]:value(helper).replace('receipts.set(id,','receipts.set("x" + id,')},
  formatting:{[api]:value(api).replace('reserve(id: string,','reserve( id : string,\n  ')},
  test_edit:{}
}

export const boundaries={
  dependencies:{orderLedger:{from:['orders'],deny:['ledger']}},
  layers:[['store'],['orders','catalog'],['inventory','payments'],['ledger']],
  acyclic:true
}
export function specification(authority) {
  return {...JSON.parse(base.policy),...boundaries,contracts:{
    retry:{entity:'stock',entry:'reserve',signature:expected,verify:{
      intent:'同一订单重试只扣一次，数量冲突应拒绝，释放只退一次。',
      test:verifier,assertions:['initial','idempotent','mismatch','restore'],key:authority}}
  }}
}
export function specimen(scenario,authority) {
  assert(Object.hasOwn(sourcePatches,scenario))
  const sources={...base.sources,...sourcePatches[scenario]}
  const tests={[verifier]:testCode+(scenario==='test_edit'?'\n// Re-reviewed retry fixture.\n':'')}
  return {...base,sources,tests,policy:json(specification(authority)),digest:hash(json([sources,tests,authority]))}
}
export function trustedFixtures() {
  const {authority,observations,proofs}=JSON.parse(fs.readFileSync(new URL('./receipts.json',import.meta.url)))
  return {observations,proofs,authority,build:(scenario='good')=>({...specimen(scenario,authority),proofs:json(proofs)})}
}

// Only fixed, versioned fixtures reach this executor. Do not parameterize it
// with checkout paths or candidate code. The gate only verifies signed data.
export function observeFixture(scenario) {
  const {sources,tests}=specimen(scenario,'test')
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-retry-'))
  try {
    for(const [name,text] of Object.entries({...sources,...tests})) {
      const file=path.join(cwd,name)
      fs.mkdirSync(path.dirname(file),{recursive:true})
      fs.writeFileSync(file,text,{flag:'wx'})
    }
    const output=execFileSync(process.execPath,['--permission','--allow-fs-read='+cwd,verifier],
      {cwd,encoding:'utf8',timeout:15000,env:{LC_ALL:'C.UTF-8',NODE_DISABLE_COMPILE_CACHE:'1'}})
    return JSON.parse(output)
  } finally { fs.rmSync(cwd,{recursive:true,force:true}) }
}
