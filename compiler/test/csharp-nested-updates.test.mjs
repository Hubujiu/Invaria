import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

test('C# selecting a row observes the outer array without confirming ownership of the inner update',()=>{
  const file='src/Cells.cs',id=name=>file+'#'+name
  const code=`class Cells {
    static int[][] rows;
    static int[,] plane;
    static int index;
    static void Nested(){ /* 🪁 */ ++rows[index++][1]; }
    static void Set(){rows[0][1]=2;}
    static void Rectangular(){plane[0,1]+=2;}
    static void Shadow(){int[][] rows=new int[1][];rows[0][1]++;}
  }`
  return fixture({[file]:code},async root=>{
    const run=(op,args={})=>bus.dispatch(op,args,{root})
    await run('sync')
    const {facts:f}=await run('facts')
    assert.deepEqual(f.parseErrors,[])
    const query=async(name,kind,view)=>(await run('effects',{start:id(name),kind,view})).items.map(r=>r.binding).sort()
    const pair=f.uncertainties.filter(u=>u.enclosing===id('Nested') && u.evidence.flow?.role==='receiver')
    const prev=pair.find(u=>u.reason.code==='UPDATE_INPUT')
    assert.equal(pair.length,2)
    assert.equal(prev.reason.expression,'rows[index++][1]')
    assert.equal(prev.site.line,5)
    assert.equal(prev.site.column,code.split('\n')[prev.site.line-1].indexOf('rows[')+1)
    assert.deepEqual(await query('Nested','read','confirmed'),[id('index'),id('rows')])
    assert.deepEqual(await query('Nested','write','confirmed'),[id('index')])
    for(const kind of ['read','write']) {
      assert.deepEqual(await query('Nested',kind,'possible'),[id('rows')])
      assert.deepEqual(await query('Rectangular',kind,'confirmed'),[id('plane')])
      assert.deepEqual(await query('Shadow',kind,'confirmed'),[])
      assert.deepEqual(await query('Shadow',kind,'possible'),[])
    }
    assert.deepEqual(await query('Set','read','confirmed'),[id('rows')])
    assert.deepEqual(await query('Set','write','possible'),[id('rows')])
    assert.deepEqual(await query('Set','read','possible'),[])
    assert.deepEqual(await query('Set','write','confirmed'),[])
  })
})
