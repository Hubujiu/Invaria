import assert from 'node:assert/strict'
import test from 'node:test'
import {fixture} from './helpers.mjs'
import {bus} from '../commands/index.mjs'

const file = 'src/settings.ts', id = name=>file+'#'+name
const code = `export class Store {
  #value=0
  get value(){return this.#value}
  set value(x){this.#value=x}
  read(){return this.value}
  write(v){this.value=v}
  change(){this.value++}
}`
const inspect = (text,run)=>()=>fixture({[file]:text},async(root,put)=>{
  const ask = (name,args={},actor='human')=>bus.dispatch(name,args,{root,actor})
  const scan = async(full=false)=>{
    const next = await ask('sync',{full})
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const uses = name=>facts.uncertainties.filter(u=>u.enclosing===id(name+'@1') && u.subject.propertyOperation)
    return {...next,facts,uses}
  }
  const effects = (start,view='possible')=>ask('effects',{start,view})
  await run({...await scan(),put,ask,scan,effects})
})

test('implicit reads, setters and updates preserve separate proofs and review lifetimes',inspect(code,
  async({facts,uses,ask,effects,scan,put})=>{
    assert.deepEqual(facts.calls,[])
    const ops = async name=>(await effects(name)).items.map(row=>[row.kind,row.binding])
    const read = ['read',id('Store.private:value')], write = ['write',id('Store.private:value')]
    assert.deepEqual(await ops('read'),[read])
    assert.deepEqual(await ops('write'),[write])
    assert.deepEqual((await ops('change')).sort(),[read,write])
    const [get,set] = uses('change').sort((a,b)=>a.subject.propertyOperation.localeCompare(b.subject.propertyOperation))
    assert.equal(get.reason.expression,'this.value')
    assert.equal(set.reason.expression,'this.value++')
    assert.notEqual(get.id,set.id)
    for (const u of [get,set]) {
      const input = {id:u.id,to:u.evidence.flow.targets[0],rationale:'Controlled split review.'}
      await assert.rejects(ask('uncertainty resolve',input,'ai'),{code:'HUMAN_REQUIRED'})
      if (u===get) await ask('uncertainty resolve',input)
    }
    const confirmed = await effects('change','confirmed')
    assert.equal(confirmed.complete,false)
    assert.deepEqual(confirmed.items.map(r=>r.kind),['read'])
    assert.deepEqual(await ops('change'),[write])
    put({'src/patch.ts':"import {Store as S} from './settings'; Object.defineProperty(S.prototype,'value',descriptor)"})
    const changed = await scan()
    assert(changed.stale.includes(get.id))
    assert.equal((await effects('change','confirmed')).truth,'unknown')
    assert.deepEqual(await ops('change'),[])
    assert.equal(changed.factsSha,(await scan(true)).factsSha)
  }))

test('only lexical receivers select accessors, including captured arrows and private and static names',
  inspect(`
    let top=0
    class Ledger {
      #x=0
      get #next(){return this.#x}
      get amount(){return this.#x}
      static get amount(){return ++top}
      nested(){const alias=this; return (()=>alias['amount'])()}
      select(){return this.#next}
      static fromType(){return Ledger.amount}
      static fromThis(){return this.amount}
      hidden(other){return other.amount}
      inner(){return function(){return this.amount}}
      remove(){delete this.amount}
      opaque(k){return this[k]}
    }
    function outside(o){return o.amount}
  `,async({facts,uses})=>{
    const selected = uses=>uses.flatMap(u=>u.evidence.flow?.targets ?? [])
    assert.deepEqual(selected(uses('fromType')),[id('amount@2')])
    assert.deepEqual(selected(uses('fromThis')),[id('amount@2')])
    assert.deepEqual(selected(uses('select')),[id('private:next@1')])
    assert.equal(uses('opaque').length,1)
    assert.deepEqual(selected(uses('opaque')),[])
    const accessors = facts.uncertainties.filter(u=>u.subject.propertyOperation)
    assert.deepEqual(selected(accessors).sort(),['amount@1','amount@2','amount@2','private:next@1'].map(id))
    assert(!accessors.some(u=>['this.amount','other.amount'].includes(u.reason.expression) && u.enclosing!==id('fromThis@1')))
  }))

test('a setter receives the actual right hand value, shadowed and redefined descriptors remain open',
  inspect(`
    function invoke(){}
    class Listener {
      set handler(fn){fn()}
      configure(){this.handler=invoke}
    }
    class Conflict {
      field=1
      get field(){return 2}
      consult(){return this.field}
    }
    class Decorated {
      @custom get source(){ return 42 }
      inspect(){return this.source}
    }
    class Replaced {
      get count(){return 1}
      total(){ return this.count }
    }
    Object.defineProperty(Replaced.prototype,'count',config)
  `,async({uses,facts})=>{
    assert.deepEqual(uses('configure')[0].evidence.flow.targets,[id('handler@1')])
    assert.deepEqual(facts.uncertainties.find(u=>u.reason.expression==='fn()').evidence.flow.targets,[id('invoke')])
    for (const method of ['consult','inspect','total']) {
      assert.equal(uses(method).length,1)
      assert.equal(uses(method)[0].evidence.flow,undefined)
    }
  }))
