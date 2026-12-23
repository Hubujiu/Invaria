import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {effects} from '../model/navigation.mjs'
import {fixture} from './helpers.mjs'

const check = (files,verify)=>()=>fixture(files,async(root,put)=>{
  const ask = (op,args={})=>bus.dispatch(op,args,{root,actor:'human'})
  const scan = async(changes={})=>{
    put(changes)
    const sync = await ask('sync')
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {...sync,facts}
  }
  const query = async(start,kind,view)=>{
    const args={start,kind,view}
    const {variant,generationId,...report}=await ask('effects',args)
    const {projection}=await ask('projection')
    assert.deepEqual(effects(projection,args),report)
    return report.items.map(row=>row.binding).sort()
  }
  return verify({...await scan(),ask,scan,query})
})
const operations = (f,from)=>f.uncertainties.filter(u=>u.enclosing===from && u.evidence.flow?.role==='receiver')
const direct = (f,from)=>f.accesses.filter(a=>a.from===from)
const rationale='Review only this declared nested update.'

for (const [ext,source] of [
  ['go',`package cells
var grid = [][]int{{1}}
var positions = []int{0}
var primary = []int{1}
func Update(){ /* 🧭 */ grid[positions[0]][0]++ }
func Plain(){(grid[0])[0]=0}
func Simple(){primary[0]+=2}
func Copy(){matrix:=grid; matrix[0][0]++}
func Shadow(){grid:=[][]int{{0}}; grid[0][0]++}`],
  ['java',`class Cells {
  static int[] grid[]={{1}}, positions={0}, primary={1};
  static void Update(){ /* 🧭 */ ++grid[positions[0]][0]; }
  static void Plain(){(grid[0])[0]=0;}
  static void Simple(){primary[0]+=2;}
  static void Copy(){int[][] matrix=grid; matrix[0][0]++;}
  static void Shadow(){int[][] grid={{0}}; grid[0][0]++;}
}`]
]) {
  const file='src/Cells.'+ext, id=name=>file+'#'+name
  test(ext+' a nested package update keeps the outer read separate from a possible child update',
    check({[file]:source},async({facts:f,ask,query})=>{
      const start=id('Update'), grid=id('grid')
      const pair=operations(f,start)
      const read=pair.find(u=>u.reason.code==='UPDATE_INPUT'), write=pair.find(u=>u.reason.code==='VALUE_WRITE')
      assert.equal(pair.length,2)
      assert.equal(read.reason.expression,'grid[positions[0]][0]')
      assert.equal(read.site.column,source.split('\n')[read.site.line-1].indexOf('grid[')+1)
      assert.equal(read.site.column-write.site.column,ext==='java'?2:0)
      for(const u of pair) {
        assert.deepEqual(u.evidence.flow.targets,[grid])
        assert(!u.evidence.candidateSetClosed)
      }
      assert.deepEqual(await query(start,'read','confirmed'),[grid,id('positions')])
      assert.deepEqual(await query(start,'read','possible'),[grid])
      assert.deepEqual(await query(start,'write','possible'),[grid])
      assert.deepEqual(await query(start,'write','confirmed'),[])
      assert.deepEqual(operations(f,id('Plain')).map(u=>u.reason.code),['VALUE_WRITE'])
      assert.deepEqual(await query(id('Plain'),'read','possible'),[])
      assert.deepEqual(await query(id('Copy'),'write','confirmed'),[])
      assert.deepEqual(await query(id('Shadow'),'write','confirmed'),[])
      assert.deepEqual(await query(id('Shadow'),'write','possible'),[])
      for(const kind of ['read','write'])assert.deepEqual(await query(id('Simple'),kind,'confirmed'),[id('primary')])
      await ask('uncertainty resolve',{id:write.id,kind:'write',binding:grid,rationale})
      assert.deepEqual(await query(start,'write','confirmed'),[grid])
      assert.deepEqual(await query(start,'read','possible'),[grid])
      await ask('uncertainty reopen',{id:write.id,rationale})
      assert.deepEqual(await query(start,'write','confirmed'),[])
      assert.deepEqual(await query(start,'read','possible'),[grid])
      assert.deepEqual((await ask('facts')).facts,f)
    }))
}

test('Java mutable static scalars and an update in the array index keep independent operand locations',
  check({'src/A.java':`class A {
    static int count, index;
    static int[] data = {0};
    static int[][] matrix = {{0}};
    static int Active(){ ++count; data[index++] += count; return count; }
    static void Qualified(){ A.count--; ++A.matrix[0][0]; }
    static void Replace(){count=0;}
    static void Shadow(int index){index++; int count=0; count++;}
  }`},async({facts:f,query,ask})=>{
    const id=name=>'src/A.java#'+name
    const active=direct(f,id('Active')), count=id('count'), index=id('index'), data=id('data')
    assert.deepEqual(active.filter(a=>a.previous).map(a=>[a.binding,a.previous.column-a.column]),
      [[count,2],[data,0],[index,0]])
    for(const kind of ['read','write'])assert.deepEqual(await query(id('Active'),kind,'confirmed'),[count,data,index])
    const model=(await ask('model')).model
    assert.deepEqual(direct(model,id('Active')).filter(a=>a.implicit).map(a=>a.binding).sort(),[count,data,index])
    assert.deepEqual(await query(id('Qualified'),'write','confirmed'),[count])
    assert.deepEqual(await query(id('Qualified'),'write','possible'),[id('matrix')])
    assert.deepEqual(await query(id('Replace'),'read','confirmed'),[])
    assert.deepEqual(await query(id('Replace'),'write','confirmed'),[count])
    assert.deepEqual(direct(f,id('Shadow')),[])
  }))

for (const [ext,code,declaration] of [
  ['go','package cells\nvar data Matrix\nfunc Run(){data[0][0]++}','package cells\ntype Matrix [][]int'],
  ['java','package cells; class Use { static void Run(){++State.data[0][0];} }',
    'package cells; class State { static int[][] data; }']
]) {
  const file='src/Use.'+ext, decl='src/State.'+ext, from=file+'#Run'
  test(ext+' nesting evidence follows the declared array shape across files and incremental rebuilds',
    check({[file]:code,[decl]:declaration},async({facts:f,scan,ask,query})=>{
      const pair=operations(f,from)
      assert.equal(pair.length,2)
      for(const u of pair) await ask('uncertainty dismiss',{id:u.id,rationale})
      assert.deepEqual(await query(from,'write','possible'),[])
      assert.deepEqual((await scan({[decl]:'\n'+declaration})).stale,[])
      const changed=await scan({[decl]:declaration.replace('int',ext==='go'?'int64':'long')})
      for(const u of pair)assert(changed.stale.includes(u.id))
      assert.equal(changed.factsSha,(await ask('sync',{full:true})).factsSha)
      assert.equal((await query(from,'write','possible')).length,1)
      const lost=await scan({[decl]:declaration.replace('[][]','[]')})
      assert.deepEqual(operations(lost.facts,from),[])
      assert.deepEqual(await query(from,'write','confirmed'),[])
      assert.equal(lost.factsSha,(await ask('sync',{full:true})).factsSha)
    }))
}
