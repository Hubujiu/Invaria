import path from 'node:path'
import {root} from './fixture.mjs'
import {snapshot} from '../snapshot.mjs'

const forms={
  csharp:['Inventory.Reserve(sku, qty)',name=>'(bool)typeof(Inventory).GetMethod('+name+').Invoke(null, new object[] {sku, qty})',
    '"Res"+sku.ToString()'],
  ruby:['Inventory.Reserve(sku, qty)',name=>'Inventory.public_send('+name+', sku, qty)','sku.to_s.to_sym'],
  php:['Inventory::Reserve($sku, $qty)',name=>'call_user_func([Inventory::class, '+name+'], $sku, $qty)','$sku']
}
export const reflective=Object.keys(forms)
export function project(lang,action) {
  const [original,form,dynamic]=forms[lang]
  const input=snapshot(path.join(root,'examples/polyglot',lang))
  const file=Object.keys(input.sources).find(f=>f.startsWith('src/orders/'))
  const name=action===null?dynamic:lang==='ruby'?':'+action:"'"+action+"'"
  const call=form(lang==='csharp'&&action?JSON.stringify(action):name)
  const before=input.sources[file]
  input.sources[file]=before.replace(original,call)
  if(input.sources[file]===before)throw Error('Stale '+lang+' reflection fixture')
  return {input,file}
}
