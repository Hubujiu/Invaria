import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const io='src/archive.ts',paths='src/Report.java',streams='src/Log.cs'
const id=name=>io+'#'+name
const left=id('left::directory'),right=id('right::directory'),record=id('record::file')
const handle=streams+'#Log.channel',report=paths+'#Report.path',count=paths+'#Report.count',audit=paths+'#audit'
const files={
  [io]:`import fs from 'node:fs'
    import {join} from 'node:path'
    const left='team/source',right='team/destination',record='report.txt'
    export function copy(){
      fs.copyFileSync(
        join(left,'log'),
        join(right,'log'))
    }
    export function save(input:string){fs.writeFileSync(input,'log')}
    export function enumerate(dir:string){fs.readdirSync(dir)}
    export function dispatch(cb:()=>void){cb()}
    function write(path:string){fs.writeFileSync(path,'log')}
    export function direct(){write(record)}
    export function derived(){write(join(right,'log'))}`,
  [paths]:'import java.nio.file.Path; class Report { Path path; int count; void audit(){} }',
  [streams]:'using System.IO; class Log { FileStream channel; }'
}
const rationale='Review this operation on its supplied resources.'
const scenario=verify=>fixture(files,async(root,put)=>{
  const run=(op,args={})=>bus.dispatch(op,args,{root})
  await run('sync')
  const {facts}=await run('facts')
  assert.deepEqual(facts.parseErrors,[])
  const pick=(name,code)=>facts.uncertainties.find(u=>u.enclosing===id(name)&&u.reason.code===code)
  const status=async u=>(await run('uncertainty inspect',{id:u.id})).uncertainty.status
  const effect=async(name,view='confirmed')=>(await run('effects',{start:id(name),view})).items.map(i=>i.kind+' '+i.binding).sort()
  const decide=(u,edges,calls=[])=>run('uncertainty resolve',{id:u.id,rationale,supplementalFacts:{
    ...(edges.length&&{accesses:edges.map(([kind,binding])=>({from:u.enclosing,kind,binding}))}),
    ...(calls.length&&{calls:calls.map(to=>({from:u.enclosing,to}))})
  }})
  const reopen=u=>run('uncertainty reopen',{id:u.id,rationale})
  return verify({run,put,facts,pick,status,effect,decide,reopen})
})

const invalid = {code:'INVALID_RESOLUTION'}
async function active(run,issue) {
  const {model} = await run('model'), {projection} = await run('projection')
  assert.deepEqual(projection.calls,model.calls)
  assert.deepEqual(projection.accesses,model.accesses)
  return [...projection.calls,...projection.accesses].filter(row=>row.uncertaintyId===issue.id)
    .map(row=>row.to ? 'call '+row.to : row.kind+' '+row.binding).sort()
}

test('A copy review stays on one operand even when another valid access accompanies an extra effect',
  ()=>scenario(async({run,put,facts,pick,status,effect,decide,reopen})=>{
    const source=pick('copy','VALUE_READ'),dest=pick('copy','VALUE_WRITE')
    assert.notEqual(source.id,dest.id)
    assert.deepEqual(source.site,dest.site)
    assert.deepEqual([source,dest].map(u=>[u.evidence.argumentSite.line,u.evidence.flow.targets]),[
      [6,[left]],[7,[right]]
    ])
    const read=['read',left],write=['write',right]
    for(const bad of [write,['read',handle],['read',count],['write',report]]) {
      await assert.rejects(decide(source,[bad]),invalid)
      await assert.rejects(decide(source,[read,bad]),invalid)
      await assert.rejects(decide(source,[bad,read]),invalid)
    }
    await assert.rejects(decide(source,[read],[audit]),invalid)
    await assert.rejects(decide(dest,[write,read]),invalid)
    assert.deepEqual(await effect('copy'),[])
    assert.deepEqual(await active(run,source),[])
    await decide(source,[read])
    assert.equal(await status(dest),'pending')
    assert.deepEqual(await effect('copy'),['read '+left])
    await decide(dest,[write])
    const model=(await run('model')).model
    const projected=(await run('projection')).projection
    const {items}=await run('effects',{start:id('copy'),groupBy:'operation'})
    for (const [u,role] of [[source,'source'],[dest,'destination']]) {
      const approved=model.accesses.find(a=>a.uncertaintyId===u.id)
      const witness=items.find(i=>i.path.at(-1).uncertaintyId===u.id).path.at(-1)
      for(const edge of [approved,witness,projected.accesses.find(a=>a.uncertaintyId===u.id)]) {
        assert.deepEqual(edge.operand,{object:'file',action:'contents',role})
        assert.deepEqual(edge.argumentSite,u.evidence.argumentSite)
        assert.deepEqual(edge.pathRelations,['child'])
      }
    }
    await reopen(source)
    assert.deepEqual(await active(run,source),[])
    assert.deepEqual(await active(run,dest),['write '+right])
    assert.deepEqual((await run('facts')).facts,facts)
    put({[io]:files[io].replace('team/destination','other/destination')})
    const sync=await run('sync')
    assert(sync.stale.includes(dest.id))
    assert.deepEqual(await effect('copy'),[])
    assert.deepEqual(await active(run,dest),[])
    assert.equal((await run('sync',{full:true})).factsSha,sync.factsSha)
  }))

test('An unsupplied file or directory input permits compatible manual resources across languages',
  ()=>scenario(async({run,pick,status,effect,decide,reopen})=>{
    const save=pick('save','VALUE_WRITE'),list=pick('enumerate','VALUE_READ')
    for (const [u,domain] of [[save,'file'],[list,'directory']]) {
      assert.deepEqual(u.evidence.flow.targets,[])
      assert.equal(u.evidence.flow.resourceKind,domain)
    }
    const writes=[['write',report],['write',handle]],reads=[['read',left],['read',right]]
    for (const wrong of [['write',right],['write',count],['read',report]])
      await assert.rejects(decide(save,[...writes,wrong]),invalid)
    await assert.rejects(decide(list,[...reads,['read',handle]]),invalid)
    await assert.rejects(decide(save,writes,[audit]),invalid)
    await decide(save,writes)
    await decide(list,reads)
    await run('sync',{full:true})
    for(const [u,fn,rows] of [[save,'save',writes],[list,'enumerate',reads]]) {
      const expected=rows.map(row=>row.join(' ')).sort()
      assert.equal(await status(u),'resolved')
      assert.deepEqual(await effect(fn),expected)
      assert.deepEqual(await active(run,u),expected)
    }
    await reopen(save)
    assert.deepEqual(await effect('save'),[])
    assert.equal(await status(list),'resolved')
  }))

test('A helper with real file and directory arguments can cover both while preserving each caller',
  ()=>scenario(async({run,pick,effect,decide,reopen})=>{
    const write=pick('write','VALUE_WRITE')
    assert.deepEqual(write.evidence.flow.targets,[record,right].sort())
    assert.equal(write.evidence.flow.parameter.index,0)
    const both=[['write',record],['write',right]]
    await assert.rejects(decide(write,[both[0]]),invalid)
    await assert.rejects(decide(write,[...both,['read',record]]),invalid)
    await assert.rejects(decide(write,[...both,['write',count]]),invalid)
    await assert.rejects(decide(write,[...both,['write',handle]]),invalid)
    await assert.rejects(decide(write,[...both,['write',left]]),invalid)
    assert.deepEqual(await effect('derived'),[])
    await decide(write,both)
    assert.deepEqual(await effect('direct'),['write '+record])
    assert.deepEqual(await effect('derived'),['write '+right])
    assert.deepEqual(await active(run,write),['write '+record,'write '+right].sort())
    await reopen(write)
    assert.deepEqual(await effect('direct'),[])
    assert.deepEqual(await effect('derived','possible'),['write '+right])
  }))

test('A manual dynamic dispatch decision can still describe its calls and multiple observed effects',
  ()=>scenario(async({run,pick,decide,effect})=>{
    const callback=pick('dispatch','DYNAMIC_DISPATCH')
    assert.equal(callback.subject.effectBound,'may-call')
    await decide(callback,[['read',report],['write',handle]],[audit])
    assert.deepEqual(await active(run,callback),['call '+audit,'read '+report,'write '+handle])
    assert.deepEqual(await effect('dispatch'),['read '+report,'write '+handle])
  }))

test('A partial operand suggestion cannot reverse a read, while other resources and methods remain reviewable',
  ()=>scenario(async({run,put,pick,effect,status,reopen})=>{
    const read=pick('copy','VALUE_READ')
    const propose=(kind,target)=>put({'invaria.bindings.json':{version:1,bindings:[{
      id:'origin',uncertaintyId:read.id,from:read.enclosing,kind,target,complete:false,rationale,evidence:[io]
    }]}})
    propose('write',left)
    await assert.rejects(run('bindings preview'),invalid)
    for (const [kind,target] of [['read',handle],['call',audit]]) {
      propose(kind,target)
      const {generationId,reviewDigest}=await run('bindings preview')
      await run('bindings import',{generationId,reviewDigest})
      assert.equal(await status(read),'partial')
      assert.deepEqual(await active(run,read),[])
      assert.deepEqual(await effect('copy'),[])
      const extra=kind==='read'?['read '+handle]:[]
      assert.deepEqual(await effect('copy','possible'),['read '+left,...extra,'write '+right].sort())
      await reopen(read)
    }
  }))
