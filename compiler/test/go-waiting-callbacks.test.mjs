import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file='src/task.go', handler='src/handler.go', id=name=>file+'#'+name
const scan=(src,more,check)=>fixture({[file]:src,...more},async(root,put)=>{
  const run=(name,args={})=>bus.dispatch(name,args,{root})
  const refresh=async(changes={},full=false)=>{
    put(changes)
    const sync=await run('sync',{full})
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,sync}
  }
  const writes=async name=>{
    const start=id(name)
    const result=await run('effects',{start,kind:'write',view:'possible'})
    assert.equal(result.staticTruth,'unknown',name)
    assert.equal(result.complete,false,name)
    assert.equal((await run('effects',{start,kind:'write'})).total,0,name)
    return result.items.map(row=>row.binding).sort()
  }
  await check({run,writes,refresh,...await refresh()})
})

const model=`package task
var Ready,Work,Done,Other int
var q=make(chan int)
func worker(){Ready++;for range q {Work++};Done++}
func safe(){Other++}
func Push(){q<-1}
func Start(){go worker()}
func run(fn func()){fn()}
func relay(cb func()){run(cb)}
`

test('Go a waiting callback stops startup through arguments, results and keyed slots only when invoked',()=>
  scan(model+`
func Callback(){go run(worker)}
func Forward(){go relay(worker)}
func Inline(){go run(func(){worker()})}
func factory()func(){return worker}
func helper(){factory()()}
func Factory(){go helper()}
type Handler struct{ fn func() }
func use(){h:=Handler{fn:worker};h.fn()}
func Field(){go use()}
var tasks=map[string]func(){"waiting":worker,"safe":safe}
func waitKey(){tasks["waiting"]()}
func safeKey(){tasks["safe"]()}
func WaitingKey(){go waitKey()}
func SafeKey(){go safeKey()}
func save(fn func()){_ = fn; Other++}
func Stored(){go save(worker)}
func cycle(fn func()){cycle(fn);fn()}
func Recursive(){go cycle(worker)}
`,{},async({writes})=>{
    for (const name of ['Callback','Forward','Inline','Factory','Field','WaitingKey','Recursive'])
      assert.deepEqual(await writes(name),[],name)
    for (const name of ['Stored','SafeKey']) assert.deepEqual(await writes(name),[id('Other')],name)
    assert.deepEqual(await writes('Start'),[id('Ready')])
    assert.deepEqual(await writes('Push'),[id('Work')])
  }))

test('Go dispatch cannot borrow a separate channel delivery through a nested waiting call',()=>
  scan(model+`
var direct=make(chan int)
var indirect=make(chan int)
var parallel=make(chan int)
func Direct(){direct<-1}
func Indirect(){indirect<-1}
func Parallel(){parallel<-1}
func first(){for range direct {worker()}}
func second(){Ready++;for range indirect {relay(worker)};Done++}
func third(){for range parallel {go worker()}}
`,{},async({writes})=>{
    for (const name of ['Direct','Indirect']) assert.deepEqual(await writes(name),[],name)
    assert.deepEqual(await writes('Parallel'),[id('Ready')])
    assert.deepEqual(await writes('Push'),[id('Work')])
  }))

test('Go adding a wait in another file retires an approved callback launch across rebuild and rollback',()=>{
  const code='package task\nfunc callback(){Other++}\n'
  return scan(model+'func Launch(){go relay(callback)}\n',{[handler]:code},async({run,refresh,writes,facts,sync})=>{
    const issue=facts.uncertainties.find(u=>u.enclosing===id('Launch')&&u.kind==='unmodeled-boundary')
    const status=async()=>(await run('uncertainty inspect',{id:issue.id})).uncertainty.status
    assert.deepEqual(await writes('Launch'),[id('Other')])
    await run('uncertainty dismiss',{id:issue.id,rationale:'Reviewed the original non-blocking callback.'})
    const changed=await refresh({[handler]:code.replace('Other++','worker()')})
    assert(changed.sync.stale.includes(issue.id))
    assert.deepEqual(await writes('Launch'),[])
    assert.equal(changed.sync.factsSha,(await refresh({},true)).sync.factsSha)
    assert.equal(await status(),'stale')
    const restored=await refresh({[handler]:code})
    assert.equal(restored.sync.factsSha,sync.factsSha)
    assert.equal(await status(),'stale')
    assert.deepEqual(await writes('Launch'),[id('Other')])
  })
})
