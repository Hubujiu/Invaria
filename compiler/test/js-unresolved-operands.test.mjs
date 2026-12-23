import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {parse} from '../plugins/builtin/languages/ecmascript/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())

for (const ext of ['js','ts']) {
  const file='src/paths.'+ext, id=name=>file+'#'+name
  test(ext+' approving a copy source cannot hide its reassigned destination',()=>fixture({
    [file]:`import {copyFileSync as send} from 'node:fs'
      const source='source'
      export function run(flag){
        let target='first'
        if (flag) target='second'
        send(source,target)
      }`
  },async root=>{
    const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root}))
    const {factsSha}=await ask('sync')
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const sites=facts.uncertainties.filter(u=>u.reason.expression==='send(source,target)')
    assert.equal(sites.length,2)
    const [read,write]=sites.sort((a,b)=>a.evidence.argumentSite.column-b.evidence.argumentSite.column)
    assert.deepEqual(read.evidence.flow.targets,[id('source::file')])
    assert.equal(write.subject.effectBound,'may-write')
    assert.deepEqual(write.evidence.flow.targets,[])
    assert.equal(write.evidence.flow.open,true)
    assert(!write.evidence.candidateSetClosed)
    assert.notEqual(read.id,write.id)
    await ask('uncertainty resolve',{id:read.id,rationale:'Review the source path independently.',
      supplementalFacts:{accesses:[{from:id('run'),binding:id('source::file'),kind:'read'}]}})
    assert.equal((await ask('sync',{full:true})).factsSha,factsSha)
    for(const view of ['possible','confirmed']) {
      const result=await ask('effects',{start:id('run'),kind:'write',view})
      assert.equal(result.complete,false)
      assert.equal(result.truth,'unknown')
      assert.deepEqual(result.items,[])
    }
  }))

  test(ext+' unresolved copy and rename operands stay distinct without granting a path to a descriptor or shadow',()=>{
    const code=`import fs from 'node:fs'
      const known='input'
      function move(flag){
        let a='old', b='new'
        if(flag){a='first'; b='second'}
        fs.cpSync(a,known)
        fs.renameSync(a,b)
        fs.copyFileSync(known,flag?'one':'two')
        fs.copyFileSync(known,3)
        fs.copyFileSync(known,null)
        fs.copyFileSync(known,...more)
      }
      function hidden(fs){fs.renameSync(a,b)}`
    const ir=parse({files:{[file]:code},paths:[file],options:{},virtualStubs:{}}).byFile[file]
    assert.deepEqual(ir.parseErrors,[])
    const paths=ir.syntax.flow.filter(r=>r.operation?.resourceKind)
    assert.deepEqual(paths.map(r=>[r.operation.kind,r.operation.argumentSite.line,!!r.value.literal]),[
      ['read',6,true],['write',6,false],['write',7,true],['write',7,true],
      ['read',8,false],['write',8,true],['read',9,false],['read',10,false]
    ])
    assert(paths[2].operation.argumentSite.column<paths[3].operation.argumentSite.column)
    assert(paths.every(r=>r.operation.certainty==='open'))
    assert.deepEqual(ir.accesses,[])
  })
}
