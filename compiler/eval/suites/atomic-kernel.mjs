import fs from 'node:fs'
import path from 'node:path'
import { bus as compiler } from '../../commands/index.mjs'
import assert from 'node:assert/strict'
import { createBus, defineCommand } from '../../core/command.mjs'
import { defineOp } from '../../core/op.mjs'
import { transaction } from '../../core/store.mjs'
import { record, object, integer, Uncertainty, ParseError, validate } from '../../core/schema.mjs'
import { fixture } from '../../test/helpers.mjs'

const args = object({ step:integer },['step'])
const op = (id, mode, execute) => defineOp({ id, mode, inputSchema:args, outputSchema:args, execute })
function testBus() {
  const steps = [
    op('test.first','write',(input,{store}) => { store.setPolicy(input); return input }),
    op('test.second','write',(input,{store}) => {
      store.plugin('test',{ test:true })
      if (input.step === 2) throw Error('injected')
      return input
    }),
    op('test.third','write',(input,{store}) => {
      store.commitGeneration({ snapshotSha:'a', pluginsSha:'b', roots:['src'], factsSha:'c', builds:[] })
      return input.step === 3 ? {} : input
    })
  ]
  return createBus([defineCommand({ name:'test apply', description:'example', inputSchema:args, steps }),
    defineCommand({ name:'test read', description:'example', inputSchema:object(), steps:[
      defineOp({ id:'test.read', mode:'read', inputSchema:record, outputSchema:record,
        execute:(_, { store }) => ({ policy:store.policy(), plugins:store.plugins(), canWrite:!!store.setPolicy }) })
    ] })])
}

export const cases = {
  'snapshot-isolation':()=>fixture({'src/a.ts':'export const name = "first"','invaria.json':{modules:{app:'src'}}},async (root,put)=>{
    const run = (name,args={})=>compiler.dispatch(name,args,{root})
    const first = await run('sync',{initFromRepo:true})
    const before = await run('status')
    assert.equal(before.generationId,first.generationId)
    put({'src/a.ts':'export const name = "changed"'})
    const symlink = (from,to)=>fs.symlinkSync(path.join(root,from),path.join(root,to))
    symlink('src','linked')
    symlink('.invaria','hidden')
    for (const out of ['linked/report.html','hidden/state.sqlite','hidden/nested/report.html']) {
      await assert.rejects(run('check',{out}),{code:'INVALID_OUTPUT'})
      assert.deepEqual(await run('status'),before)
    }
    assert(!fs.existsSync(path.join(root,'src/report.html')))
    assert((await run('read',{file:'src/a.ts'})).source.includes('first'))
    symlink('src/a.ts','src/alias.ts')
    await assert.rejects(run('sync'),/symbolic link/)
    put({'src/alias.ts':null,'invaria.analysis.json':{ecmascript:{unexpected:true}}})
    await assert.rejects(run('sync'),{code:'PROFILE'})
    put({'invaria.analysis.json':null})
    assert.deepEqual(await run('status'),before)
    await run('sync')
    assert((await run('read',{file:'src/a.ts'})).source.includes('changed'))
    for (const suffix of ['','-wal','-shm','-journal']) await fixture({},async dir=>{
      fs.mkdirSync(path.join(dir,'.invaria'))
      fs.symlinkSync(path.join(dir,'missing'),path.join(dir,'.invaria/state.sqlite'+suffix))
      await assert.rejects(compiler.dispatch('sync',{},{root:dir}),{code:'INVALID_STATE'})
      assert(!fs.existsSync(path.join(dir,'missing')))
    })
  }),
  schemas() {
    const site = {file:'src/a',line:1,column:1}
    const candidate = { ...site, name:'x' }
    const valid = { id:'unc_0123456789abcdef', layer:'language',plugin:'x',kind:'dynamic-key',
      site,enclosing:'src/a#f',codeDigest:'a'.repeat(64),subject:{kind:'call',effectBound:'may-call'},
      reason:{code:'DYNAMIC',summary:'variable'},evidence:{candidates:[candidate],candidateSetClosed:false} }
    validate(Uncertainty,valid)
    validate(ParseError,{site,code:'SYNTAX',message:'missing bracket'})
    assert.throws(() => validate(ParseError,valid))
    for (const invalid of [{site:{...site,line:-1}}, {kind:'syntax'}, {codeDigest:null},
      {evidence:{...valid.evidence,candidates:[candidate,{...candidate,name:'y'}]}},
      {evidence:{...valid.evidence,candidates:Array.from({length:17},(_,i)=>({...candidate,line:i+1}))}}])
      assert.throws(() => validate(Uncertainty,{...valid,...invalid}))
  },
  'transaction-rollback':() => fixture({}, async root => {
    const bus = testBus()
    await bus.dispatch('test apply',{step:1},{root})
    const baseline = await bus.dispatch('test read',{},{root})
    assert.deepEqual(baseline,{ plugins:[{test:true}], policy:{step:1}, generationId:1, canWrite:false })
    for (const step of [2,3]) {
      await assert.rejects(bus.dispatch('test apply',{step},{root}), step === 2 ? /injected/ : /output/)
      assert.deepEqual(await bus.dispatch('test read',{},{root}),baseline)
    }
    const results = await Promise.all([4,5,6].map(step => bus.dispatch('test apply',{step},{root})))
    assert.deepEqual(results.map(r => r.generationId),[2,3,4])
  }),
  'read-isolation':() => fixture({}, async root => {
    const bus = testBus()
    await bus.dispatch('test apply',{step:1},{root})
    await transaction(root,'read',async ({read,write}) => {
      assert.equal(write,undefined)
      assert.equal(read.latest().generationId,1)
      await bus.dispatch('test apply',{step:4},{root})
      assert.deepEqual(read.policy(),{step:1})
      assert.equal(read.latest().generationId,1)
    })
    assert.equal((await bus.dispatch('test read',{},{root})).generationId,2)
  }),
  'command-parity':() => fixture({}, async root => {
    const bus = testBus()
    const tools = bus.mcpTools()
    for (const spec of bus.describe()) {
      const tool = tools.find(t => t.name === spec.tool)
      assert.equal(tool.annotations.readOnlyHint,spec.mode === 'read')
      assert.deepEqual(tool.inputSchema,spec.inputSchema)
      assert.deepEqual(tool.outputSchema,spec.outputSchema)
      assert.deepEqual(await bus.invoke(tool.name,{bad:true},{root}),await bus.invoke(spec.name,{bad:true},{root}))
    }
    assert.deepEqual(await bus.dispatch('test read',{},{root}),await bus.dispatch('invaria_test_read',{},{root}))
  })
}
