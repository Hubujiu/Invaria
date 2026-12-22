import fs from 'node:fs'
import path from 'node:path'
import { snapshot } from '../core/snapshot.mjs'
import { repo } from '../test/helpers.mjs'

// Compose the mixed-language examples with distinct declaration names. No
// expected relationships are supplied to the analyzer.
export function warehouse() {
  const dir = name=>path.join(repo,'examples/polyglot',name)
  const {sources} = snapshot(dir('mixed'))
  const policy = JSON.parse(fs.readFileSync(path.join(dir('mixed'),'invaria.json'),'utf8'))
  policy.modules.catalog='src/catalog'
  const domains = {interop:['Bulk','批发商品'],csharp:['Parts','维修配件'],kotlin:['Drinks','饮品'],
    scala:['Seasonal','应季商品'],swift:['Apparel','服装'],php:['Gifts','礼品'],
    ruby:['Books','图书'],lua:['Samples','样品'],dart:['Toys','玩具']}
  for (const [name,[symbol,label]] of Object.entries(domains)) {
    const files = snapshot(dir(name)).sources
    for (const [file,body] of Object.entries(files)) {
      if (Object.hasOwn(sources,file)) throw Error('File collision '+file)
      sources[file] = body.replaceAll('Stock',symbol).replaceAll('Reserve','Reserve'+symbol)
        .replaceAll('预留库存','预留'+label)
    }
    policy.entities[symbol.toLowerCase()] = {binding:'ledger#'+symbol,owner:'inventory',public:['Reserve'+symbol]}
  }
  return { ...sources,'invaria.json':policy }
}

export const batchFile = i=>'src/orders/batch'+String(i).padStart(3,'0')+'.ts'
export function callers() {
  return Object.fromEntries(Array.from({length:160},(_,i)=>[batchFile(i),
    "import {Reserve} from '../inventory/api.ts'\nexport function batch"+i+"(){\n"+"  Reserve('tea',1)\n".repeat(125)+"}\n"]))
}
