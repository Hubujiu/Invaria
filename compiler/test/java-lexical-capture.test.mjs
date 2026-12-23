import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const file='src/Outer.java', id=name=>file+'#'+name
const field=name=>id('Outer.'+name)
const run=(source,check,more={})=>fixture({[file]:source,...more},async(root,put)=>{
  const ask=(operation,args={})=>pool.run(()=>bus.dispatch(operation,args,{root}))
  const sync=async(changes={},full=false)=>{
    put(changes)
    const {stale,archived,factsSha}=await ask('sync',{full})
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,model:(await ask('model')).model,stale,archived,factsSha}
  }
  const initial=await sync()
  const {facts}=initial
  const issues=name=>facts.uncertainties.filter(u=>u.enclosing===id(name))
  const targets=(name,role)=>issues(name).flatMap(u=>!role||u.evidence.flow?.role===role?u.evidence.flow?.targets??[]:[])
  const effects=(name,kind,view='possible')=>ask('effects',{start:id(name),kind,view})
  await check({ask,sync,initial,facts,issues,targets,effects})
})

test('Inner method captures remain open, including compound updates and constructor writes',()=>run(`
package app;
class Outer {
  boolean active;
  int count;
  int[] data;
  java.util.Map<String,Integer> entries;
  void set(){active=true;}
  final class Worker {
    Worker(){active=true;}
    void apply(){if(active)set();}
    void explicit(){if(Outer.this.active)Outer.this.set();}
    void update(){count++;}
    void indexed(){Outer.this.data[0]+=1;}
    void erase(){entries.clear();}
    Runnable later(){return ()->{count++;};}
  }
}`,async({facts,issues,targets,effects})=>{
  const active=field('active')
  for(const name of ['apply','explicit']){
    assert.deepEqual(targets(name,'receiver'),[active])
    assert.deepEqual(targets(name,'invoke'),[id('set')])
    for(const kind of ['read','write']){
      const result=await effects(name,kind)
      assert.deepEqual(result.items.map(i=>i.binding),[active])
      assert.equal(result.staticTruth,'unknown')
      assert.deepEqual((await effects(name,kind,'confirmed')).items,[])
    }
  }
  for(const [name,slot] of [['update','count'],['indexed','data'],['later.<lambda>@1','count']]){
    assert.deepEqual(targets(name),[field(slot),field(slot)])
    assert.deepEqual(issues(name).map(u=>u.subject.effectBound).sort(),['may-read','may-write'])
    assert(issues(name).some(u=>u.evidence.implicit==='previous-value'))
    assert(issues(name).every(u=>u.evidence.flow.declared&&u.evidence.flow.open))
  }
  assert.deepEqual(targets('Outer.Worker.<init>'),[active])
  assert.deepEqual(targets('erase'),[field('entries')])
  assert.deepEqual((await effects('later','write')).items,[])
  assert(!facts.accesses.some(a=>a.from!==id('set')))
  assert.deepEqual(facts.calls,[])
}))

test('Implicit captures respect shadowing, inheritance and static boundaries at every level',()=>run(`
package app;
class Base { boolean active; void set(){} }
class Outer {
  boolean active;
  void set(){}
  class Child {
    boolean active;
    void set(){}
    void shadow(){if(active)set();}
    void explicit(boolean active){if(Outer.this.active)Outer.this.set();}
    class Leaf { void nearest(){if(active)set();} }
  }
  class Hidden extends Base {
    void inherited(){if(active)set();}
    void qualified(){if(Outer.this.active)Outer.this.set();}
  }
  class Worker {
    void local(){boolean active=true;if(active)active=false;}
    void argument(boolean active){if(active)active=false;}
    void scope(){ {boolean active=false;active=true;} if(active)set();}
    Runnable capture(boolean active){return ()->{if(active)set();};}
    Runnable anonymous(boolean active){return new Runnable(){public void run(){if(active)set();}};}
  }
  static class Bridge {
    boolean enabled;
    class Leaf {
      void inside(){enabled=true;}
      void outside(){Outer.this.active=true;Outer.this.set();}
    }
  }
}`,async({facts,targets})=>{
  for(const name of ['local','argument','capture.<lambda>@1','run','inherited','outside'])
    assert.deepEqual(targets(name,'receiver'),[],name)
  for(const name of ['inherited','outside'])assert.deepEqual(targets(name,'invoke'),[],name)
  for(const name of ['qualified','explicit','scope']){
    assert.deepEqual(targets(name,'receiver'),[field('active')])
    assert.deepEqual(targets(name,'invoke'),[id('set@2')])
  }
  assert.deepEqual(targets('nearest','receiver'),[field('Child.active')])
  assert.deepEqual(targets('nearest','invoke'),[id('set@3')])
  assert.deepEqual(targets('inside'),[field('Bridge.enabled')])
  assert.deepEqual(facts.accesses.map(a=>[a.from,a.binding]),[[id('shadow'),field('Child.active')]])
}))

test('A lexical declaration outranks a static import and keeps overloaded or virtual dispatch open',()=>run(`
package app;
import static foreign.Holder.set;
import static foreign.Holder.touch;
import static foreign.Holder.records;
class Outer {
  void records(){}
  void set(){}
  void clear(){}
  void invoke(){}
  void choose(String input){}
  void choose(int input){}
  public String toString(){return "";}
  final class Worker {
    void local(){set();clear();invoke();}
    void external(){touch();records.clear();}
    void namesake(){records();}
    void ambiguous(){choose(1);}
    String inherited(){return toString();}
    String explicit(){return Outer.this.toString();}
  }
}`,async({facts,issues,targets})=>{
  assert.deepEqual(targets('local'),['set','clear','invoke'].map(id))
  assert.deepEqual(targets('namesake'),[id('records')])
  assert.deepEqual(facts.accesses.map(a=>[a.from,a.kind,a.binding]),[[id('external'),'write','src/Holder.java#records']])
  assert(issues('local').every(u=>u.kind==='dynamic-dispatch'&&!u.evidence.candidateSetClosed))
  for(const name of ['ambiguous','inherited']){
    assert.deepEqual(targets(name),[])
    assert.equal(issues(name).length,1)
  }
  assert.deepEqual(targets('explicit'),[id('toString')])
  assert.deepEqual(facts.calls.map(c=>[c.from,c.to]),[[id('external'),'src/Holder.java#touch']])
},{'src/Holder.java':`package foreign; public class Holder {
  public static void set(){}
  public static void touch(){}
  public static java.util.Map<String,Integer> records;
}`}))

test('A qualified this requires a visible unique lexical owner in incomplete source',()=>run(`
package team.app;
class Outer {
  boolean active;
  void set(){}
  class Worker {
    void apply(){if(team.app.Outer.this.active)Outer.this.set();}
    <Outer> void masked(){if(Outer.this.active)Outer.this.set();}
    void foreign(){if(other.Outer.this.active)other.Outer.this.set();}
    void suffix(){if(app.Outer.this.active)app.Outer.this.set();}
  }
}`,async({initial,targets,issues,sync,ask,effects})=>{
  assert.deepEqual(targets('apply'),[field('active'),id('set')])
  for(const name of ['masked','foreign','suffix'])assert.deepEqual(targets(name),[],name)
  const [call]=issues('apply').filter(u=>u.subject.kind==='call')
  await ask('uncertainty resolve',{id:call.id,to:id('set'),rationale:'Reviewed this lexical method.'})
  const duplicate='src/Other.java'
  const changed=await sync({[duplicate]:'package team.app; class Outer {boolean active; void set(){}}'})
  assert.deepEqual(changed.stale,[call.id])
  assert(!changed.facts.uncertainties.some(u=>u.enclosing===id('apply')&&u.evidence.flow?.targets.length))
  assert.deepEqual((await sync({},true)).model,changed.model)
  const back=await sync({[duplicate]:null})
  assert.equal(back.factsSha,initial.factsSha)
  assert.equal(back.model.uncertainties.find(u=>u.id===call.id).status,'stale')
  assert.deepEqual((await effects('apply','write','confirmed')).items,[])
},{'src/foreign/Outer.java':'package other; class Outer {boolean active; void set(){} }'}))

const original=`package app;
class Outer {
  boolean active;
  Service service;
  class Worker {
    boolean read(){return active;}
    void apply(){service.change();}
  }
}`
const remote='src/Service.java', service='package app; class Service {void change(){}}'
for(const [reason,changes,affected] of [
  ['outer field',{[file]:original.replace('boolean active;','boolean active=true;')},'read'],
  ['receiver binding',{[file]:original.replace('Service service;','Service service=null;')},'apply'],
  ['external method',{[remote]:service.replace('change(){}','change(){int n=1;}')},'apply']
]){
  test('A changed '+reason+' withdraws only the affected capture review and restoration keeps it stale',()=>
    run(original,async({initial,ask,sync,issues,targets})=>{
      assert.deepEqual(targets('read'),[field('active')])
      assert.deepEqual(targets('apply'),[remote+'#change'])
      const rationale='Checked the enclosing field and the referenced declaration.'
      const read=issues('read')[0],call=issues('apply')[0]
      await ask('uncertainty resolve',{id:read.id,rationale,binding:field('active'),kind:'read'})
      await ask('uncertainty resolve',{id:call.id,rationale,to:remote+'#change'})
      const other='src/Foreign.java'
      assert.deepEqual((await sync({[other]:'package other; class Outer {boolean active; void change(){}}'})).stale,[])
      const changed=await sync(changes)
      assert.deepEqual(changed.stale,[issues(affected)[0].id])
      assert.deepEqual((await sync({},true)).model,changed.model)
      const back=await sync({[file]:original,[remote]:service,[other]:null})
      assert.equal(back.factsSha,initial.factsSha)
      for(const name of ['read','apply']){
        const site=back.model.uncertainties.find(u=>u.id===issues(name)[0].id)
        assert.equal(site.status,name===affected?'stale':'resolved')
      }
    },{[remote]:service}))
}

test('An inherited member type masks the short qualifier without hiding its fully qualified owner',()=>{
  const base='src/Base.java',plain='package app; class Base {}'
  return run(`package app;
class Outer {
  int state;
  void set(){}
  class Worker extends Base {
    void shortName(){Outer.this.state++;Outer.this.set();}
    void qualified(){app.Outer.this.state++;app.Outer.this.set();}
  }
}`,async({ask,initial,sync,targets,issues})=>{
    const names=['shortName','qualified']
    const calls=names.map(name=>issues(name).find(u=>u.subject.kind==='call'))
    for(const name of names)assert.deepEqual(targets(name,'receiver'),[field('state'),field('state')])
    for(const u of calls)await ask('uncertainty resolve',{id:u.id,to:id('set'),rationale:'Checked the enclosing type.'})
    const hidden=await sync({[base]:'package app; class Base { static class Outer {} }'})
    assert.deepEqual(hidden.stale,[calls[0].id])
    const selected=name=>hidden.facts.uncertainties.filter(u=>u.enclosing===id(name))
      .flatMap(u=>u.evidence.flow?.targets??[])
    assert.deepEqual(selected('shortName'),[])
    assert.deepEqual(selected('qualified'),[field('state'),field('state'),id('set')])
    assert.deepEqual((await sync({},true)).model,hidden.model)
    const back=await sync({[base]:plain})
    assert.equal(back.factsSha,initial.factsSha)
    assert.deepEqual(calls.map(c=>back.model.uncertainties.find(u=>u.id===c.id).status),['stale','resolved'])
  },{[base]:plain})
})
