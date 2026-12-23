import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool = new WorkerPool()
test.after(()=>pool.close())
const rationale = 'Review the generator selected by this particular iterator consumer.'
const code = `const entries = new Map(), updates = new Map()
  export function* rows(){entries.set(1,true); yield [1,true]}
  export async function* changes(){updates.set(2,true); yield [2,true]}`

function check(ext,body,verify) {
  const use='src/use.'+ext, lib='src/source.'+ext, patch='src/change.'+ext
  const prelude="export function spare(){};"
  const files = {[use]:"import './change'; import {rows,changes} from './source';\n"+body,[lib]:code,[patch]:prelude}
  return fixture(files,async(root,put)=>{
    const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root,actor:'human'}))
    async function scan(change='',extra={}) {
      put({[patch]:prelude+change,...extra})
      const result=await ask('sync')
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      assert.equal(result.factsSha,(await ask('sync',{full:true})).factsSha,change)
      return {...result,facts}
    }
    const query=(start,view='possible')=>ask('effects',{start:use+'#'+start,kind:'write',view})
    const writes=async(start,view)=>(await query(start,view)).items.map(item=>item.binding).sort()
    const consumer=(facts,name)=>facts.uncertainties.find(u=>u.enclosing===use+'#'+name && u.evidence.flow?.consumption)
    await verify({...await scan(),ask,scan,query,writes,consumer,use,lib})
  })
}

for (const ext of ['js','ts']) {
  test(ext+' helpers can replace a protocol through imports and aliases without supplying a positive target',()=>
    check(ext,`
      function convert(){return Array.from(rows())}
      const seen=new Set()
      function remember(){seen.add(1)}
      function sibling(){return Object.fromEntries(rows())}
    `,async({facts,ask,scan,consumer,writes,lib,use})=>{
      const call=consumer(facts,'convert')
      const helper="import {forward} from './forward';"
      const files={
        ['src/forward.'+ext]:"import {modify} from './helper';export function forward(p){modify(p)}",
        ['src/helper.'+ext]:"export function modify(x){x.from=()=>null;x.add=()=>null}"
      }
      const approve=()=>ask('uncertainty resolve',{id:call.id,to:lib+'#rows.<body>',rationale})
      await approve()
      const check=async(expr,entries,remembered)=>{
        const result=await scan(helper+expr,files)
        assert.deepEqual(await writes('convert','confirmed'),entries?[lib+'#entries']:[],expr)
        assert.deepEqual(await writes('remember','confirmed'),remembered?[use+'#seen']:[],expr)
        if (remembered) assert.deepEqual(await writes('sibling'),[lib+'#entries'],expr)
        return result
      }
      for (const pass of ['forward(Array.prototype)','forward(Set)','const Array={}; forward(Array)'])
        assert(!(await check(pass,true,true)).stale.includes(call.id))
      const changed=await check('const {Array:collector}=globalThis; forward(collector)',false,true)
      assert(changed.stale.includes(call.id))
      const flow=consumer(changed.facts,'convert').evidence.flow
      assert.deepEqual(flow.targets,[])
      for (const name of ['change','forward','helper'])
        assert(flow.steps.some(s=>s.kind==='replace' && s.file==='src/'+name+'.'+ext))
      await scan()
      await approve()
      await check('forward(Set.prototype)',true,false)
      files['src/helper.'+ext]="export function modify(x){x.prototype.add=()=>null}"
      await check('forward(Set)',true,false)
      await check('forward(Set.prototype)',true,true)
    }))

  test(ext+' eager builtins and array destructuring resume only the supplied iterator',()=>
    check(ext,`
      function collect(x){return Array.from(x)}
      function sync(){const it=rows(); return collect(it)}
      function asyncOnly(){return Array.fromAsync(changes())}
      function both(){return Array.fromAsync(rows())}
      function aliases(){const A=globalThis.Array;const {from:convert}=A; return convert(rows())}
      function computed(){return Array['fr'+'om'](rows(), pair=>pair)}
      function makeSet(){return new Set(rows())}
      function makeMap(){return new Map(rows())}
      function pairs(){return Object.fromEntries(rows())}
      function promises(){return Promise.all(rows())}
      function binding(){const [entry]=rows();return entry}
      function assign(){let first;[first]=rows();return first}
      function skip(){const []=rows();return Array.of(rows())}
      function bare(){return Array.from(rows)}
      function mismatch(){return Array.from(changes())}
      function badMapper(){return Array.from(rows(),null)}
      function badAlias(){const mapper=false;return Array.fromAsync(rows(),mapper)}
      function shadow(Array){return Array.from(rows())}
      function local(){class Array{static from(arg){}} Array.other=1;Array.from(rows())}
      function detached(){const receive=Promise.all;return receive(rows())}
      function replaced(){const it=rows();it.next=()=>({done:true});Array.from(it)}
      function unstable(flag){let it=rows();if(flag)it=changes();Array.from(it)}
      function selected(flag){const it=flag?rows():changes();Array.from(it)}
      function uncertain(flag){let it=rows();if(flag)it=changes();const [x]=it}
    `,async({facts,lib,writes,query,consumer})=>{
      for (const name of ['sync','asyncOnly','both','aliases','computed','makeSet','makeMap','pairs','promises','binding','assign']) {
        assert.deepEqual(await writes(name),[lib+(name==='asyncOnly'?'#updates':'#entries')],name)
        assert.deepEqual(await writes(name,'confirmed'),[],name)
      }
      for (const name of ['skip','bare','mismatch','badMapper','badAlias','shadow','local','detached',
          'replaced','unstable','selected','uncertain'])
        assert.deepEqual(await writes(name),[],name)
      for (const name of ['replaced','unstable','selected','uncertain']) assert.equal((await query(name)).complete,false)
      assert.equal(consumer(facts,'collect').evidence.flow.consumption,'sync')
      assert.deepEqual(consumer(facts,'asyncOnly').evidence.flow.targets,[lib+'#changes.<body>'])
      assert(!facts.calls.some(c=>c.to.endsWith('.<body>')))
    }))

  test(ext+' cross-file replacement invalidates a reviewed consumer without affecting other static members',()=>
    check(ext,`
      export function collect(){return Array.from(rows())}
      export function later(){return Array.fromAsync(changes())}
    `,async({facts,ask,scan,writes,query,consumer,lib,factsSha})=>{
      const call=consumer(facts,'collect')
      await ask('uncertainty resolve',{id:call.id,to:lib+'#rows.<body>',rationale})
      assert.deepEqual(await writes('collect','confirmed'),[lib+'#entries'])
      const control=await scan("Array.prototype.from=spare; Array.other=spare; Array.fromAsync=spare;"+
        "const Object={defineProperty(){}}; const alias=Object; alias.defineProperty(Array,'from',{value:spare})")
      assert(!control.stale.includes(call.id))
      assert.deepEqual(await writes('collect','confirmed'),[lib+'#entries'])
      assert.deepEqual(await writes('later'),[])
      for (const edit of [
        'Array.from=spare', 'const {Array:A}=globalThis; A.from=spare',
        'function change(receiver){receiver.from=spare} change(Array)',
        "Object.defineProperty(Array,'from',{value:spare})", "Reflect.set(Array,'from',spare)",
        "const O=Object;O.defineProperty(Array,'from',{value:spare})",
        "const {set:put}=globalThis.Reflect;put(Array,'from',spare)",
        'Array[key]=spare', 'globalThis.Array=spare'
      ]) {
        const changed=await scan(edit)
        assert(changed.stale.includes(call.id),edit)
        const blocked=consumer(changed.facts,'collect')
        assert.deepEqual(blocked.evidence.flow.targets,[],edit)
        assert.equal((await query('collect')).complete,false)
        assert.deepEqual(await writes('collect','confirmed'),[])
        assert.deepEqual(await writes('later'),edit.includes('[key]') || edit.startsWith('globalThis.') ? [] : [lib+'#updates'])
        const back=await scan()
        assert.equal(back.factsSha,factsSha)
        assert.equal((await ask('uncertainty inspect',{id:call.id})).uncertainty.status,'stale')
        assert.deepEqual(await writes('collect','confirmed'),[])
        assert.deepEqual(await writes('collect'),[lib+'#entries'])
        if (edit!=='globalThis.Array=spare')
          await ask('uncertainty resolve',{id:call.id,to:lib+'#rows.<body>',rationale})
      }
    }))
}

test('JS assignment symbols stay separate from lexical declarations in every checker batch',()=>
  check('js',`
    const values=new Map(), seen=new Set()
    function update(){values.set(1,true);seen.add(1)}
    class Parent {
      touch(){values.set(1,true)}
      use(){Parent.prototype.touch.call(this)}
    }
    function inspect(){Reflect.get(Object.create(null),'flag');Function.prototype.call}
  `,async({use,writes,scan})=>{
    const extras="Object.aux=spare; Reflect.aux=spare; Function.aux=spare; Map.aux=spare; Set.aux=spare;"
    await scan(extras)
    assert.deepEqual(await writes('update','confirmed'),[use+'#seen',use+'#values'])
    assert.deepEqual(await writes('use@1'),[use+'#values'])
    await scan(extras+"Object.defineProperty(Map.prototype,'set',{value:spare});"+
      "Reflect.set(Set.prototype,'add',spare); Function.prototype.call=spare")
    assert.deepEqual(await writes('update','confirmed'),[])
    assert.deepEqual(await writes('use@1'),[])
  }))
