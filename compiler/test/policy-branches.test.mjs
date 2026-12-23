import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { fixture } from './helpers.mjs'

const file = 'src/dispatch.ts'
const id = name=>file+'#'+name
const entity = (name,entry)=>({owner:'app',binding:id(name),public:[entry]})
const policy = {modules:{app:'src'},entities:{red:entity('red','allowed'),green:entity('green','limited')}}
const base = `export const red = new Map(), green = new Map()
function writer(key:string) {
  if (key==='red') red.set(1,1)
  else green.set(1,1)
}
export function allowed(){writer('red')}
`
const run = (code,body)=>()=>fixture({[file]:code,'invaria.json':policy},async(root,put)=>{
  const ask = (name,args={})=>bus.dispatch(name,args,{root})
  const model = async()=>(await ask('model')).model
  const scan = async text=>{
    put({[file]:text})
    const result = await ask('sync')
    return {...result,model:await model()}
  }
  const full = async()=>{
    const current = await model()
    await ask('sync',{full:true})
    assert.deepEqual(await model(),current)
  }
  await ask('sync',{initFromRepo:true})
  await body({ask,model,scan,full,put})
})
const issue = (model,text)=>model.uncertainties.find(u=>u.reason.expression===text)
const rule = (model,entity,name='ENTRY_SCOPE')=>model.reasoning.rules.find(r=>r.rule===name && r.entity===entity)
const rationale = 'Reviewed this call in the fixture.'
const callback = `function work(key:string,cb:()=>void){
  if(key==='red') cb()
  else green.set(1,1)
}
function relay(key:string,cb:()=>void){work(key,cb)}
`
const skipped = base+callback+"export function limited(cb:()=>void){relay('green',cb)}"

test('an entry that skips a callback contributes no sibling scope, even through a relay',run(skipped,
  async({model,scan,ask,full})=>{
    const before = await model(), gap = issue(before,'cb()')
    assert.equal(gap.truth,'unknown')
    assert.equal(gap.action,'warn')
    assert.deepEqual(gap.entities,[])
    assert.equal(gap.entryScopeOnly,undefined)
    assert.equal(rule(before,'red').truth,'true')
    assert.equal(before.verdict,'pass')
    const result = await ask('effects',{start:'limited',kind:'write'})
    assert.equal(result.complete,true)
    assert.deepEqual(result.items.map(i=>i.binding),[id('green')])
    const strict = {...policy,uncertainty:{INTERNAL_CONTAINED:'block',CRITICAL_PROTECTED:'warn'}}
    await ask('policy import',{policy:strict})
    assert.equal(issue(await model(),'cb()').action,'block')
    const active = (await scan(skipped.replace("relay('green'","relay('red'"))).model
    const hit = issue(active,'cb()')
    assert.deepEqual(hit.entryScopeOnly,['red'])
    assert.equal(hit.scopeBeforePropagation,'INTERNAL_CONTAINED')
    assert.equal(hit.action,'block')
    assert.equal(rule(active,'red').truth,'unknown')
    assert.equal(rule(active,'red','OWNER_WRITE').truth,'true')
    assert.equal(rule(active,'red','PRIVATE_ENTRY').truth,'true')
    assert.equal(active.diagnostics.some(d=>d.rule==='ENTRY_SCOPE'),false)
    await full()
  }))

const mixed = skipped.replace("allowed(){writer('red')}","allowed(cb:()=>void){writer('red'); relay('red',cb)}")
test('different entry permissions stay attached to compatible calls, including repeated and unknown inputs',run(mixed,
  async({model,scan,full})=>{
    assert.deepEqual(issue(await model(),'cb()').entryScopeOnly,['green'])
    const both = mixed.replace("relay('green',cb)","relay('green',cb);relay('red',cb)")
    const unknown = mixed.replace('limited(cb','limited(key:string,cb').replace("relay('green',cb)","relay(key,cb)")
    for (const code of [both,unknown]) {
      const current = (await scan(code)).model
      assert.deepEqual(issue(current,'cb()').entryScopeOnly,['green','red'])
      assert.equal(current.verdict,'blocked')
      assert(!current.diagnostics.some(d=>d.rule==='ENTRY_SCOPE'))
    }
    assert.deepEqual(issue((await scan(mixed)).model,'cb()').entryScopeOnly,['green'])
    await full()
  }))

const dispatch = base+`class Service {
  #work(key:string){writer(key)}
  #relay(){writer('green')}
  direct(){this.#work('green')}
  forward(){this.#relay()}
  other(){this.#work('red')}
  unknown(key:string){this.#work(key)}
}
export function limited(){green.set(2,1)}`
test('the target receives its own literal or supplies one downstream, while an independent read stays in scope',
  run(dispatch,async({model,scan,ask,full})=>{
    const before = await model()
    for (const [method,expression,expected] of [
      ['direct',"this.#work('green')",['green']],['forward','this.#relay()',['green']],
      ['other',"this.#work('red')",['red']],['unknown','this.#work(key)',['green','red']]
    ]) {
      const u = issue(before,expression)
      assert.deepEqual(u.entities,expected)
      assert.equal(u.action,'block')
      assert.equal(u.scopeBeforeResources,'INTERNAL_CONTAINED')
      const query = view=>ask('effects',{start:method,view,kind:'write'})
      assert.equal((await query('confirmed')).total,0)
      assert.deepEqual((await query('possible')).items.map(i=>i.entity).sort(),expected)
    }
    const read = (await scan(dispatch.replace('#relay(){',"#relay(){red.get(1);"))).model
    assert.deepEqual(issue(read,'this.#relay()').entities,['green','red'])
    assert.deepEqual(issue(read,"this.#work('green')").entities,['green'])
    const strict = {...policy,uncertainty:{INTERNAL_CONTAINED:'block',CRITICAL_PROTECTED:'warn'}}
    await ask('policy import',{policy:strict})
    assert.equal(issue(await model(),"this.#work('green')").action,'block')
    await full()
  }))

test('a skipped caller cannot erase the global callback or the public identity of its target',
  run(skipped.replace("relay('green',cb)","work('green',allowed)"),async({model,scan,ask,full})=>{
    const before = await model()
    for (const text of ['cb()','allowed']) assert.deepEqual(issue(before,text).entities,['red'])
    assert.equal((await ask('effects',{start:'limited',view:'possible'})).total,0)
    const root = skipped.replace("relay('green',cb)","work('green',allowed)")
      .replace('else green.set(1,1)',"else if(key==='green') green.set(1,1)")
      .replace("allowed(){writer('red')}","allowed(){writer('none')}")
    const empty = (await scan(root)).model
    assert.equal((await ask('effects',{start:'allowed',kind:'write'})).total,0)
    for (const text of ['cb()','allowed']) assert.deepEqual(issue(empty,text).entities,['red'])
    assert.equal(rule(empty,'red').truth,'unknown')
    await full()
  }))

test('a review reuses only the exact candidate input, and a change withdraws its confirmed path',
  run(dispatch,async({ask,model,scan,full})=>{
    const expression = "this.#work('green')", u = issue(await model(),expression)
    const to = u.evidence.flow.targets[0]
    await ask('uncertainty resolve',{id:u.id,to,rationale})
    const resolved = await model()
    assert.deepEqual(issue(resolved,expression).entities,['green'])
    assert(!rule(resolved,'red').assumptions.includes(u.id))
    assert(rule(resolved,'green').assumptions.includes(u.id))
    assert.deepEqual((await ask('effects',{start:'direct',kind:'write'})).items.map(i=>i.entity),['green'])
    const changed = await scan(dispatch.replace('writer(key)}',"writer(key);red.clear()}"))
    assert(changed.stale.includes(u.id))
    assert.deepEqual(issue(changed.model,expression).entities,['green','red'])
    assert.equal((await ask('effects',{start:'direct',kind:'write'})).total,0)
    await full()
  }))

test('a newly supplied target has no branch witness from a different operation',run(
  base+"export function limited(fn:(s:string)=>void){fn('green')}",async({ask,model,full})=>{
    const expression = "fn('green')", u = issue(await model(),expression)
    await ask('uncertainty resolve',{id:u.id,to:id('writer'),rationale})
    const m = await model()
    assert.deepEqual(issue(m,expression).entities,['green','red'])
    assert.equal(rule(m,'red').truth,'false')
    assert.equal(rule(m,'red').staticTruth,'unknown')
    await full()
  }))

const guardedChoices = base+`function invoke(key:string,cb:()=>void){if(key==='red')cb()}
function idle(cb:()=>void){}
function skip(cb:()=>void){invoke('green',cb)}
function enter(cb:()=>void){invoke('red',cb)}
export function limited(k:boolean,cb:()=>void){
  (k?skip:idle)(cb);
  (k?enter:idle)(cb)
}`
test('only a reviewed alternative that could reach the gap is a premise of closing it',
  run(guardedChoices,async({model,ask,full})=>{
    const before = await model()
    const choices = before.uncertainties.filter(u=>u.enclosing===id('limited') && u.subject.kind==='call')
    assert.equal(choices.length,2)
    assert.deepEqual(issue(before,'cb()').entryScopeOnly,['red'])
    for (const u of choices) await ask('uncertainty resolve',{id:u.id,to:id('idle'),rationale})
    const closed = await model()
    assert.deepEqual(issue(closed,'cb()').entities,[])
    assert.equal(rule(closed,'red').truth,'true')
    assert.equal(rule(closed,'red').staticTruth,'unknown')
    assert.deepEqual(rule(closed,'red').assumptions,[choices[1].id])
    await ask('uncertainty reopen',{id:choices[0].id,rationale})
    assert.deepEqual(issue(await model(),'cb()').entities,[])
    await ask('uncertainty reopen',{id:choices[1].id,rationale})
    assert.deepEqual(issue(await model(),'cb()').entryScopeOnly,['red'])
    await full()
  }))

function fanout(count) {
  const labels = Array.from({length:count},(_,i)=>"'label"+i+"'")
  return base+`function guarded(key:string,cb:()=>void) {
  if(key==='red'){cb();red.set(0,1)}
  ${labels.map(v=>'if(key==='+v+')green.set(0,1)').join('\n  ')}
}
function repeat(cb:()=>void){
  ${labels.map(v=>'guarded('+v+',cb)').join('\n  ')}
}
function idle(cb:()=>void){}
export function limited(k:boolean,cb:()=>void){
  repeat(cb);
  (k?repeat:idle)(cb)
}`
}

test('at the context limit a skipped branch remains excluded, beyond it both review paths widen without inventing a write',
  run(fanout(64),async({model,ask,scan,full})=>{
    const candidate = m=>m.uncertainties.find(u=>u.enclosing===id('limited') && u.subject.kind==='call')
    const exact = await model()
    assert.deepEqual(issue(exact,'cb()').entities,[])
    assert.deepEqual(candidate(exact).entities,['green'])
    assert.equal(rule(exact,'red').truth,'true')
    const widened = (await scan(fanout(65))).model
    assert.deepEqual(issue(widened,'cb()').entryScopeOnly,['red'])
    assert.deepEqual(candidate(widened).entities,['green','red'])
    assert.equal(rule(widened,'red').truth,'unknown')
    assert.equal(widened.verdict,'blocked')
    assert(!widened.diagnostics.some(d=>d.rule==='ENTRY_SCOPE'))
    const actual = await ask('effects',{start:'limited',kind:'write',binding:'red'})
    assert.equal(actual.total,0)
    assert.equal(actual.truth,'unknown')
    assert.equal(actual.truncated,true)
    await full()
  }))

const supplied = `export const red = new Map(), green = new Map()
type Job = (cb:()=>void)=>void
function invoke(f:Job,cb:()=>void){ f(cb) }
function relay(f:Job,cb:()=>void){ invoke(f,cb) }
function step(key:string,cb:()=>void){if(key==='red')cb()}
function skip(cb:()=>void){step('green',cb)}
function enter(cb:()=>void){step('red',cb)}
export function allowed(cb:()=>void){relay(enter,cb)}
export function limited(cb:()=>void){relay(skip,cb)}`
test('an entry carries its callable through a shared dispatcher without removing other global candidates',
  run(supplied,async({model,scan,full})=>{
    const before = await model()
    assert.deepEqual(issue(before,'f(cb)').evidence.flow.targets.toSorted(),[id('enter'),id('skip')])
    assert.deepEqual(issue(before,'cb()').entryScopeOnly,['green'])
    assert.equal(rule(before,'red').truth,'true')
    const both = (await scan(supplied.replace('relay(skip,cb)','relay(skip,cb);relay(enter,cb)'))).model
    assert.deepEqual(issue(both,'cb()').entryScopeOnly,['green','red'])
    const unknown = (await scan(supplied.replace('limited(cb:()=>void){relay(skip,cb)}','limited(f:Job,cb:()=>void){relay(f,cb)}'))).model
    assert.deepEqual(issue(unknown,'cb()').entryScopeOnly,['green','red'])
    await full()
  }))

const mixedInput = base+callback+`function idle(){}
function other(){work('green',idle)}
export function limited(cb:()=>void){work('red',cb)}`
test('a concrete callback in another invocation cannot close an unknown external parameter',
  run(mixedInput,async({model,ask,scan,full})=>{
    const check = m=>{
      const gap = issue(m,'cb()')
      assert.deepEqual(gap.evidence.flow.targets,[id('idle')])
      assert.deepEqual(gap.entryScopeOnly,['red'])
      assert.equal(rule(m,'red').truth,'unknown')
      assert.equal(m.verdict,'blocked')
    }
    check(await model())
    const same = mixedInput.replace("work('red',cb)","work('green',idle);work('red',cb)")
    check((await scan(same)).model)
    assert.equal((await ask('effects',{start:'limited',kind:'write',view:'possible'})).total,0)
    for (const input of ["work('green',cb)","work('red',idle)"]) {
      const safe = (await scan(mixedInput.replace("work('red',cb)",input))).model
      assert.deepEqual(issue(safe,'cb()').entities,[])
      assert.equal(rule(safe,'red').truth,'true')
      assert.equal(safe.verdict,'pass')
    }
    await full()
  }))

test('a partial alternative keeps its own open risk and the downstream callback until withdrawal',
  run(base+`function inner(g:()=>void){g()}
export function limited(f:(g:()=>void)=>void,cb:()=>void){f(cb)}`,async({ask,put,model,full})=>{
    const bindings = 'invaria.bindings.json'
    const row = {id:'nested',from:id('limited'),expression:'f(cb)',kind:'call',target:id('inner'),
      evidence:[id('limited')],complete:false,rationale}
    put({[bindings]:{version:1,bindings:[row]}})
    assert.deepEqual(issue(await model(),'g()').entities,[])
    await ask('bindings import')
    const active = await model()
    assert.equal(issue(active,'f(cb)').status,'partial')
    for (const text of ['f(cb)','g()']) assert.deepEqual(issue(active,text).entryScopeOnly,['red'])
    assert.equal((await ask('effects',{start:'limited',view:'confirmed'})).total,0)
    await full()
    put({[bindings]:null})
    await ask('sync')
    const withdrawn = await model()
    assert.equal(issue(withdrawn,'f(cb)').status,'stale')
    assert.deepEqual(issue(withdrawn,'g()').entities,[])
    await full()
  }))

const stream = 'src/stream.go'
const readerPolicy = {modules:policy.modules,entities:{
  red:{owner:'app',binding:stream+'#Red',public:['Allowed']},
  green:{owner:'app',binding:stream+'#Green',public:['Limited']}
}}
const readers = `package app
import "io"
var Red,Green int
var Notify func()
type Entry struct{ notify func() }
type Log struct{}
func (r Entry) Read(p []byte)(int,error){ r.notify(); Red++; return 0,io.EOF }
func (Log) Read(p []byte)(int,error){ Green++; return 0,io.EOF }
func choose(key bool) io.Reader {
  if key { return Entry{notify:Notify} }
  return Log{}
}
func relay(flag bool) io.Reader { return choose(flag) }
func dispatch(bit bool){ io.ReadAll(relay(bit)) }
func Allowed(){ dispatch(true) }
func Limited(){ dispatch(false) }
`

test('a condition on a returned reader restricts nested authority while the shared operation stays open',()=>
  fixture({[stream]:readers,'invaria.json':readerPolicy},async(root,put)=>{
    const ask = (name,args={})=>bus.dispatch(name,args,{root})
    const model = async()=>(await ask('model')).model
    const gap = m=>m.uncertainties.find(u=>u.entryScopeOnly)
    const target = m=>m.uncertainties.find(u=>u.enclosing===stream+'#dispatch' && u.kind==='dynamic-dispatch')
    const writes = async start=>(await ask('effects',{start,view:'possible',kind:'write'})).items.map(i=>i.entity).sort()
    await ask('sync',{initFromRepo:true})
    const before = await model()
    assert.deepEqual(gap(before).entryScopeOnly,['green'])
    assert.deepEqual(target(before).entities,['green','red'])
    assert.deepEqual(await writes('Allowed'),['red'])
    assert.deepEqual(await writes('Limited'),['green'])
    assert.deepEqual(await writes('dispatch'),['green','red'])
    put({[stream]:readers.replace('Limited(){ dispatch(false)','Limited(input bool){ dispatch(input)')})
    await ask('sync')
    const after = await model()
    assert.deepEqual(gap(after).entryScopeOnly,['green','red'])
    assert.deepEqual(await writes('Limited'),['green','red'])
    assert.equal((await ask('effects',{start:'Limited',kind:'write'})).total,0)
    const {items} = await ask('bindings context',{ids:[target(after).id]})
    const {branchEvidence} = items[0].context.issue
    const forwarded = branchEvidence.comparisons.filter(c=>c.call.from===stream+'#Limited')
    assert.equal(branchEvidence.exhaustive,false)
    assert.deepEqual(forwarded.map(c=>c.inputMatchesCondition),[null,null])
    await ask('sync',{full:true})
    assert.deepEqual(await model(),after)
  }))

const suspended = `export const red=new Map(),green=new Map()
function* stream(op,cb){if(op==='a') cb();else green.clear();yield 1}
function relay(op,cb){return stream(op,cb)}
function writeR(){red.clear()}
function writeB(){green.clear()}
export function allowed(){for(const x of relay('a',writeR)){}}
export function limited(){for(const x of relay('a',writeB)){}}
export function third(){for(const x of relay('b',writeR)){}}
export function unknown(k){for(const x of relay(k,writeR)){}}`
test('policy scopes and effect proofs agree on both a captured literal and a returned callback',run(suspended,
  async({model,scan,ask,full})=>{
    const data = await model()
    for (const [name,want] of Object.entries({allowed:['red'],limited:['green'],third:['green'],unknown:['green','red']})) {
      const u = data.uncertainties.find(i=>i.enclosing===id(name) && i.evidence.flow?.activation)
      assert.equal(u.scope,'CRITICAL_PROTECTED')
      assert.deepEqual(u.entities,want)
      const q = await ask('effects',{start:name,kind:'write',view:'possible'})
      assert.deepEqual(q.items.map(i=>i.binding).sort(),want.map(id))
      assert.equal(q.truth,'unknown')
      assert.equal(q.counts.confirmed,0)
    }
    const body = issue(data,'cb()')
    await assert.rejects(ask('uncertainty resolve',{id:body.id,to:id('writeR'),rationale}),{code:'INVALID_RESOLUTION'})
    const calls = ['writeR','writeB'].map(name=>({from:body.enclosing,to:id(name)}))
    await ask('uncertainty resolve',{id:body.id,supplementalFacts:{calls},rationale})
    const check = await ask('effects',{start:'allowed',kind:'write',view:'possible'})
    assert.deepEqual(check.items.map(i=>i.binding),[id('red')])
    const changed = await scan(suspended.replace("relay('a',writeR)","relay('b',writeR)"))
    assert(changed.stale.includes(body.id))
    const incoming = changed.model.uncertainties.find(i=>i.enclosing===id('allowed') && i.evidence.flow?.activation)
    assert.deepEqual(incoming.entities,['green'])
    await full()
    const restore = await scan(suspended)
    assert.equal(issue(restore.model,'cb()').status,'stale')
  }))

const grouped=base+callback.replace("key==='red'","key==='red'||key==='orange'")+
  "export function limited(flag:boolean, cb:()=>void){relay(flag?'green':'blue',cb)}"
test('entry permissions consider every value of a finite argument passed through a relay',run(grouped,
  async({model,scan,ask,full})=>{
    const before=await model()
    assert.deepEqual(issue(before,'cb()').entities,[])
    assert.equal(rule(before,'red').truth,'true')
    assert.equal(before.verdict,'pass')
    assert.equal((await ask('effects',{start:'limited',kind:'write'})).complete,true)
    const mixed=await scan(grouped.replace("?'green'","?'orange'"))
    assert.deepEqual(issue(mixed.model,'cb()').entryScopeOnly,['red'])
    assert.equal(rule(mixed.model,'red').truth,'unknown')
    const effects=await ask('effects',{start:'limited',kind:'write'})
    assert.equal(effects.complete,false)
    assert.deepEqual(effects.items.map(i=>i.binding),[id('green')])
    await full()
  }))
