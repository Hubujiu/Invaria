// A synthetic fan-in benchmark, kept separate from measurements on real code.
// Exercise a busy edge (85 callers), many modules and many internal helpers.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { encode } from 'gpt-tokenizer/encoding/o200k_base'
import { snapshot, hash, json } from '../snapshot.mjs'
import { compile } from '../model.mjs'
import { route } from '../route.mjs'
import { root } from './fixture.mjs'
const project=path.join(root,'examples/polyglot/typescript')

export function scale(out) {
  const sample=snapshot(project)
  const config=JSON.parse(sample.policy)
  const labels=JSON.parse(sample.guide)
  const sources={...sample.sources}
  for(let i=1;i<=27;i++){
    const num=String(i).padStart(2,'0')
    const id='branch'+num
    config.modules[id]='src/'+id
    labels[id]={title:'门店 '+num,text:'测试门店 '+num+' 在提交订单时通过库存中心预留商品。'}
    const count=i===1?85:1
    const lines=["import { Reserve } from '../inventory/api.ts'"]
    for(let j=0;j<count;j++) {
      const args='(sku: string, qty: number)'
      const name='request'+j
      lines.push('export function '+name+args+' { return '+name+'_1(sku, qty) }')
      for(let k=1;k<=12;k++){
        const target=k===12?'Reserve':name+'_'+(k+1)
        lines.push('function '+name+'_'+k+args+' { return '+target+'(sku, qty) }')
      }
    }
    sources['src/'+id+'/checkout.ts']=lines.join('\n')+'\n'
  }
  const policy=json(config)
  const trial=compile({sources,policy})
  for(const n of trial.modules) labels[n.id].digest=n.digest
  const guide=json(labels)
  const digest=hash(JSON.stringify(Object.entries({...sources,'invaria.json':policy,'guide.json':guide})
    .sort(([a],[b])=>a<b?-1:1)))
  const m=compile({sources,policy,guide,digest},trial.facts)
  assert.deepEqual(m.diagnostics,[])
  assert(m.modules.every(n=>n.note.state==='current'))
  const {internalCalls,calls}=m.counts
  const text=route(m,'stock','Reserve','src/branch01/checkout.ts#request84_12')
  assert(text.includes('request84_12'))
  const full=Object.entries(m.sources).map(([f,t])=>f+'\n'+t).join('\n')
  const result={sample:'synthetic TypeScript fan-in',encoding:'o200k_base',modules:m.modules.length,
    ...m.counts,externalCalls:calls-internalCalls,foldedFraction:internalCalls/calls,
    busiestEdge:Math.max(...m.edges.map(e=>e.evidence.length)),fullTokens:encode(full).length,
    routeTokens:encode(text).length,routeFiles:new Set([...text.matchAll(/(src\/[\w/.-]+):\d+/g)].map(a=>a[1])).size}
  assert(result.foldedFraction>.9 && result.routeFiles<result.files && result.routeTokens<result.fullTokens/10)
  fs.writeFileSync(path.join(out,'scale.json'),json(result))
  fs.writeFileSync(path.join(out,'scale-route.txt'),text)
  console.log('Measured',JSON.stringify(result))
  return m
}
