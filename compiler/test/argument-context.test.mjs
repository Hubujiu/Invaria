import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'
import {effects} from '../model/navigation.mjs'

const programs = {
  ts:`export const red=new Map(), blue=new Map();
function fill(){ red.clear() }
function drop(){ blue.clear() }
function invoke(x,f){f()}
function relay(f){invoke(42,f)}
export function left(){relay(fill)}
export function right(){relay(drop)}
export function both(){relay(fill);relay(drop)}
export function direct(){invoke(3,drop)}`,
  py:`red = {}
blue = {}
def fill(): red[1]=1
def drop(): blue[2]=2
def invoke(x, f): f()
def relay(f): invoke(f=f,x=42)
def left(): relay(fill)
def right(): relay(drop)
def both(): relay(fill); relay(drop)
def direct(): invoke(3, drop)`,
  go:`package test
var red = map[int]int{}
var blue = map[int]int{}
func fill(){red[1]=1}
func drop(){blue[2]=2}
func invoke(x int,f func()){f()}
func relay(f func()){invoke(42,f)}
func left(){relay(fill)}
func right(){relay(drop)}
func both(){relay(fill); relay(drop)}
func direct(){invoke(3,drop)}`
}
const labels = response=>response.items.map(i=>i.binding.split('#')[1]).sort()
const sample = (ext,code,check)=>()=>fixture({['src/port.'+ext]:code},async(root,put)=>{
  const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  await run('sync')
  const projection = async()=>(await run('projection')).projection
  const results = (start,extra={})=>run('effects',{start,view:'possible',kind:'write',...extra})
  return check({run,projection,put,results})
})

for (const [ext,code] of Object.entries(programs))
  test(ext+': forwarded arguments stay with the invocation that supplied them',sample(ext,code,
    async({results,run,projection})=>{
      const p = await projection()
      const u = p.uncertainties.find(u=>u.enclosing.endsWith('#invoke') && u.evidence.flow)
      assert.deepEqual(u.evidence.flow.targets.map(id=>id.split('#')[1]).sort(),['drop','fill'])
      assert.equal(u.evidence.flow.parameter.index,1)
      assert.equal(u.evidence.candidateSetClosed,false)
      for (const [fn,expected] of Object.entries({left:['red'],right:['blue'],both:['blue','red'],
        direct:['blue'],relay:['blue','red'],invoke:['blue','red']})) {
        const result = await results(fn)
        assert.deepEqual(labels(result),expected,fn)
        assert.equal(result.truth,'unknown')
        assert.equal(result.possibleTruncated,false)
        assert.equal((await results(fn,{view:'confirmed'})).total,0)
        assert.deepEqual(labels(effects(p,{start:fn,view:'possible',kind:'write'})),expected)
      }
      assert.equal((await run('trace',{start:'left',end:'drop'})).truth,'unknown')
    }))

test('a directly invoked nested closure observes its own outer invocation',sample('ts',programs.ts.replace(
  'function invoke(x,f){f()}', 'function invoke(x,f){function apply(){f()} apply()}'),
  async({results})=>{
    assert.deepEqual(labels(await results('left')),['red'])
    assert.deepEqual(labels(await results('right')),['blue'])
    assert.deepEqual(labels(await results('both')),['blue','red'])
    assert.deepEqual(labels(await results('invoke')),['blue','red'])
  }))

test('argument context survives a cycle and source changes invalidate projections and decisions',sample('ts',
  programs.ts.replace('invoke(42,f)','if(flag) relay(f); else invoke(42,f)'),async({results,run,put,projection})=>{
    const file = 'src/port.ts'
    const before = await results('left')
    assert.deepEqual(labels(before),['red'])
    assert.equal(before.possibleTruncated,false)
    const {id} = (await projection()).uncertainties.find(u=>u.enclosing.endsWith('#invoke') && u.evidence.flow)
    const rationale = 'Temporary assumption for the expiry test'
    await assert.rejects(run('uncertainty resolve',{id,to:file+'#fill',rationale}),{code:'INVALID_RESOLUTION'})
    const calls = ['fill','drop'].map(name=>({from:file+'#invoke',to:file+'#'+name}))
    await run('uncertainty resolve',{id,supplementalFacts:{calls},rationale})
    assert.deepEqual(labels(await results('left',{view:'confirmed'})),['red'])
    assert.deepEqual(labels(await results('right',{view:'confirmed'})),['blue'])
    put({[file]:programs.ts.replace('invoke(42,f)','if(flag) relay(f); else invoke(42,f)').replace('left(){relay(fill)','left(){relay(drop)')})
    const change = await run('sync')
    assert(change.stale.includes(id))
    assert.deepEqual(labels(await results('left')),['blue'])
    assert.deepEqual(labels(await results('both')),['blue','red'])
    const incremental = await projection()
    await run('sync',{full:true})
    assert.deepEqual(await projection(),incremental)
  }))

test('file operations reached through a formal parameter keep the file identity, not the address field',
  sample('ts',`import fs from 'node:fs'
const first='a',second='b'
function save(path){fs.writeFileSync(path,'x')}
export function writeA(){save(first)}
export function writeB(){save(second)}
export function writeBoth(){save(first); save(second)}`,async({results})=>{
    assert.deepEqual(labels(await results('writeA')),['first::file'])
    assert.deepEqual(labels(await results('writeB')),['second::file'])
    assert.deepEqual(labels(await results('writeBoth')),['first::file','second::file'])
    assert.deepEqual(labels(await results('save')),['first::file','second::file'])
  }))

test('an incomplete evidence preview cannot prune a callee or its other arguments',
  sample('ts',programs.ts+'\n'+Array.from({length:70},(_,i)=>'function invoke'+i+'(){relay(fill)}').join('\n'),
    async({projection,results})=>{
      const flow = (await projection()).uncertainties.find(u=>u.evidence.flow?.role==='invoke').evidence.flow
      assert.equal(flow.previewOnly,true)
      assert(!flow.parameter)
      assert.deepEqual(labels(await results('left')),['blue','red'])
      assert.equal((await results('left')).truth,'unknown')
    }))

test('independent hints are not pruned and reviewed paths do not inherit static argument origins',
  sample('ts',programs.ts,async({projection})=>{
    const p = await projection()
    const dispatch = p.uncertainties.find(u=>u.enclosing.endsWith('#invoke') && u.evidence.flow)
    const drop = dispatch.evidence.flow.targets.find(id=>id.endsWith('#drop'))
    const ask = ()=>labels(effects(p,{start:'left',view:'possible',kind:'write'}))
    dispatch.evidence.symbolHints = [{provider:'elsewhere',symbolId:drop}]
    assert.deepEqual(ask(),['blue','red'])
    const reviewed = structuredClone(p)
    const step = reviewed.calls.find(c=>c.from.endsWith('#left'))
    step.uncertaintyId = 'unc_a'
    step.provenance = 'human'
    delete reviewed.uncertainties.find(u=>u.id===dispatch.id).evidence.symbolHints
    assert.deepEqual(labels(effects(reviewed,{start:'left',view:'possible',kind:'write'})),['blue','red'])
  }))
