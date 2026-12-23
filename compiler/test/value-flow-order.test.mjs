import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const script=[
  'export function mark(){}\nexport function run(fn){fn()}\nexport function start(){run(mark)}',
  "import {run,mark} from './middle';export function added(){run(mark)}"
]
const samples={
  js:script,ts:script,
  go:['package sample\nfunc mark(){}\nfunc run(fn func()){fn()}\nfunc start(){run(mark)}',
    'package sample\nfunc added(){run(mark)}'],
  py:['def mark(): pass\ndef run(fn): fn()\ndef start(): run(mark)',
    'from middle import mark,run\ndef added(): run(mark)'],
  java:['class Middle{static void mark(){} static void run(Runnable fn){fn.run();} static void start(){run(Middle::mark);}}',
    'class Added{static void added(){Middle.run(Middle::mark);}}'],
  cs:['using System; public static class Middle{public static void Mark(){} public static void Run(Action fn){fn();} public static void Start(){Run(Mark);}}',
    'public static class Added{public static void Call(){Middle.Run(Middle.Mark);}}']
}

for (const [ext,[body,caller]] of Object.entries(samples)) {
  const middle='src/middle.'+ext, earlier='src/added.'+ext
  test(ext+' keeps callback evidence and decisions stable when an earlier file misses the cache',()=>
    fixture({[middle]:body},async(root,put)=>{
      const ask=(name,args={})=>pool.run(()=>bus.dispatch(name,args,{root}))
      const before=await ask('sync')
      put({[earlier]:caller})
      const added=await ask('sync')
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      const issue=facts.uncertainties.find(u=>u.evidence.flow?.steps.some(s=>s.file===earlier))
      assert(issue)
      const {id}=issue
      assert.deepEqual(issue.evidence.flow.steps.map(s=>s.file),[earlier,middle])
      await ask('uncertainty dismiss',{id,rationale:'Reviewed both callers of this callback.'})
      const status=async()=>(await ask('uncertainty inspect',{id})).uncertainty.status
      const rebuild=async previous=>{
        const {model}=await ask('model')
        const cached=await ask('sync')
        assert.equal(cached.factsSha,previous.factsSha)
        assert.deepEqual(cached.builds[0].stats.parsed,[])
        assert.deepEqual(cached.stale,[])
        const full=await ask('sync',{full:true})
        assert.equal(full.factsSha,previous.factsSha)
        assert.deepEqual(full.stale,[])
        assert.deepEqual((await ask('model')).model,model)
      }
      await rebuild(added)
      assert.equal(await status(),'dismissed')
      put({[earlier]:caller+'\n'})
      const rechecked=await ask('sync')
      assert.deepEqual(rechecked.stale,[])
      await rebuild(rechecked)
      assert.equal(await status(),'dismissed')
      put({[earlier]:null})
      const removed=await ask('sync')
      assert.equal(removed.factsSha,before.factsSha)
      assert.deepEqual(removed.stale,[id])
      await rebuild(removed)
      assert.equal(await status(),'stale')
    }))
}
