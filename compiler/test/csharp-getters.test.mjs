import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/Book.cs', partial = 'src/Limit.cs'
const id = name=>file+'#'+name
const inspect = (files,verify)=>()=>fixture(files,async(root,put)=>{
  const run = (op,args={})=>bus.dispatch(op,args,{root})
  const scan = async(changes={})=>{
    put(changes)
    const sync = await run('sync')
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,sync}
  }
  const effects = async(name,kind='read',view='possible')=>
    (await run('effects',{start:id(name),kind,view})).items
  return verify({...await scan(),run,scan,effects})
})
const edges = (f,name)=>f.uncertainties.filter(u=>u.enclosing===id(name) && u.evidence.flow?.role==='invoke')
const source = `using System.Collections.Generic;
partial class Book {
  readonly List<Entry> values = new(), replacement = new();
  public int Size {get{return Count;}}
  public int Read(Book other)=>other.Size;
  public void Add(int i,Entry item){
    /* 📚 */ if(i<0 || i>Size) return;
    values.Insert(i,item);
  }
}`
const impl = 'partial class Book { int Count => values.Count; }'

test('C# an indirect property read follows each actual getter and invalidates a changed implementation',
  inspect({[file]:source,[partial]:impl},async({facts:f,run,scan,effects})=>{
    const [outer] = edges(f,'Add'), [inner] = edges(f,'Book.get_Size')
    const store = id('Book.values'), size = id('Book.get_Size'), count = partial+'#Book.get_Count'
    assert.deepEqual(outer.evidence.flow.targets,[size])
    assert.equal(outer.site.column,source.split('\n')[6].indexOf('Size')+1)
    assert.deepEqual(inner.evidence.flow.targets,[count])
    assert.deepEqual(edges(f,'Read')[0].evidence.flow.targets,[size])
    for (const name of ['Add','Read']) {
      assert.deepEqual((await effects(name)).map(r=>[r.binding,r.hypotheses.length]),[[store,3]])
      assert.deepEqual(await effects(name,'read','confirmed'),[])
    }
    assert.deepEqual((await effects('Add','write')).map(r=>[r.binding,r.hypotheses.length]),[[store,1]])
    assert.deepEqual(f.calls,[])
    assert.deepEqual(f.accesses,[])
    await run('uncertainty resolve',{id:inner.id,to:count,rationale:'Review the current implementation.'})
    assert.deepEqual((await effects('Add')).map(r=>r.hypotheses.length),[2])
    const moved = await scan({[partial]:'\n'+impl})
    assert.deepEqual(moved.sync.stale,[])
    const changed = await scan({[partial]:impl.replace('values.Count','replacement.Count')})
    assert(changed.sync.stale.includes(inner.id))
    assert.deepEqual((await effects('Add')).map(r=>r.binding),[id('Book.replacement')])
    assert.equal(changed.sync.factsSha,(await run('sync',{full:true})).factsSha)
    const dropped = await scan({[partial]:null})
    assert.deepEqual(await effects('Add'),[])
    assert.deepEqual((await effects('Add','write')).map(r=>r.binding),[store])
    assert.equal(dropped.sync.factsSha,(await run('sync',{full:true})).factsSha)
  }))

test('C# a spelling alone, lexical shadow, hidden getter, explicit implementation or assignment supplies no read',
  inspect({[file]:`using System.Collections.Generic;
    interface ISize {int Size {get;}}
    class Book : ISize {
      readonly List<int> records = new();
      int ISize.Size => records.Count;
      public int Count {private get{return records.Count;} set{}}
      int Cap => records.Count;
#if OTHER
      int Cap => 42;
#endif
      int Mask(int Count)=>Count;
      int Explicit(int Count)=>this.Count;
      int Assign(){Count=42; return 0;}
      int Late(dynamic x)=>x.Count;
      string Skip()=>nameof(Count);
      int Hidden()=>this.Size;
      int Conditional()=>Cap;
      int Generated()=>get_Count();
    }
    class Other {
      static int n;
      int get_Limit()=>n;
      int Fake()=>Limit;
      int Private(Book b)=>b.Count;
    }`},async({facts:f,effects})=>{
      for (const name of ['Mask','Assign','Late','Skip','Hidden','Conditional','Generated','Fake','Private']) {
        assert.deepEqual(edges(f,name),[],name)
        assert.deepEqual(await effects(name),[],name)
      }
      assert.deepEqual(edges(f,'Explicit')[0].evidence.flow.targets,[id('Book.get_Count')])
      assert.deepEqual((await effects('Explicit')).map(r=>r.binding),[id('Book.records')])
    }))

test('C# a static property with an executable getter remains a call, including across a Boolean guard',
  inspect({[file]:`using System.Collections.Generic;
    class Store {
      static readonly List<int> rows = new();
      public static int Limit => rows.Count;
    }
    class Book {
      static int Check(bool use) => use ? Store.Limit : 0;
      static int On()=>Check(true);
      static int Off()=>Check(false);
    }`},async({facts:f,effects})=>{
      assert.deepEqual(f.calls.filter(c=>c.from===id('Check')).map(c=>c.to),[id('Store.get_Limit')])
      assert.deepEqual((await effects('On','read','confirmed')).map(r=>r.binding),[id('rows')])
      assert.deepEqual(await effects('Off','read','confirmed'),[])
      assert.deepEqual(await effects('On'),[])
    }))
