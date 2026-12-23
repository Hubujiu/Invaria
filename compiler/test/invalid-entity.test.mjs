import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/store.ts', binding = file+'#rows'
const modules = {core:file,client:'src/client.ts'}
const files = {
  [file]:'export const rows=new Map(); export function save(){rows.clear()} export function idle(){}',
  'src/client.ts':"import {rows} from './store'; export function edit(){rows.clear()}"
}
const literal = {owner:'core',binding,public:['save']}
const alias = {...literal,binding:'core#rows'}
const wrong = {...literal,bindingMode:'location'}
const client = root=>(cmd,args={})=>bus.dispatch(cmd,args,{root})

function unknown(answer,gap) {
  assert.equal(answer.connected,false)
  assert.equal(answer.truth,'unknown')
  assert.equal(answer.staticTruth,'unknown')
  assert(answer.uncertainFrontiers.includes(gap.id))
  assert(answer.assumptions.includes(gap.id))
  assert(!answer.items?.length)
}

test('losing a path binding is a blind spot, including on the next incremental generation',()=>fixture({
  [file]:"import fs from 'node:fs'; const disk='memo'; export function save(){fs.writeFileSync(disk,'ok')}",
  'invaria.json':{modules:{core:'src'},entities:{memo:{...wrong,binding:file+'#disk::file'}}}
},async(root,put)=>{
  const run = client(root), query = {start:'save',end:'memo'}
  await run('sync',{initFromRepo:true})
  assert.equal((await run('effects',{start:'save',view:'possible',binding:'memo'})).total,1)
  put({[file]:'export function save(){}'})
  for (const full of [false,true]) {
    await run('sync',{full})
    const [gap] = (await run('findings',{entity:'memo',rule:'BINDING'})).items
    unknown(await run('route',{entity:'memo'}),gap)
    unknown(await run('trace',query),gap)
    unknown(await run('trace',{start:'memo',end:'save'}),gap)
    for (const [name,args] of [['effects',{start:'save',binding:'memo'}],['impact',{target:'memo'}],['refs',{target:'memo'}]])
      await assert.rejects(run(name,args),{code:'UNKNOWN_TARGET'})
  }
}))

test('an invalid location cannot borrow a witness or ownership from its literal symbol ID',()=>fixture({
  ...files,'invaria.json':{modules,entities:{bad:{...wrong,public:['save','idle']}}}
},async root=>{
  const run = client(root)
  await run('sync',{initFromRepo:true})
  const {projection:p} = await run('projection')
  const gap = p.diagnostics.find(d=>d.rule==='BINDING')
  assert(!p.diagnostics.some(d=>d.rule==='OWNER_WRITE' || d.rule==='ENTRY_SCOPE'))
  assert.deepEqual(p.entities[0].paths,[null,null])
  assert(!p.entities[0].storage)
  for (const proof of p.entities[0].proofs) {
    assert.equal(proof.truth,'unknown')
    assert(proof.uncertainFrontiers.includes(gap.id))
  }
  unknown(await run('route',{entity:'bad'}),gap)
  unknown(await run('route',{entity:'bad',entry:'save',caller:'save'}),gap)
  unknown(await run('trace',{start:'save',end:'bad'}),gap)
  assert.equal((await run('trace',{start:'save',end:binding})).staticTruth,'true')
  const [write] = (await run('effects',{start:'edit',binding,kind:'write'})).items
  assert.equal(write.staticTruth,'true')
  assert.equal(write.entity,undefined)
  assert.equal(write.diagnostics,undefined)
}))

test('conflicting aliases fail together, and an invalid spelling cannot mask a valid owner',()=>fixture(files,async root=>{
  const run = client(root)
  await run('sync')
  for (const entities of [{literal,alias},{alias,literal},{wrong,alias},{alias,wrong}]) {
    await run('policy import',{policy:{modules,entities}})
    const {model} = await run('model')
    const gaps = model.diagnostics.filter(d=>d.rule==='BINDING')
    const conflict = !!entities.literal
    assert.deepEqual(gaps.map(d=>d.entity).sort(),conflict ? ['alias','literal'] : ['wrong'])
    for (const gap of gaps) unknown(await run('trace',{start:'save',end:gap.entity}),gap)
    const [write] = (await run('effects',{start:'edit',binding})).items
    assert.equal(write.entity,conflict ? undefined : 'alias')
    assert.equal(write.diagnostics?.[0].rule,conflict ? undefined : 'OWNER_WRITE')
    if (!conflict) {
      assert.equal((await run('trace',{start:'save',end:'alias'})).truth,'true')
      assert.equal((await run('route',{entity:'alias'})).truth,'true')
    }
  }
}))
