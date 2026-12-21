import assert from 'node:assert/strict'
import test from 'node:test'
import {compile} from '../model.mjs'
import {api,client,goMethodFixture} from './go-method-cases.mjs'
import {goMethods} from './go-method-runtime.mjs'

test('Go method values and expressions match actual SDK calls for both receiver choices',()=>{
  const records=new Map()
  goMethods((id,row)=>records.set(id,row))
  assert.equal(records.size,goMethodFixture().probes.length)
  const get=id=>records.get('go-method/'+id)
  assert.equal(get('Alias').lookup,'20:9')
  assert.equal(get('ReflectedAlias').spelling,'60:9')
  assert.equal(get('ReflectedAlias').lookup,'61:11')
  assert.equal(get('BoundMixedAlias').spelling,'142:7')
  assert.match(get('BatchSlice').detail,/CallSlice/)
  assert.match(get('MissingContract').detail,/Audited\.Take/)
})

function ownerPath(body){
  const input=goMethodFixture()
  const policy=JSON.parse(input.policy)
  policy.entities.stock.public=['Reserve']
  input.policy=JSON.stringify(policy)
  input.sources[client]='package orders\nimport "inventory"\nfunc Checkout()bool{return inventory.Reserve("tea",3)}\n'
  input.sources[api]=input.sources[api].replace('import "ledger"','import ("ledger"; r "reflect")')+`
type Port interface{Take(string,int)bool}
func Reserve(k string,n int)bool{
  var p Port=&Writer{}
  ${body}
}
`
  return compile(input)
}

test('a verified reflected method expression creates an owner path, a type mismatch cannot',()=>{
  const body='return r.ValueOf(Port.Take).Call([]r.Value{r.ValueOf(p),r.ValueOf(k),r.ValueOf(n)})[0].Bool()'
  const good=ownerPath(body)
  assert.deepEqual(good.diagnostics,[])
  assert(good.entities[0].paths[0])
  const bad=ownerPath(body.replace('r.ValueOf(n)','r.ValueOf(int32(n))'))
  assert(bad.diagnostics.some(d=>d.rule==='UNRESOLVED'&&d.proof?.kind==='reflection'))
  assert.equal(bad.entities[0].paths[0],null)
  assert(!bad.facts.calls.some(c=>c.from===api+'#Reserve'))
})

test('a failed reflective call cannot erase a private reference or create a call edge',()=>{
  const input=goMethodFixture()
  input.sources[client]=`package orders
import ("inventory";r "reflect")
type Port interface{Take(string,int)bool}
func Checkout(){
  var p Port=&inventory.Writer{}
  r.ValueOf(p.Take).Call(nil)
}
`
  const m=compile(input)
  assert.deepEqual(m.diagnostics.map(d=>d.rule).sort(),['PRIVATE_ENTRY','UNRESOLVED'])
  assert(!m.facts.calls.some(c=>c.file===client))
})

test('a non-SDK ValueOf cannot prove the receiver even when the function names coincide',()=>{
  const input=goMethodFixture()
  input.sources[client]=`package orders
import ("inventory";r "reflect")
type Port interface{Take(string,int)bool}
func ValueOf(any)r.Value{return r.ValueOf(&inventory.Writer{})}
func Checkout(){
  var p Port=inventory.Guard{}
  r.ValueOf(Port.Take).Call([]r.Value{ValueOf(p),r.ValueOf("tea"),r.ValueOf(3)})
}
`
  const m=compile(input)
  assert(m.diagnostics.some(d=>d.line===7&&d.rule==='UNRESOLVED'&&d.proof?.kind==='reflection'))
  assert(!m.facts.calls.some(c=>c.file===client&&c.to.startsWith(api+'#')))
})
