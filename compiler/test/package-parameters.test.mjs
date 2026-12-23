import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const go = body=>`package example
var red = map[int]int{}
var blue = map[int]int{}
func fill(){ red[1]=1 }
func drop(){ blue[2]=2 }
func invoke(f func()){ f() }
func relay(f func(), flag bool){ ${body} }
func left(){ relay(fill,true) }
func right(){ relay(drop,false) }`

const java = body=>`package example;
import java.util.HashMap;
class Store {
    static final HashMap<Integer,Integer> red = new HashMap<>();
    static final HashMap<Integer,Integer> blue = new HashMap<>();
    static void fill(){ red.clear(); }
    static void drop(){ blue.clear(); }
    static void invoke(Runnable f){ f.run(); }
    static void relay(Runnable f, boolean flag){ ${body} }
    static void left(){ relay(Store::fill,true); }
    static void right(){ relay(Store::drop,false); }
}`

const file = ext=>'src/Store.'+ext
const sample = (ext,source,check)=>fixture({[file(ext)]:source},async(root,put)=>{
  const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  const projection = async()=>(await run('projection')).projection
  const dispatch = async()=>(await projection()).uncertainties.find(u=>u.enclosing.endsWith('#invoke') &&
    u.evidence.flow?.role==='invoke').evidence.flow
  async function writes(start) {
    const result = await run('effects',{start,kind:'write',view:'possible'})
    assert.equal(result.complete,false)
    assert.equal(result.possibleTruncated,false)
    assert.equal((await run('effects',{start,kind:'write'})).total,0)
    return result.items.map(i=>i.binding.split('#')[1]).sort()
  }
  await run('sync')
  return check({run,projection,dispatch,writes,put})
})

for (const [ext,source] of [['go',go('alias:=f; invoke(alias)')],['java',java('Runnable alias=f; invoke(alias);')]]) {
  test(ext+': an unchanged callback can be forwarded through a local alias',()=>
    sample(ext,source,async({dispatch,writes})=>{
      assert.deepEqual((await dispatch()).parameter,{owner:file(ext)+'#invoke',index:0})
      assert.deepEqual(await writes('left'),['red'])
      assert.deepEqual(await writes('right'),['blue'])
    }))
}

const union = ['blue','red']
test('Go retains open callback candidates after possible reassignment, address taking and capture',()=>
  sample('go',go('invoke(f)'),async({run,projection,dispatch,writes,put})=>{
    assert.deepEqual(await writes('left'),['red'])
    for (const body of [
      'if flag { f=drop }; invoke(f)',
      'g:=f; if flag { g=drop }; invoke(g)',
      'g:=f; if flag { p:=& /* address */ (g); *p=drop }; invoke(g)',
      'if flag { p:=&f; *p=drop }; invoke(f)',
      'if flag { func(){ f=drop }() }; invoke(f)',
      'if flag { (f)=drop }; invoke(f)',
      'for flag { f=drop; break }; invoke(f)',
      'for _,f=range []func(){drop}{}; invoke(f)',
      'ch:=make(chan func(),1); ch<-drop; select {case f=<-ch: default:}; invoke(f)'
    ]) {
      put({[file('go')]:go(body)})
      await run('sync')
      assert.equal((await dispatch()).parameter,undefined,body)
      assert.deepEqual(await writes('left'),union,body)
    }
    const incremental = await projection()
    await run('sync',{full:true})
    assert.deepEqual(await projection(),incremental)
    put({[file('go')]:go('invoke(f)')})
    await run('sync')
    assert.deepEqual(await writes('left'),['red'])
  }))

for (const [ext,program,body,alias,sibling] of [
  ['go',go,'if flag { f=drop }; f()','g:=f; if flag { g=drop }; invoke(g)','if flag { f=drop } else { f() }'],
  ['java',java,'if(flag) f=Store::drop; f.run();','Runnable g=f; if(flag) g=Store::drop; invoke(g);',
    'if(flag) f=Store::drop; else f.run();']
]) {
  // Nobody supplies drop as a formal argument. Only the assignment in
  // relay can account for that candidate, and only after the branch joins.
  const source = code=>program(code).replace(/(?:Store::)?drop,false/,ext==='go'?'fill,false':'Store::fill,false')
  test(ext+': reassignment supplies an additional callback only where the assignment can reach',()=>
    sample(ext,source(body),async({run,projection,writes,put,dispatch})=>{
      assert.deepEqual(await writes('left'),union)
      const issue = (await projection()).uncertainties.find(u=>u.enclosing.endsWith('#relay') && u.evidence.flow)
      assert.equal(issue.evidence.flow.parameter,undefined)
      assert.deepEqual(issue.evidence.flow.targets,[file(ext)+'#drop',file(ext)+'#fill'])
      // The reassignment destroys the proof needed to specialize a
      // complete decision. Retain the partial review and its expiry test.
      assert.equal(issue.evidence.flow.unboundInputs,true)
      const target = file(ext)+'#fill', rationale = 'Test approval expiry'
      await assert.rejects(run('uncertainty resolve',{id:issue.id,to:target,rationale}),{code:'INVALID_RESOLUTION'})
      put({'invaria.bindings.json':{version:1,bindings:[{id:'known-fill',from:issue.enclosing,
        uncertaintyId:issue.id,target,kind:'call',complete:false,evidence:[target],rationale}]}})
      const {reviewDigest,generationId} = await run('bindings preview')
      await run('bindings import',{reviewDigest,generationId})
      assert.equal((await projection()).uncertainties.find(u=>u.id===issue.id).status,'partial')
      assert.deepEqual(await writes('left'),union)
      put({[file(ext)]:source(body.replace(ext==='go'?'f()':'f.run()',ext==='go'?'f( /* trivia */ )':'f.run( /* trivia */ )'))})
      assert.deepEqual((await run('sync')).stale,[])
      put({[file(ext)]:source(sibling)})
      assert((await run('sync')).stale.includes(issue.id))
      // Both callers supply fill. Go can exclude the else call for the
      // true argument, while Java keeps both invocations conservative.
      assert.deepEqual(await writes('left'),ext==='go' ? [] : ['red'])
      assert.deepEqual(await writes('right'),['red'])
      put({[file(ext)]:source(alias)})
      await run('sync')
      assert.deepEqual(await writes('left'),union)
      assert.equal((await dispatch()).parameter,undefined)
      const incremental = await projection()
      await run('sync',{full:true})
      assert.deepEqual(await projection(),incremental)
    }))
}

test('Java assignments inside an arm do not change the file receiver in the other arm',()=>
  sample('java',`package example;
import java.io.File;
class Store {
    File first,second;
    void inside(boolean flag){ File a=first; if(flag){ a=second; a.delete(); } }
    void sibling(boolean flag){ File a=first; if(flag) a=second; else a.delete(); }
    void after(boolean flag){ File a=first; if(flag) a=second; a.delete(); }
}`,async({writes})=>{
    const first='Store.first::file',second='Store.second::file'
    assert.deepEqual(await writes('inside'),[second])
    assert.deepEqual(await writes('sibling'),[first])
    assert.deepEqual(await writes('after'),[first,second])
  }))

const nested = {
  go:go('if flag {f=drop}; f()()').replace('func fill()','func done(){}\nfunc fill() func()')
    .replace('func drop()','func drop() func()').replace('1]=1','1]=1; return done').replace('2]=2','2]=2; return done')
    .replace('relay(f func()','relay(f func()func()'),
  java:java('if(flag) f=Store::drop; f.get().run();').replace('import java.util.HashMap;',
    'import java.util.HashMap; import java.util.function.Supplier;').replace('relay(Runnable f','relay(Supplier<Runnable> f')
    .replace('void fill','Runnable fill').replace('void drop','Runnable drop').replaceAll('.clear();','.clear(); return ()->{};')
}
for (const [ext,source] of Object.entries(nested))
  test(ext+': nested calls at the same source point cannot borrow the inner callback candidates',()=>
    sample(ext,source,async({projection})=>{
      const uses = (await projection()).uncertainties.filter(u=>u.enclosing.endsWith('#relay'))
      assert.equal(uses.length,2)
      assert.deepEqual(uses[0].site,uses[1].site)
      const [inner] = uses.filter(u=>u.evidence.flow)
      assert.equal(uses.filter(u=>u.evidence.flow).length,1)
      assert.match(inner.reason.expressionHash,/^[a-f0-9]{64}$/)
      assert.deepEqual(inner.evidence.flow.targets,[file(ext)+'#drop',file(ext)+'#fill'])
    }))

test('Go ignores shadowed assignments and never publishes a prefix of an oversized dispatch',()=>
  sample('go',go('if flag { f:=drop; f=drop; _=f }; f()').replace('relay(drop,false)','relay(fill,false)'),
    async({writes,put,projection,run})=>{
      assert.deepEqual(await writes('left'),['red'])
      for (const n of [16,17]) {
        const ids = Array.from({length:n-1},(_,i)=>'candidate'+i)
        put({[file('go')]:go(ids.map(id=>'if flag { f='+id+' }; ').join('')+'f()')
          .replace('relay(drop,false)','relay(fill,false)')+'\n'+ids.map(id=>'func '+id+'(){}').join('\n')})
        await run('sync')
        const issue = (await projection()).uncertainties.find(u=>u.enclosing.endsWith('#relay'))
        assert.equal(issue.evidence.candidateSetClosed,false)
        assert.equal(issue.evidence.flow?.targets.length,n===16 ? n : undefined)
        assert.equal((await run('effects',{start:'left',view:'possible'})).complete,false)
      }
    }))

const cases = {
  go:[
    ['switch {case flag:f=drop; default:f()}', ['red']],
    ['ch:=make(chan int); select {case <-ch:f=drop; default:f()}', ['red']],
    ['switch {case flag:f=drop; fallthrough; default:f()}',union],
    ['switch {case flag:f=drop; default:}; f()',union]
  ],
  java:[
    ['switch(flag?1:0){case 1: f=Store::drop; break; default:f.run();}', ['red']],
    ['switch(flag?1:0){case 1 -> f=Store::drop; default -> f.run();}', ['red']],
    ['switch(flag?1:0){case 1: f=Store::drop; default:f.run();}',union],
    ['switch(flag?1:0){case 1 -> f=Store::drop; default -> {}} f.run();',union]
  ]
}
for (const [ext,program] of Object.entries({go,java}))
  test(ext+': a switch arm reaches later arms only through permitted fallthrough',()=>
    sample(ext,program(''),async({run,writes,put})=>{
      for (const [body,expected] of cases[ext]) {
        put({[file(ext)]:program(body).replace('drop,false','fill,false')})
        await run('sync')
        assert.deepEqual(await writes('left'),expected,body)
      }
    }))
