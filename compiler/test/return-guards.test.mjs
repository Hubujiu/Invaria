import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const programs = {
  ts:`const eager=new Map(), red=new Map(), blue=new Map()
    function* first(){red.set(1,1);yield 1}
    function* other(){blue.set(2,2);yield 2}
    function create(){eager.set(0,0);return first()}
    function disabled(){if(false as boolean)return first();return null}
    function finished(){return null;return first()}
    function failed(){throw Error();return first()}
    function branches(flag){if(flag)return first();else return other();return create()}
    function fixed(){if(true)return first();else return other()}
    function cancelled(){try{return create()}finally{return null}}
    function overridden(){try{return first()}finally{return other()}}
    function guarded(flag){try{return first()}finally{if(flag)return other()}}
    function handled(){try{return first()}catch{return other()}return create()}
    function loop(xs){for(const x of xs){return first()}return other()}
    function jumps(){while(true){try{return first()}finally{break}}return other()}
    function cycle(){if(false)return first();return repeat()}
    function repeat(){return cycle()}
    function cases(x){switch(x){case 1:case 2:return first();return create()
      default:return other()}return create()}
    function labels(x){out:for(;;){switch(x){case 1:break out;default:continue out}}return first()}
    function once(){do{return first()}while(false);return other()}
    function skipped(){for(;false;){return first()}return other()}
    function* nested(){yield 1;return first()}
    async function wrapped(){return first()}
    const inline=()=>{return first()}`,
  py:`eager, red, blue = {}, {}, {}
def first():
    red[1]=1
    yield 1
def other():
    blue[2]=2
    yield 2
def create():
    eager[0]=0
    return first()
def disabled():
    if False: return first()
    return None
def finished():
    return None
    return first()
def failed():
    raise ValueError()
    return first()
def branches(flag):
    if flag: return first()
    else: return other()
    return create()
def fixed():
    if True: return first()
    else: return other()
def cancelled():
    try: return create()
    finally: return None
def overridden():
    try: return first()
    finally: return other()
def guarded(flag):
    try: return first()
    finally:
        if flag: return other()
def handled():
    try: return first()
    except Exception: return other()
    else: return create()
    return create()
def loop(xs):
    for x in xs: return first()
    return other()
def jumps():
    while True:
        try: return first()
        finally: break
    return other()
def cycle():
    if False: return first()
    return repeat()
def repeat(): return cycle()
def cases(x):
    match x:
        case 0 if False: return create()
        case 1: return first()
        case _: return other()
    return create()
def exhausted(xs):
    for x in xs:
        try: return first()
        finally: continue
    else: return other()
    return create()
def suppressed(cm):
    with cm: raise ValueError()
    return first()
def skipped():
    while False: return first()
    return other()
def nested():
    yield 1
    return first()
inline = lambda: first()`
}

for (const [lang,source] of Object.entries(programs)) {
  const file = 'src/guards.'+lang
  test(lang+' only surviving returns forward deferred bodies while evaluated calls retain eager effects',
    ()=>fixture({[file]:source},async root=>{
      const ask = (op,args={})=>bus.dispatch(op,args,{root})
      const effects = (start,view='deferred')=>ask('effects',{start,view,kind:'write'})
      await ask('sync')
      const {facts} = await ask('facts')
      const forwarded = facts.deferredResults.filter(e=>e.consumption==='forward')
      const targets = name=>{
        const id = file+'#'+name
        assert(facts.symbols.some(s=>s.id===id),id)
        return forwarded.filter(e=>e.from===id).map(e=>e.to.slice(file.length+1))
      }
      for (const name of ['disabled','finished','failed','cancelled','cycle','repeat','nested'])
        assert.deepEqual(targets(name),[],name)
      if (lang==='ts') assert.deepEqual(targets('wrapped'),[])
      for (const name of ['branches','guarded','handled','loop','cases'])
        assert.deepEqual(targets(name),['first','other'],name)
      const firstOnly = lang==='ts' ? ['labels','once','inline'] : ['suppressed','<lambda>@1']
      for (const name of ['fixed',...firstOnly])
        assert.deepEqual(targets(name),['first'],name)
      for (const name of ['overridden','jumps','skipped'])
        assert.deepEqual(targets(name),['other'],name)
      if (lang==='py') assert.deepEqual(targets('exhausted'),['other'])
      assert.equal((await effects('repeat')).total,0)
      assert.equal((await effects('cancelled')).total,0)
      assert.deepEqual((await effects('cancelled','confirmed')).items.map(i=>i.binding),[file+'#eager'])
      const choices = await effects('guarded')
      assert.deepEqual(choices.items.map(i=>i.binding).sort(),[file+'#blue',file+'#red'])
      assert.equal(choices.counts.confirmed,0)
      assert.equal(choices.truth,'unknown')
    }))
}

for (const [lang,source,guard,always] of [
  ['ts',`const state=new Map()
    function* stream(){state.set(1,2);yield 1}
    function pick(factory,flag){try{return factory()}finally{if(flag)return null}}
    export function relay(factory,flag){return pick(factory,flag)}`,'if(flag)','if(true)'],
  ['py',`state={}
def stream():
    state[1]=2
    yield 1
def pick(factory,flag):
    try: return factory()
    finally:
        if flag: return None
def relay(factory,flag): return pick(factory,flag)`,'if flag','if True']
]) test(lang+' editing finally invalidates reviewed forwarding without losing the original call',async()=>{
  const file = 'src/api.'+lang
  await fixture({[file]:source},async(root,put)=>{
    const ask = (op,args={})=>bus.dispatch(op,args,{root,actor:'human'})
    const deferred = ()=>ask('effects',{start:'relay',view:'deferred',kind:'write'})
    const site = async()=>(await ask('facts')).facts.uncertainties.find(u=>u.reason.expression==='factory()')
    await ask('sync')
    const {id,returnedCall} = await site()
    assert(returnedCall)
    const decide = ()=>ask('uncertainty resolve',{id,to:file+'#stream',rationale:'Bind this generator factory.'})
    await decide()
    assert.deepEqual((await deferred()).items.map(i=>i.assumptions),[[id]])
    for (const [content,survives] of [[source.replace(guard,always),false],[source,true]]) {
      put({[file]:content})
      const edit = await ask('sync')
      assert(edit.stale.includes(id))
      const current = await site()
      assert.equal(current.id,id)
      assert.equal(!!current.returnedCall,survives)
      assert.equal((await deferred()).total,0)
      assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
      await decide()
      assert.equal((await deferred()).total,survives?1:0)
    }
  })
})
