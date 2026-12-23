import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/grid.py', external = 'src/run.py'
const id = name=>file+'#'+name
const open = (f,name)=>f.uncertainties.filter(u=>u.enclosing===id(name) && ['UPDATE_INPUT','VALUE_WRITE'].includes(u.reason.code))
const check = (code,verify)=>()=>fixture({[file]:code},async(root,put)=>{
  const run = (name,args={})=>bus.dispatch(name,args,{root,actor:'human'})
  const scan = async(changes={})=>{
    put(changes)
    const sync = await run('sync')
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {...sync,facts}
  }
  const effects = async(start,kind='write',view='possible')=>
    (await run('effects',{start,kind,view})).items.map(row=>row.binding).sort()
  return verify({...await scan(),scan,run,effects})
})

const code = `red=[[0]]
blue=[[1]]
def update(data):
    copy=data
    label="📚"; copy[0][0]+=1
def left(): update(red)
def right(): update(blue)
`
test('Python a nested parameter update keeps an open write and a separately reviewable previous value',
  check(code,async({facts:f,run,effects,scan})=>{
    const pair = open(f,'update')
    assert.deepEqual(pair.map(u=>u.reason.expression).sort(),['copy[0][0]','copy[0][0]+=1'])
    const read = pair.find(u=>u.reason.code==='UPDATE_INPUT'), write=pair.find(u=>u!==read)
    assert.equal(read.site.column,code.split('\n')[4].indexOf('copy[')+1)
    assert.equal(read.evidence.implicit,'previous-value')
    assert.equal(write.subject.effectBound,'may-write')
    for (const u of pair) {
      assert.equal(u.evidence.flow.parameter.index,0)
      assert.deepEqual(u.evidence.flow.targets,[id('blue'),id('red')])
      assert(!u.evidence.candidateSetClosed)
    }
    const rationale = 'Review only the supplied nested operation.'
    const resolve = (u,kind)=>run('uncertainty resolve',{id:u.id,rationale,supplementalFacts:{
      accesses:u.evidence.flow.targets.map(binding=>({from:u.enclosing,kind,binding}))}})
    const checkCallers = async(kind,view)=>{
      for(const [name,target] of [['left','red'],['right','blue']])
        assert.deepEqual(await effects(id(name),kind,view),[id(target)])
    }
    await checkCallers('write','possible')
    assert.deepEqual(await effects(id('left'),'write','confirmed'),[])
    await assert.rejects(resolve(read,'write'),{code:'INVALID_RESOLUTION'})
    await resolve(read,'read')
    await checkCallers('read','confirmed')
    await checkCallers('write','possible')
    await resolve(write,'write')
    await run('uncertainty reopen',{id:read.id,rationale})
    await checkCallers('write','confirmed')
    assert.deepEqual(await effects(id('left'),'read','confirmed'),[])
    await run('uncertainty dismiss',{id:read.id,rationale})
    assert.deepEqual((await scan({[file]:'\n'+code})).stale,[])
    const changed = await scan({[external]:'from grid import update\ngreen=[[2]]\ndef third(): update(green)'})
    for(const u of pair) assert(changed.stale.includes(u.id))
    assert.deepEqual(await effects(external+'#third'),[external+'#green'])
    assert.deepEqual(await effects(id('left'),'write','confirmed'),[])
    assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
  }))

test('Python deeper element updates stay open and a replacement, slice or method result cannot borrow the receiver',
  check(`rows=[[[0]]]
def deep(): rows[0][0][0]+=1
def store(x):
    x[0][0]=1
    del x[0][0]
def reset(x):
    x=[[0]]
    x[0][0]+=1
def copy(x):
    x[:][0]+=1
    rows[:][0]=[]
def other(x):
    x()[0][0]+=1
    x.field[0][0]+=1
class Holder:
    def __getitem__(self,index): return [1]
    def bump(self): self[0][0]+=1
def run():
    store(rows)
    reset(rows)
    copy(rows)
`,async({facts:f,effects})=>{
    assert.deepEqual(open(f,'deep').map(u=>u.reason.code).sort(),['UPDATE_INPUT','VALUE_WRITE'])
    assert.deepEqual(await effects(id('deep')),[id('rows')])
    assert.deepEqual(await effects(id('deep'),'write','confirmed'),[])
    assert.deepEqual(open(f,'store').map(u=>u.reason.code),['VALUE_WRITE','VALUE_WRITE'])
    for(const name of ['reset','copy','other','Holder.bump'])assert.deepEqual(open(f,name),[],name)
  }))
