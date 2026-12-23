import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {argumentIndex,parameterKey,transfer} from '../model/arguments.mjs'
import {effects} from '../model/navigation.mjs'
import {fixture} from './helpers.mjs'

const programs = {
  js:`import fs from 'node:fs'
export const left='left.log',right='right.log'
function save(path){function relay(){function write(){fs.writeFileSync(path,'x')} write()} relay()}
export function first(){save(left)}
export function second(){save(right)}
export function both(){save(left); save(right)}
`,
  py:`left='left.log'
right='right.log'
def save(path):
    def relay():
        def write(): open(path,'w')
        write()
    relay()
def first(): save(left)
def second(): save(right)
def both(): save(left); save(right)
`
}

for (const [lang,source] of Object.entries(programs)) {
  const file = 'src/store.'+lang
  const paths = ['left','right'].map(n=>file+'#'+n+'::file')
  const policy = {modules:{app:'src'},entities:Object.fromEntries(['L','R'].map((id,i)=>[id,
    {owner:'app',binding:paths[i],bindingMode:'location',public:[i?'second':'first','both']}]))}
  test(lang+' nested calls keep the capturing invocation through review and edits',()=>
    fixture({[file]:source,'invaria.json':policy},async(root,put)=>{
      const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root})
      await ask('sync',{initFromRepo:true})
      const get = async()=>(await ask('projection')).projection
      const u = (await get()).uncertainties.find(u=>u.evidence.flow?.parameter)
      assert.equal(u.evidence.flow.parameter.owner,file+'#save')
      async function check(view) {
        const p = await get()
        assert(!p.diagnostics.some(d=>['ENTRY_SCOPE','BINDING','ENTRY'].includes(d.rule)))
        for (const [start,expected] of [['first',paths.slice(0,1)],['second',paths.slice(1)],['both',paths],['save',paths]]) {
          const query = {start,view,kind:'write'}
          const {generationId,variant,...result} = await ask('effects',query)
          assert.deepEqual(result.items.map(i=>i.binding).sort(),expected,start)
          assert.deepEqual(effects(p,query),result)
          if (view==='possible') assert.equal(result.complete,false)
          else for (const [i,end] of ['L','R'].entries())
            assert.equal((await ask('trace',{start,end})).total>0,expected.includes(paths[i]))
        }
      }
      await check('possible')
      const accesses = paths.map(binding=>({kind:'write',binding,from:u.enclosing}))
      await ask('uncertainty resolve',{id:u.id,supplementalFacts:{accesses},rationale:'Review both supplied paths.'})
      await check('confirmed')
      put({[file]:source.replace('save(left)','save(right)')})
      assert((await ask('sync')).stale.includes(u.id))
      const result = await ask('effects',{start:'first',kind:'write',view:'possible'})
      assert.deepEqual(result.items.map(i=>i.binding),paths.slice(1))
      const incremental = await get()
      await ask('sync',{full:true})
      assert.deepEqual(await get(),incremental)
    }))
}

test('sibling calls and recursion keep local captures but a new owner gets fresh inputs',()=>
  fixture({'src/local.js':`export const a=new Map(),b=new Map()
function red(){a.clear()}
function blue(){b.clear()}
function exec(cb,n) {
  function use(){cb()}
  function relay(k){if(k)relay(k-1); else use()}
  relay(n)
}
export function left(){exec(red,2)}
export function right(){exec(blue,2)}
export function mixed(){exec(red,2);exec(blue,2)}
`},async root=>{
    const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root})
    await ask('sync')
    const u = (await ask('facts')).facts.uncertainties.find(u=>u.evidence.flow?.parameter)
    for (const view of ['possible','confirmed']) {
      if (view==='confirmed') {
        const calls = u.evidence.flow.targets.map(to=>({from:u.enclosing,to}))
        await ask('uncertainty resolve',{id:u.id,supplementalFacts:{calls},rationale:'Review both callbacks.'})
      }
      for (const [start,want] of [['left',['a']],['right',['b']],['mixed',['a','b']]]) {
        const result = await ask('effects',{start,kind:'write',view})
        assert.deepEqual(result.items.map(i=>i.binding.split('#')[1]).sort(),want)
        if (view==='possible') assert.equal(result.possibleTruncated,false)
        else assert.equal(result.truncated,false)
      }
    }
  }))

test('an escaped local callback cannot borrow the direct invocation of the same declaration',()=>
  fixture({'src/local.js':`export const a=new Map(),b=new Map()
function red(){a.clear()}
function blue(){b.clear()}
function invoke(fn){fn()}
function exec(cb,direct) {
  function use(){cb()}
  function relay(){use()}
  if(direct===true) relay()
  else invoke(relay)
}
export function left(){exec(red,true)}
export function right(){exec(blue,false)}
`},async root=>{
    const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root})
    await ask('sync')
    const gaps = (await ask('facts')).facts.uncertainties.filter(u=>u.evidence.flow?.parameter)
    assert.equal(gaps.length,2)
    for (const view of ['possible','confirmed']) {
      if (view==='confirmed') for (const u of gaps) {
        const calls = u.evidence.flow.targets.map(to=>({from:u.enclosing,to}))
        await ask('uncertainty resolve',{id:u.id,supplementalFacts:{calls},rationale:'Review the local callback.'})
      }
      for (const [start,want] of [['left',['a']],['right',['a','b']]]) {
        const result = await ask('effects',{start,kind:'write',view})
        assert.deepEqual(result.items.map(i=>i.binding.split('#')[1]).sort(),want)
        assert.equal(result.complete,false)
      }
    }
  }))

// IDs carry no lexical naming convention. A declaration elsewhere, a
// callback passed to another frame or an incomplete chain loses the input.
test('only the witnessed static chain can carry a capture',()=>{
  const file = 'src/demo.js'
  const symbols = new Map([['O',3,10],['M',4,9],['N',5,6],['X',11,12]].map(([id,line,end])=>
    [id,{id,file,line,column:1,end,kind:'function'}]))
  const edge = (from,to,line)=>({file,from,to,line,end:line,column:2,provenance:'static'})
  const outer = edge('O','M',7), inner = edge('M','N',6), outside = edge('O','X',8)
  const steps = ['a','b'].map((source,i)=>({...edge('P','O',13+i),index:0,source}))
  const flow = {parameter:{owner:'O',index:0},steps}
  const u = {enclosing:'N',evidence:{flow},layer:'language',subject:{kind:'call'}}
  const build = calls=>argumentIndex({calls,uncertainties:[u]},{symbols})
  const inputs = build([outer,inner,outside,edge('X','N',11),edge('M','O',8)])
  const [a,b] = steps.map(e=>transfer(inputs,e))
  const frame = transfer(inputs,outer,a)
  assert.deepEqual(transfer(inputs,inner,frame),a)
  assert.deepEqual(transfer(inputs,steps[1],frame),b)
  assert.notDeepEqual(a.get(parameterKey('O',0)),b.get(parameterKey('O',0)))
  for (const changed of [outside,{...outer,column:9},{...outer,uncertaintyId:'unc_a',provenance:'candidate'},
    {...outer,uncertaintyId:'unc_a',provenance:'human'}])
    assert.equal(transfer(inputs,changed,a),undefined)
  assert.equal(transfer(inputs,edge('M','O',8),frame),undefined)
  assert.equal(transfer(inputs,inner),undefined)
  const wide = build([outer,inner,...Array.from({length:64},()=>edge('M','N',5))])
  assert.equal(transfer(wide,outer,a),undefined)
})
