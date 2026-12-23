import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const app='src/Use.cs',lib='src/Paths.cs'
const provider=`using System.IO;
partial class Archive {
 static string Pair(string root)=>Path.Combine(root,"nested");
}`
const client=`using System.IO;
partial class Archive {
 static string left="left", right="right", unused="unused";
 static void Save(string path){File.WriteAllText(path,"text");}
 static void Forward(string input){Save(Path.Combine(Pair(input),"part"));}
 public static void One(){Forward(left);}
 public static void Two(){Forward(right);}
 public static void Decoy(){File.ReadAllText(Pair(unused));}
 public static void Handle(){var f=File.Create(Path.Combine(Pair(left),"child"));f.WriteByte(1);}
 public static void Alias(){var path=Pair(left);var nested=Path.Combine(path,"item");File.WriteAllText(nested,"x");}
 public static void Move(){File.Move(Path.Combine(Pair(left),"a"),Path.Combine(Pair(right),"b"));}
 public static void Branch(bool flag){var p=Pair(left);if(flag)p=Pair(right);File.WriteAllText(Path.Combine(p,"x"),"x");}
 public static void Reset(){File.WriteAllText(Path.Combine(Pair(left),"/reset"),"x");}
}`
const left=app+'#left::directory',right=app+'#right::directory'
const invalid={code:'INVALID_RESOLUTION'}

test('C# retains the actual producer of a derived path through helpers, nested aliases and a stream',
  ()=>fixture({[app]:client,[lib]:provider},async(root,put)=>{
    const run=(op,args={})=>bus.dispatch(op,args,{root})
    const scan=async code=>{put({[lib]:code});return run('sync')}
    await scan(provider)
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    const rows=name=>facts.uncertainties.filter(u=>u.enclosing===app+'#'+name && u.reason.code==='VALUE_WRITE')
    const decide=(u,...bindings)=>run('uncertainty resolve',{id:u.id,rationale:'Reviewed the supplied directories.',
      supplementalFacts:{accesses:bindings.map(binding=>({from:u.enclosing,kind:'write',binding}))}})
    const writes=async(name,view='possible')=>(await run('effects',{start:app+'#'+name,kind:'write',view}))
      .items.map(i=>i.binding).sort()
    const [save]=rows('Save'),handles=rows('Handle')
    assert.deepEqual(save.evidence.flow.targets,[left,right])
    assert.equal(handles.length,2)
    for (const u of [save,...handles,...rows('Alias'),...rows('Move')]) {
      assert(u.evidence.flow.steps.some(step=>step.viaResult))
      assert(!u.evidence.flow.steps.some(step=>step.from===app+'#Decoy'))
    }
    assert.deepEqual(rows('Move').map(u=>[u.evidence.flow.operand.role,u.evidence.flow.targets]),
      [['source',[left]],['destination',[right]]])
    for (const [entry,binding] of [['One',left],['Two',right],['Alias',left],['Handle',left]]) {
      assert.deepEqual(await writes(entry),[binding])
      assert.deepEqual(await writes(entry,'confirmed'),[])
    }
    for (const u of [...rows('Branch'),...rows('Reset')]) {
      assert.equal(u.evidence.flow.unboundInputs,true)
      await assert.rejects(decide(u,left),invalid)
    }
    assert.equal(rows('Branch')[0].evidence.flow.steps.some(step=>step.viaResult),false)
    assert.deepEqual(await writes('Reset'),[])
    await assert.rejects(decide(save,left),invalid)
    await decide(save,left,right)
    for (const u of handles) await decide(u,left)
    assert.deepEqual(await writes('One','confirmed'),[left])
    assert.deepEqual(await writes('Two','confirmed'),[right])
    assert.deepEqual(await writes('Handle','confirmed'),[left])
    assert.deepEqual((await scan('\n'+provider)).stale,[])
    const change=await scan(provider.replace('"nested"','"moved"'))
    assert.deepEqual(change.stale.sort(),[save,...handles].map(u=>u.id).sort())
    await scan(provider)
    assert.deepEqual(await writes('One','confirmed'),[])
    assert.deepEqual(await writes('Handle','confirmed'),[])
  }))
