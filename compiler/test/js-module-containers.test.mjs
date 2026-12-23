import assert from 'node:assert/strict'
import test from 'node:test'
import {WorkerPool} from '../plugins/worker.mjs'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const source=`export const grid=[[1]],data=[1], registry={hits:0}, counter={};
export function Edit(){grid[0][0]++;data[0]++; registry.hits++;counter['s']=3}
export function Change(x){x[0][0]++}
export function Run(){Change(grid)}
export function Push(){data.push(1)}
export function Alias(){const copy=data; copy.pop()}`
const use=`import {data,callbacks,sets} from './bridge'
function add(){data.push(3)}
function remove(){const stable=data; stable['pop']()}
function save(){callbacks.push(1)}
function wrong(){sets.push(5)}
function detached(){const put=data.push; put(4)}
function skip(){data.push()}
function store(v){data[0]+=v}
function lookup(){return data.at(0)}`
const providers={
  'src/state.js':`export const numbers=[1],ops={push:mark}, changed=new Set(),sets=new Map()
export function mark(x){changed.add(x)}`,
  'src/bridge.js':"export {numbers as data,ops as callbacks,sets} from './state'"
}

for (const ext of ['js','ts']) {
  const file='src/demo.'+ext,lib='src/state.'+ext
  function inspect(files,verify) {
    return fixture(files,async(root,put)=>{
      const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root}))
      const scan=async(changes={})=>{
        put(changes)
        const result=await ask('sync')
        const {facts}=await ask('facts')
        assert.deepEqual(facts.parseErrors,[])
        assert.equal(result.factsSha,(await ask('sync',{full:true})).factsSha)
        return {...result,facts}
      }
      const query=async(name,kind,view='possible')=>
        (await ask('effects',{start:file+'#'+name,kind,view})).items.map(i=>i.binding).sort()
      await verify({ask,scan,query,...await scan()})
    })
  }
  test(ext+' shared arrays and plain objects retain open update sites through immutable names and arguments',()=>
    inspect({[file]:source},async({query,facts})=>{
      const names=values=>values.map(s=>file+'#'+s)
      assert.deepEqual(facts.accesses,[])
      assert.deepEqual(await query('Edit','write'),names(['counter','data','grid','registry']))
      assert.deepEqual(await query('Edit','read'),names(['data','grid','registry']))
      assert.deepEqual(await query('Run','read'),names(['grid']))
      assert.deepEqual(await query('Run','write'),names(['grid']))
      for (const name of ['Push','Alias']) {
        assert.deepEqual(await query(name,'write'),names(['data']))
        assert.deepEqual(await query(name,'write','confirmed'),[])
      }
      assert.deepEqual(facts.uncertainties.filter(u=>u.evidence.implicit).map(u=>u.reason.expression),
        ['grid[0][0]','data[0]','registry.hits','x[0][0]'])
    }))

  const providerFiles=Object.fromEntries(Object.entries(providers).map(([path,text])=>[path.replace('.js','.'+ext),text]))
  test(ext+' a re-exported array supports a candidate operation only on a selected member of the real provider',()=>
    inspect({...providerFiles,[file]:use},async({query,ask,scan,facts})=>{
      const numbers=lib+'#numbers'
      for (const name of ['add','remove','store']) {
        assert.deepEqual(await query(name,'write'),[numbers],name)
        assert.deepEqual(await query(name,'write','confirmed'),[],name)
      }
      for (const name of ['wrong','detached','skip']) assert.deepEqual(await query(name,'write'),[],name)
      assert.deepEqual(await query('lookup','read'),[numbers])
      assert.deepEqual(await query('save','write'),[lib+'#changed'])
      const op=facts.uncertainties.find(u=>u.reason.expression==='data.push(3)')
      assert.deepEqual(op.evidence.flow.effects,[{kind:'write',target:numbers,method:'push'}])
      const rationale='Reviewed this invocation and the current array provider.'
      await ask('uncertainty resolve',{id:op.id,binding:numbers,kind:'write',rationale})
      assert.deepEqual(await query('add','write','confirmed'),[numbers])
      const changed=await scan({[lib]:providerFiles[lib].replace('numbers=[1]','numbers={push:mark}')})
      assert(changed.stale.includes(op.id))
      assert.deepEqual(await query('add','write','confirmed'),[])
      assert.deepEqual(await query('add','write'),[lib+'#changed'])
      await scan(providerFiles)
      assert.deepEqual(await query('add','write','confirmed'),[])
      assert.deepEqual(await query('add','write'),[numbers])
    }))
}
