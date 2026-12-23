import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const files={
  'src/Batch.java':`import java.util.*;
    class Batch {
      static List<Integer> src,dst;
      static int[] a,b;
      static void Load(){dst.addAll(0,src); Collections.copy(dst,src); System.arraycopy(a,1,b,0,2);}
      static int Take(){return dst.remove(0);}
      static boolean Erase(){return dst.remove("x");}
      static void Skip(){dst.remove(0);}
      static int Update(List<Integer> p){return p.set(0,1);}
      static void Call(){Update(dst);}
      static void Wrong(Other System){System.arraycopy(a,1,b,0,2); Collections.copy(a,b);
        java.lang.System.arraycopy(a,b,b,0,2); dst.addAll(src,src);}
    }`,
  'src/Batch.cs':`using System;
    using System.Collections.Generic;
    class Batch {
      static List<int> src,dst;
      static int[] a,b;
      static Stack<int> data;
      static void Load(){dst.InsertRange(collection:src,index:0); src.CopyTo(b);
        Array.Copy(length:1, destinationArray:b, sourceArray:a);}
      static int Take()=>data.Pop();
      static bool Erase()=>dst.Remove(1);
      static void Skip()=>data.Pop();
      static int Update(Stack<int> p)=>p.Pop();
      static void Call(){Update(data);}
      static void Wrong(Other data){data.Pop(); dst.InsertRange(index:src,collection:0); Array.Copy(a,b,b);}
    }`
}

function run(check) {
  return fixture(files,async(root,put)=>{
    const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root}))
    await ask('sync')
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    await check(facts,ask,put)
  })
}

test('Java and C# bulk operations keep independent, positioned source and destination operands',()=>run(facts=>{
  for (const [file,code] of Object.entries(files)) {
    const java=file.endsWith('.java')
    const rows=[]
    function add(binding,kind,argumentSite,{basis,role,method,result}) {
      const name=binding.split('#')[1]
      assert.equal(result,undefined)
      const line=code.split('\n')[argumentSite.line-1]
      assert.equal(line.slice(argumentSite.column-1).slice(0,name.length),name)
      rows.push([method,basis,role,kind,name])
    }
    for (const a of facts.accesses.filter(a=>a.from===file+'#Load'))
      add(a.binding,a.kind,a.argumentSite,{...a.contract,method:a.method})
    for (const u of facts.uncertainties.filter(u=>u.enclosing===file+'#Load' && u.evidence.flow?.contract))
      add(u.evidence.flow.targets[0],u.subject.effectBound.slice(4),u.evidence.argumentSite,u.evidence.flow.contract)
    const pair=(method,basis,src,dst)=>[[method,basis,'source','read',src],[method,basis,'destination','write',dst]]
    assert.deepEqual(rows.sort(),[
      ...pair(java?'addAll':'InsertRange','protocol','src','dst'),
      ...pair(java?'java.util.Collections.copy':'CopyTo','protocol','src',java?'dst':'b'),
      ...pair(java?'java.lang.System.arraycopy':'System.Array.Copy','intrinsic','a','b')
    ].sort())
    assert(!facts.accesses.some(a=>a.from===file+'#Wrong' && a.contract))
    assert(!facts.uncertainties.some(u=>u.enclosing===file+'#Wrong' && u.evidence.flow?.contract))
  }
}))

test('only consumed previous values and membership tests supply result inputs on direct and open writes',()=>
  run(async(facts,ask,put)=>{
    for (const file of Object.keys(files)) {
      for (const [name,result] of [['Take','previous'],['Erase','membership'],['Skip',undefined]]) {
        const start=file+'#'+name
        const rows=facts.accesses.filter(a=>a.from===start)
        assert.deepEqual(rows.map(a=>[a.kind,a.contract.result]),[['write',result]])
        const query=await ask('effects',{start,kind:'read',view:'confirmed'})
        assert.deepEqual(query.items.map(i=>i.path.at(-1).implicit),result?['result-value']:[])
      }
      const open=facts.uncertainties.filter(u=>u.enclosing===file+'#Update' && u.evidence.flow?.contract)
      assert.deepEqual(open.map(u=>u.reason.code).sort(),['RESULT_INPUT','VALUE_WRITE'])
      assert(open.every(u=>u.evidence.flow.contract.result==='previous'))
      assert.equal(new Set(open.map(u=>u.id)).size,2)
    }
    put({'src/Batch.cs':files['src/Batch.cs'].replace('int Take()', 'void Take()')})
    const edit=await ask('sync')
    assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
    assert.equal((await ask('effects',{start:'src/Batch.cs#Take',kind:'read',view:'confirmed'})).total,0)
  }))
