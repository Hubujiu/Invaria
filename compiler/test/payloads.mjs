
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { root } from './fixture.mjs'
import { snapshot } from '../snapshot.mjs'
import { compile } from '../model.mjs'
import { review } from '../pr.mjs'
import { verdict } from '../verdict.mjs'

const base=snapshot(path.join(root,'examples/polyglot/python'))
const ledger='src/ledger/data.py', client='src/orders/ref.py', owner='src/inventory/api.py'
function modify(source,extra={}) {
  return {...base,sources:{...base.sources,[client]:'from ledger.data import Stock\n'+source+'\n',...extra}}
}
test('Python nested values borrowed by subscript, get, values or a shallow copy cannot be silently mutated',()=>{
  const setup='Stock = {"tea": {"count": 12}}\n'
  for (const value of ['Stock.get("tea")','Stock["tea"]','next(iter(Stock.values()))','Stock.copy()["tea"]',
      'next(iter(Stock.items()))[1]','Stock.__getitem__("tea")']) {
    const source='row = '+value+'\nrow["count"] = 0'
    // Trusted mutation fixture only. Analysis must never run the target.
    const cp=spawnSync(process.env.INVARIA_PYTHON||'python3',['-I','-S','-c',
      setup+source+'\nprint(Stock["tea"]["count"])'],{encoding:'utf8'})
    assert.equal(cp.status,0,cp.stderr)
    assert.equal(cp.stdout.trim(),'0')
    const model=compile(modify(source,{[ledger]:setup}))
    assert(model.diagnostics.some(d=>d.file===client && d.line===2 && d.rule==='UNCERTAIN'),value)
    assert.equal(verdict(model).exit,1)
  }
})
test('Python payload uncertainty flows from owner-side writes to readers across modules, independent of file order',()=>{
  for(const change of ['Stock["tea"] = row','Stock.update(tea=row)','Stock.update({"tea":row})',
    'Stock.__setitem__("tea", row)','Stock.setdefault("milk", row)','Stock |= {"tea": row}']){
    const after=modify('p = Stock.get("tea")\np["count"] = 0',{
      [owner]:base.sources[owner]+'\nrow = {"count": 12}\n'+change+'\n'
    })
    const model=review(base,after)
    assert(model.pr.added.some(d=>d.rule==='UNCERTAIN' && d.file===client && d.line===2),change)
    assert.equal(verdict(model).exit,1)
  }
})
test('Python primitive balances, lengths, independent copies and unrelated stores preserve the clean gate',()=>{
  const contents='x=Stock.get("tea",0)\nother = Stock.copy()\nother["tea"]=0\nassert "tea" in Stock and len(Stock)'
  const model=compile(modify(contents,{
    [owner]:base.sources[owner]+'\nStock.update({"milk": 3})\nStock["milk"] += 1\nother={"row":[]}\nother["row"].append(5)\n'
  }))
  assert.deepEqual(model.diagnostics,[])
  const risky=compile(modify('assert len(Stock) and "tea" in Stock',{[ledger]:'Stock = {"tea": []}'}))
  assert(!risky.diagnostics.some(d=>d.file===client))
})
test('TypeScript any, unchecked assertions and mutable aliases cannot make object payloads look scalar',()=>{
  const ts=snapshot(path.join(root,'examples/polyglot/typescript'))
  const api='src/inventory/api.ts',order='src/orders/alias.ts'
  for(const expr of ['row as any','row as unknown as number','disguised','unknownValue']){
    const sources={...ts.sources,
      [api]: 'import { Stock as DB } from "../ledger/data.ts"\n'+ts.sources[api]+
        '\nconst row={qty:12}; const disguised=row as unknown as number; const unknownValue:any=row;\nDB.set("tea",'+expr+')\n',
      [order]:'import { Stock } from "../ledger/data.ts"\nconst row:any=Stock.get("tea"); row.qty=0'
    }
    const model=compile({...ts,sources})
    assert(model.diagnostics.some(d=>d.file===order && d.rule==='UNCERTAIN'),expr)
    assert(model.diagnostics.some(d=>d.file===api && d.rule==='UNCERTAIN'),expr)
    assert(!model.diagnostics.some(d=>d.rule==='UNRESOLVED'),expr)
  }
})
