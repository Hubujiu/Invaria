// A named function value, an internal method and a genuine conditional.
// These same sources are compiled with five real language runtimes.
import path from 'node:path'
import {snapshot} from '../snapshot.mjs'
import {root} from './fixture.mjs'

const examples={
  kotlin:{
    binding:'val',target:'Inventory::',select:'if (qty > 0) X else Y',call:'action.invoke(sku, qty)',
    before:'return Reserve(sku, qty)',mutable:'var'
  },
  scala:{
    binding:'val',target:'Inventory.',suffix:' _',select:'if (qty > 0) X else Y',call:'action.apply(sku, qty)',
    before:'Inventory.Reserve(sku, qty)',mutable:'var'
  },
  swift:{
    binding:'let',target:'Inventory.',select:'qty > 0 ? X : Y',call:'action(sku, qty)',
    before:'return Inventory.Reserve(sku, qty)',mutable:'var'
  },
  dart:{
    binding:'final',target:'inventory.',select:'qty > 0 ? X : Y',call:'action.call(sku, qty)',
    before:'return inventory.Reserve(sku, qty);',mutable:'var'
  },
  lua:{
    binding:'local',target:'inventory.',select:'qty > 0 and X or Y',call:'action(sku, qty)',
    before:'return inventory.Reserve(sku, qty)'
  }
}
export const callableLanguages=Object.keys(examples)
export function callable(lang,choice,change) {
  const item=examples[lang],input=snapshot(path.join(root,'examples/polyglot',lang))
  const file=Object.keys(input.sources).find(f=>f.startsWith('src/orders/'))
  if(lang==='kotlin') {
    const api='src/inventory/Inventory.kt'
    input.sources[api]=input.sources[api].replace('/**','object Inventory {\n/**')+'}\n'
    input.sources[file]=input.sources[file].replace('import inventory.Reserve','import inventory.Inventory')
  }
  const term=lang==='dart'?';':''
  const target=name=>item.target+name+(item.suffix??'')
  const expr=choice==='choice'?item.select.replace('X',target('Reserve')).replace('Y',target('Hold')):
    target(choice)
  const call=(lang==='scala'?'':'return ')+item.call+term
  const declaration=item.binding+' action = '+expr+term
  const body=[declaration,call]
  if(change==='arity')body[1]=call.replace('sku, qty','sku')
  if(change==='escape')body.splice(1,0,'publish(action)'+term)
  if(change==='mutate'){
    if(item.mutable)body[0]=declaration.replace(item.binding,item.mutable)
    body.splice(1,0,'action = '+target('Hold')+term)
  }
  if(change==='effect')body[0]=declaration.replace('qty > 0',item.target.split(/[:.]/)[0]+'.Hold(sku, qty)')
  if(change==='shadow')body.unshift((lang==='lua'?'local':item.binding)+' '+item.target.split(/[:.]/)[0]+' = other'+term)
  const before=input.sources[file]
  input.sources[file]=before.replace(item.before,body.join('\n    '))
  if(before===input.sources[file])throw Error('Stale '+lang+' callback example')
  return {input,file}
}
