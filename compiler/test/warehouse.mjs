// Assemble reviewed fixtures into one tree and one policy. No graph/call edges.
// A deterministic regression corpus, not a generated business architecture.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { root } from './fixture.mjs'
import { snapshot, json } from '../snapshot.mjs'
import { variations } from './variations.mjs'

const domains = {
  interop:['Bulk','批发商品'], csharp:['Parts','维修配件'], kotlin:['Drinks','饮品'],
  scala:['Seasonal','应季商品'], swift:['Apparel','服装'], php:['Gifts','礼品'],
  ruby:['Books','图书'], lua:['Samples','样品'], dart:['Toys','玩具']
}
const example = lang => path.join(root,'examples/polyglot',lang)

export function warehouse(dir) {
  fs.cpSync(example('mixed'),dir,{recursive:true})
  const start = snapshot(dir), policy = JSON.parse(start.policy)
  policy.modules.catalog = 'src/catalog'
  const js = 'src/orders/checkout.ts', py = 'src/orders/returning.py'
  const java = 'src/orders/Counter.java', go = 'src/orders/ship.go'
  const sources = start.sources
  const violations = {
    [js]: "import { Stock } from '../ledger/web.js'\n" + sources[js].replace('  return','  Stock.set(sku, 0)\n  return'),
    [py]: 'from ledger.quarantine import Returned\n' + sources[py].replace('    return','    Returned[sku] = 0\n    return'),
    [java]: sources[java].replace('        return','        ledger.Display.Shelf.remove(sku);\n        return'),
    [go]: sources[go].replace('import "packing"','import "packing"\nimport "ledger"').replace('\treturn','\tledger.Boxes[size]--\n\treturn')
  }
  const expected = {[js]:'stock', [py]:'quarantine', [java]:'shelf', [go]:'boxes'}
  for(const [lang,[symbol,goods]] of Object.entries(domains)){
    const id = symbol.toLowerCase()
    const rename = s => s.replaceAll('Stock',symbol).replaceAll('Reserve','Reserve'+symbol)
      .replaceAll('预留库存','预留'+goods)
    for(const [file,body] of Object.entries(snapshot(example(lang)).sources)){
      const dest = path.join(dir,file)
      assert(!fs.existsSync(dest),'file collision '+file)
      fs.mkdirSync(path.dirname(dest),{recursive:true})
      fs.writeFileSync(dest,rename(body))
      if (file.startsWith('src/orders/')) {
        violations[file] = rename(variations(lang,body).direct)
        expected[file] = id
      }
    }
    policy.entities[id] = {binding:'ledger#'+symbol,owner:'inventory',public:['Reserve'+symbol]}
  }
  fs.writeFileSync(path.join(dir,'invaria.json'),json(policy))
  fs.copyFileSync(new URL('./warehouse-guide.json',import.meta.url),path.join(dir,'guide.json'))
  return { violations,expected }
}
