import assert from 'node:assert/strict'
import test from 'node:test'
import {navigatorFor} from '../query.mjs'
import {selectVariant} from '../verdict.mjs'

// Count actual fact/diagnostic accesses, not elapsed time. Keys, interleaved
// kinds and repeated occurrences are intentional. Aliasing a cursor from
// another view would produce a plausible but incorrect page.
function fixture(){
  let touches=0
  const watch=items=>new Proxy(items,{get(array,key){
    if(typeof key==='string' && /^\d+$/.test(key))touches++
    return array[key]
  }})
  const src='src/orders/cart.ts',dst='src/inventory/api.ts'
  const from=src+'#place',to=dst+'#reserve',binding=dst+'#stock'
  const calls=[],accesses=[],references=[],diagnostics=[],expected=[]
  for(let line=1;line<=512;line++) {
    const at={file:src,line,column:1,from}
    const expansion={...at,proof:{kind:'macro',detail:'USE',occurrence:2}}
    calls.push({...at,to},{...expansion,to})
    references.push({...at,to,context:'callback',container:'handler'})
    const kind=line%2?'write':'read'
    accesses.push({...at,binding,kind,method:kind})
    diagnostics.push({...expansion,id:'d'+line,variant:'default'},{...expansion,id:'f'+line,variant:'fast'})
    expected.push([line,'call'],[line,'reference'],[line,kind],[line,'call','d'+line])
  }
  const facts={calls:watch(calls),accesses:watch(accesses),references:watch(references),symbols:[
    {id:from,file:src,name:'place',kind:'function'},{id:to,file:dst,name:'reserve',kind:'function'},
    {id:binding,file:dst,name:'stock',kind:'state'}]}
  const model={schema:2,variant:'default',variants:[{variant:'fast',facts}],checks:[{id:'default'},{id:'fast'}],
    modules:[{id:'orders',files:[src]},{id:'inventory',files:[dst]}],sources:{[src]:'f\n'.repeat(512),[dst]:'...'},
    entities:[{id:'stock',owner:'inventory',binding,targets:[to],entries:[to]}],
    facts,diagnostics:watch(diagnostics.reverse())}
  return {model,src,dst,from,to,expected,reset:()=>{touches=0},touches:()=>touches}
}

test('sparse reference cursors page out of order without rescanning all facts or all diagnostics',()=>{
  const {model,dst,expected,touches,reset}=fixture()
  const nav=navigatorFor(model)
  for(const offset of [1990,0,128,127,1,256,2047,2048,7,900,1442,120,2046,128,1000001]){
    reset()
    const result=nav.refs({target:dst,limit:19,offset})
    assert.equal(result.total,expected.length)
    assert.equal(result.next,offset+19<expected.length?offset+19:undefined)
    assert.deepEqual(result.rows.map(r=>[r.line,r.kind,...r.findings??[]]),expected.slice(offset,offset+19))
    if(offset!==1990)assert(touches()<850,`unexpected ${touches()} fact reads for offset ${offset}`)
  }
})

test('switching targets, kinds, peer modules or direction evicts the previous cursor but retains other builds',()=>{
  const {model,src,dst,from,to,touches,reset}=fixture()
  const nav=navigatorFor(model)
  const fast=navigatorFor(selectVariant(model,'fast'))
  const options={target:dst,offset:1219,limit:1}
  const peek=(nav,id)=>assert.deepEqual(nav.refs(options).rows[0].findings,[id])
  peek(nav,'d305')
  peek(fast,'f305')
  reset()
  peek(nav,'d305')
  assert(touches()<850)
  for(const [arg,n] of [[{target:to},1536],[{target:from,direction:'out'},2048],
    [{target:src,direction:'out',module:'inventory'},2048],[{target:dst,direction:'out'},0],
    [{target:dst,kind:'write'},256],[{target:dst,module:'inventory'},0],[{target:dst,kind:'reference'},512],
    [{target:dst,module:'orders'},2048]]) {
    assert.equal(nav.refs(arg).total,n)
    reset()
    peek(nav,'d305')
    assert(touches()>=2048,'a snapshot must not keep a growing cache of old query keys')
    reset()
    peek(fast,'f305')
    assert(touches()<850)
  }
})

test('a caller that takes a function address is never returned as a confirmed call',()=>{
  const {model,src,dst,from,to}=fixture()
  const viewed={...model,facts:{...model.facts,calls:[],accesses:[]}}
  const nav=navigatorFor(viewed)
  assert.equal(nav.refs({target:to,kind:'reference'}).total,512)
  assert.equal(nav.refs({target:dst,kind:'call'}).total,0)
  assert.equal(nav.refs({target:src,direction:'out',kind:'call'}).total,0)
  assert.equal(nav.impact({target:to}).rows[0].kind,'reference')
  assert.equal(nav.trace({start:from,end:to}).found,false)
  assert.equal(nav.trace({start:from,end:'stock'}).found,false)
})
