import {fork} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,rmSync} from 'node:fs'
import {isAbsolute,join} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'

// Optional trusted native add-on. It is never imported by the compiler.
const [addon,flag,...extra]=process.argv.slice(2)
assert(addon && isAbsolute(addon) && (!flag||flag==='--events') && !extra.length,
  'Use node run.mjs /absolute/path/to/better-sqlite3 [--events]')
const drivers = ['node','better']
const directory = mkdtempSync(join(tmpdir(),'invaria-sqlite-'))
function start(name){
  const child = fork(new URL('./worker.mjs',import.meta.url),[name,addon])
  const guard = setTimeout(()=>child.kill(),30000).unref()
  child.once('exit',()=>clearTimeout(guard))
  // Only one outstanding RPC per worker. Parallelism is between processes.
  async function call(op,arg){
    assert(child.connected,name+' worker disconnected')
    const stop=new AbortController()
    const options={signal:stop.signal}
    try {
      const pending=Promise.race([
        once(child,'message',options),
        once(child,'exit',options).then(([code,signal])=>{
          throw Error(name+' worker exited on '+op+': '+(signal||code))
        })
      ])
      child.send([op,arg])
      const [{data,error}]=await pending
      if(error)throw Error(name+' '+op+'\n'+error)
      return data
    }finally{stop.abort()}
  }
  return {call,child}
}

const actors = []
const both = (op,arg) => Promise.all(actors.map(a=>a.call(op,arg)))
async function trial(mode,n,round){
  const file = join(directory,[mode,n,round].join('-')+'.db')
  const stock = n/2+1
  const first = (round-1)%2, second = 1-first
  await actors[first].call('open',file)
  assert.deepEqual(await actors[first].call('init',{stock,mode}),[stock,0])
  await actors[second].call('open',file)
  const versions = await both('version')
  for(const v of versions) assert.equal(v.mode,mode)
  const a = actors[first], b = actors[second]
  const check = async (qty,rows)=>assert.deepEqual(await both('state'),[[qty,rows],[qty,rows]])
  assert.notEqual(a.child.pid,b.child.pid)
  assert.deepEqual(await a.call('hold'),[stock-1,1])
  assert.deepEqual(await b.call('state'),[stock,0])
  const lock = await b.call('locked')
  await a.call('rollback')
  await check(stock,0)

  const replies = new Map(), constraints = {}
  for(let pair=0;pair<n/2;pair++) {
    const calls = [first,second].map(i=>actors[i].call('reserve',drivers[i]+'-'+pair))
    const result = await Promise.all(calls)
    for (const row of result) replies.set(row.req,row)
    if (!pair) {
      // Fail after the decrement by reusing a committed request ID.
      constraints.unique = await b.call('duplicate',result[0].req)
      constraints.quantity = await a.call('negative')
      await check(stock-2,2)
    }
  }
  const [x,y] = await both('audit')
  assert.deepEqual(x,y)
  assert.deepEqual(x.integrity,['ok'])
  assert.equal(replies.size,n)
  assert.equal(x.events.length,n)
  const writes = {node:0,better:0}
  let qty = stock, seq = 0, lastUnit
  for (const {seq:id,...row} of x.events) {
    assert.equal(id,++seq)
    assert.deepEqual(row,replies.get(row.req))
    assert(replies.delete(row.req))
    assert.equal(row.req,row.writer+'-'+Math.floor((seq-1)/2))
    assert.equal(row.pre,qty)
    assert.equal(row.ok,Number(qty>0))
    if (qty===1) lastUnit = row.writer
    writes[row.writer] += row.ok
    qty -= row.ok
    assert.equal(row.post,qty)
  }
  assert.equal(qty,0)
  assert.equal(x.qty,qty)
  for (const count of Object.values(writes)) assert(count>0 && count<n/2)
  const pids = actors.map(a=>a.child.pid)
  assert.equal(replies.size,0)
  await both('close')
  // Reopen after both handles close to verify the persisted WAL/DELETE result.
  await actors[second].call('open',file)
  assert.deepEqual(await actors[second].call('audit'),x)
  await actors[second].call('close')
  return {mode,n,round,stock,writes,denied:n-stock,lastUnit,pids,versions,holder:drivers[first],
    lock,...constraints,final:x.qty,integrity:[x.integrity[0],y.integrity[0]],events:x.events}
}
try {
  for(const name of drivers)actors.push(start(name))
  const trials=[]
  for(const mode of ['delete','wal'])for(const n of [8,64])for(const round of [1,2]){
    trials.push(await trial(mode,n,round))
  }
  const exits = actors.map(a=>once(a.child,'exit'))
  actors.forEach(a=>a.child.disconnect())
  assert.deepEqual(await Promise.all(exits),[[0,null],[0,null]])
  // Order and which writer gets the last unit legitimately vary across runs.
  const summary = trials.map(({mode,n,round,stock,versions,holder,lock,unique,quantity,final,integrity,denied,writes})=>({
    mode,requests:n,round,stock,versions,holder,lock,unique,quantity,final,integrity,denied,
    reserved:writes.node+writes.better,bothWrote:writes.node>0&&writes.better>0
  }))
  const result={drivers,summary}
  if(flag==='--events')result.trials=trials
  console.log(JSON.stringify(result,null,2))
} finally {
  await Promise.all(actors.map(async ({child})=>{
    if(child.exitCode!==null||child.signalCode!==null)return
    const done=once(child,'exit')
    child.kill()
    await done
  }))
  rmSync(directory,{recursive:true,force:true})
}
