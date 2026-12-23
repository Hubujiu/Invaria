import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {native} from '../plugins/builtin/languages/native.mjs'
import {python} from '../plugins/builtin/python.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const file='src/build.go'
const id=name=>file+'#'+name
const go=native.find(p=>p.manifest.id==='lang-go')
const pool=new WorkerPool()
test.after(()=>pool.close())
const parse=source=>pool.run(async()=> (await go.parse({files:{[file]:source},options:{}})).byFile[file])
const calls=(ir,name)=>ir.calls.filter(c=>c.from===id(name))
const sites=(source,queries)=>pool.run(async()=>(await python('queries',{source,queries},'go')).matches)
const header=`package data
var touched = map[int]int{}
var unrelated = map[int]int{}
func tick() int { touched[1]=1; return 2 }
func n_w(x int) int { unrelated[1]=1; return x }
type Box struct { value int }
`
const queries={
  allocated:'(call_expression function: (identifier) @site (#eq? @site "new"))',
  altered:'(call_expression function: (identifier) @site (#eq? @site "n_w"))',
  named:'(call_expression function: (identifier) @fn arguments: (argument_list (type_identifier) @site) (#eq? @fn "new"))',
  slice:'(call_expression function: (identifier) @fn arguments: (argument_list (slice_type) @site) (#eq? @fn "new"))',
  pointer:'(call_expression function: (identifier) @fn arguments: (argument_list (pointer_type) @site) (#eq? @fn "new"))'
}
function locate(code,needle) {
  return code.split('\n').flatMap((line,i)=>{
    const out=[]
    for(let k=0;(k=line.indexOf(needle,k))>=0;k+=needle.length) out.push((i+1)+':'+(k+1))
    return out
  }).sort()
}
const mixed=(header+`func Run() {
    box := new(Box)
    box.value = 1
    _ = new(tick())
    _ = new(new(new(int)))
    _ = new(new([]byte))
    _ = new(*Box)
    _ = new(8 * tick() + tick())
    _ = "🌙"; /*字*/ _ = new(tick())
    _ = new /* keep */ (
        tick() +
          tick(),
    )
    _ = new([]int{tick()})
    _ = new(new(tick()))
}
`).replaceAll('\n','\r\n')

test('Go expression allocations keep nested type nodes, literal spelling and original UTF-16 positions',async()=>{
  const ir=await parse(mixed)
  assert.deepEqual(ir.parseErrors,[])
  const actual=calls(ir,'Run')
  assert(actual.length && actual.every(c=>c.to===id('tick')))
  assert.deepEqual(actual.map(c=>c.line+':'+c.column).sort(),locate(mixed,'tick()').filter(s=>!s.startsWith('4:')))
  const matches=await sites(mixed,queries)
  assert.deepEqual(matches.altered,[])
  assert.deepEqual(matches.allocated,locate(mixed,'new'))
  assert.deepEqual(matches.named,[...locate(mixed,'Box)').filter(s=>s.startsWith('8:')),...locate(mixed,'int)))')].sort())
  assert.deepEqual(matches.slice,locate(mixed,'[]byte'))
  assert.deepEqual(matches.pointer,locate(mixed,'*Box'))
  const ordinary=await parse(header+'func Run() {\n    box := new(Box)\n    box.value = 1\n}\n')
  assert.deepEqual(ir.syntax.flow.filter(row=>row.operation),ordinary.syntax.flow.filter(row=>row.operation))
})

test('Go shadowing and similarly spelled selectors retain their own bindings',async()=>{
  const source=header+`func renew(x int) int {return x}
func (b Box) new(x int) int {return x}
func Run(b Box) {
    // new(broken()
    _ = "new(ignored)"
    _ = new(tick())
    _ = renew(tick())
    _ = b.new(tick())
}
func Shadow(new func(int) int) { _ = new(tick()) }
`
  const ir=await parse(source)
  assert.deepEqual(ir.parseErrors,[])
  assert.deepEqual(calls(ir,'Run').map(c=>c.to),['tick','renew','tick','tick'].map(id))
  assert.deepEqual(calls(ir,'Shadow').map(c=>c.to),[id('tick')])
  assert(ir.uncertainties.some(u=>u.enclosing===id('Shadow')&&u.kind==='dynamic-dispatch'))
  assert(ir.uncertainties.some(u=>u.enclosing===id('Run')&&u.reason.summary.endsWith('receiver new')))
  const matches=await sites(source,queries)
  assert.equal(matches.allocated.length,2)
  assert.deepEqual(matches.altered,[])
  const local=await parse(header+`func new(x int) int {return x}
func Invoke(){_ = new(tick())}
`)
  assert.deepEqual(local.parseErrors,[])
  assert.deepEqual(calls(local,'Invoke').map(c=>c.to),[id('new'),id('tick')])
})

test('Go nested method arguments retain receiver gaps and real calls with no final newline',async()=>{
  const source=header.replace('package data','package data\nimport numbers "math"')+`func (b Box) Count() int {return b.value}
func Run(b Box){ _ = new(b.Count()*7 + int64(tick()/2)); _ = new(b.Count()); _ = new(numbers.Abs(-1)) }`
  const ir=await parse(source)
  assert.deepEqual(ir.parseErrors,[])
  assert.deepEqual(calls(ir,'Run').map(c=>c.to),[id('tick')])
  assert.equal(ir.uncertainties.filter(u=>u.reason.summary.endsWith('receiver Count')).length,2)
  const [call]=ir.anchors.filter(a=>a.kind==='call-anchor' && a.module==='math')
  assert.equal(call.chain[0].name,'Abs')
  assert.equal(call.line+':'+call.column,locate(source,'numbers.Abs')[0])
})

test('Go retry preserves every original diagnostic on an invalid allocation or unrelated syntax error',async()=>{
  for (const [line,columns] of [
    ['_ = new(tick()); _ = new(tick()+)',[44,42,27,25]],
    ['_ = new(tick()); _ = bad(,)',[38,27,25]]
  ]) {
    const source='package p\nfunc Run(){ '+line+' }\n'
    const ir=await parse(source)
    assert.deepEqual(ir.parseErrors.map(e=>[e.site.line,e.site.column,e.code]),columns.map(c=>[2,c,'SYNTAX']))
    assert.deepEqual(ir.calls,[])
    assert.deepEqual(await sites(source,queries),{})
  }
  for (const expr of [
    'new(', 'new(...)', 'new(1,2)', 'new(a...)', 'new(f(,))', 'new(tick()', 'new(1\n+2)',
    'new(tick()\n + 2)', 'new(x\n.Method())', 'new(\n  tick()\n)', 'new(f(\n  1\n))',
    'renew(1+)', 'new(1); _ = renew(x+)'
  ]) {
    const ir=await parse('package p\nfunc Run(){ _ = '+expr+' }\n')
    assert(ir.parseErrors.length,expr)
    assert.deepEqual(ir.calls,[],expr)
  }
})

test('effects of an expression are evaluated and incremental recovery agrees with a full sync',async()=>
  fixture({[file]:mixed},async(root,put)=>{
    const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root,actor:'human'}))
    const check=async(code,invalid=false)=>{
      put({[file]:code})
      const {factsSha}=await ask('sync')
      const {facts}=await ask('facts')
      assert.equal(Boolean(facts.parseErrors.length),invalid)
      assert.equal((await ask('sync',{full:true})).factsSha,factsSha)
      if (!invalid) {
        const result=await ask('effects',{start:id('Run'),kind:'write',view:'confirmed'})
        assert(result.items.some(i=>i.binding===id('touched')))
        assert(!result.items.some(i=>i.binding===id('unrelated')))
      }
      return factsSha
    }
    const baseline=await check(mixed)
    await check(mixed.replace('new(tick())','new(tick()+)'),true)
    assert.equal(await check(mixed),baseline)
  }))
