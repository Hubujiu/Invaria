import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {LanguageIR,validate} from '../core/schema.mjs'
import {hash} from '../core/util.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const programs={
  js:`const ok=new Map(), fail=new Map()
const accepts = x=>x==='green' || x==='blue'
function dispatch(mode) {if(accepts(mode)){ok.clear()} else {fail.clear()}}
function route(mode) {dispatch(mode)}
function allow(flag){route(flag?'green':'blue')}
function deny(flag){route(flag?'red':'amber')}
function both(flag){route(flag?'red':'blue')}
function unknown(flag,key){route(flag?key:'blue')}`,
  py:`ok={}
fail={}
def dispatch(mode):
    if mode in ('blue','green'):
        ok[0]=1
    else: fail[0]=1
def route(mode): dispatch(mode)
def allow(flag): route('green' if flag else 'blue')
def deny(flag): route('red' if flag else 'amber')
def both(flag): route('red' if flag else 'blue')
def unknown(flag,key): route(key if flag else 'blue')`
}
const run=(lang,program,check)=>()=>fixture({['src/demo.'+lang]:program},async(root,put)=>{
  const ask=(cmd,args={})=>pool.run(()=>bus.dispatch(cmd,args,{root,actor:'human'}))
  const file='src/demo.'+lang
  const id=name=>file+'#'+name
  const scan=async(code,full=false)=>{
    if (code) put({[file]:code})
    const sync=await ask('sync',{full})
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {...sync,facts}
  }
  const effects=async(name,view='confirmed')=>(await ask('effects',{start:id(name),kind:'write',view})).items
  const writes=async name=>(await effects(name)).map(e=>e.binding.split('#')[1]).sort()
  await check({ask,scan,effects,writes,id,...await scan()})
})
const both=['fail','ok']
for (const [lang,program] of Object.entries(programs)) {
  test(lang+' finite inputs select a path only when every alternative agrees',run(lang,program,
    async({facts,scan,writes,effects})=>{
      for (const [name,expected] of [['allow',['ok']],['deny',['fail']],['both',both],['unknown',both]]) {
        assert.deepEqual(await writes(name),expected,name)
        for (const item of await effects(name)) {
          const [proof] = item.path.at(-1).conditions
          assert.equal(proof.literals.length,2)
          assert.equal(proof.known,expected.length===1)
        }
      }
      assert.equal(facts.branches.actuals.filter(a=>a.literals).length,3)
      const edit=await scan(program.replace("'green'","'amber'"))
      assert.deepEqual(await writes('allow'),both)
      assert.deepEqual(await writes('deny'),both)
      assert.equal((await scan(null,true)).factsSha,edit.factsSha)
    }))
}

for (const [name,testExpr,expected] of [
  ['or',"mode==='green' || mode==='blue'",['ok']],
  ['negative conjunction',"mode!=='green' && mode!=='blue'",['fail']],
  ['negated disjunction',"!(mode==='green' || mode==='blue')",['fail']],
  ['mixed operators',"mode==='green'||mode!=='blue'",both],
  ['unrelated argument',"mode==='green'||other==='blue'",both],
  ['unknown comparison arm',"mode===(other?'green':'blue')",both],
  ['non-strict comparison',"mode=='green'||mode=='blue'",both],
  ['async result','asyncCheck(mode)',both],
  ['mutable predicate','mutable(mode)',both],
  ['helper with side effects','effectful(mode)',both],
  ['too many cases',Array.from({length:17},(_,n)=>'mode==='+n).join(' || '),both],
]) test('JS predicate domain / '+name,run('js',
  `const asyncCheck=async key=>key==='green'||key==='blue'
let mutable=key=>key==='green'||key==='blue'
const effectful=key=>key===void eval("key='blue'")||key==='blue'
`+programs.js.replace('accepts(mode)',testExpr),async({writes})=>assert.deepEqual(await writes('allow'),expected)))

for (const [name,testExpr,expected] of [
  ['disjunction',"mode=='blue' or mode=='green'",['ok']],
  ['not in list',"mode not in ['green','blue']",['fail']],
  ['negated set',"not mode in {'blue','green'}",['fail']],
  ['conjunction',"mode!='green' and mode!='blue'",['fail']],
  ['mutable element',"mode in ('green',option)",both],
  ['substring',"mode in 'greenblue'",both],
  ['invalid mixture',"mode=='green' or other=='blue'",both],
  ['too many cases','mode in ('+Array.from({length:17},(_,n)=>n).join(',')+')',both],
]) test('Python predicate domain / '+name,run('py',programs.py.replace("mode in ('blue','green')",testExpr),
  async({writes})=>assert.deepEqual(await writes('allow'),expected)))

test('neither partial sets, duplicate values nor mixed representations can enter the language IR',()=>{
  const file='src/r.demo'
  const point={file,from:file+'#dispatch',line:1,column:1,end:1,index:0}
  const a=hash('a'), b=hash('b')
  const probe=syntax=>validate(LanguageIR,{symbols:[],anchors:[],syntax:{scopes:{},...syntax}})
  for (const [name,row] of [['actuals',{...point,to:file+'#callee'}],['guards',{...point,endColumn:2,when:true}]]) {
    const check=label=>probe({[name]:[{...row,...label}]})
    check({literal:a})
    check({literals:[a,b]})
    for (const invalid of [{},{literals:[]},{literals:[a]},{literals:[a,a]},
      {literals:[a,b],literal:b},{literals:[a,b],sourceIndex:0},{literals:[a,'?']},
      {literals:Array.from({length:17},(_,n)=>hash(String(n)))}]) assert.throws(()=>check(invalid))
  }
})

const gated={
  py:`log={}
def save(): log[0]=1
class C:
    def entry(self,flag): self.gate('red' if flag else 'orange')
    def gate(self,k):
        if k in ('red','orange'): self.step(save)
    def step(self,cb): cb()`,
  js:`const log=new Map()
function save(){log.clear()}
class C {
    #step(cb){cb()}
    #gate(k){ if(k==='red'||k==='orange') this.#step(save) }
    entry(flag){this.#gate(flag?'red':'orange')}
}`
}
for (const lang of ['py','js','ts']) {
  const source=gated[lang] ?? gated.js
  const original=lang==='py'?"else 'orange'":":'orange'"
  test(lang+' changing one caller alternative expires a guarded method review without approving the route',
    run(lang,source,async({ask,scan,facts,id,writes})=>{
      const cb=facts.uncertainties.find(u=>u.reason.expression==='cb()')
      const member=facts.uncertainties.find(u=>u.evidence.flow?.targets.some(t=>t===cb.enclosing))
      assert(member)
      assert(!facts.calls.some(e=>e.to===cb.enclosing))
      await ask('uncertainty resolve',{id:cb.id,to:id('save'),rationale:'Review only the callback target.'})
      const status=async row=>(await ask('uncertainty inspect',{id:row.id})).uncertainty.status
      assert.equal(await status(member),'pending')
      const enclosing=cb.enclosing.slice(id('').length)
      assert.deepEqual(await writes(enclosing),['log'])
      assert.equal((await scan(source+'\n')).stale.length,0)
      const after=await scan(source.replace(original,original.replace('orange','blue')))
      assert(after.stale.includes(cb.id))
      assert.deepEqual(await writes(enclosing),[])
      assert.equal(after.factsSha,(await scan(null,true)).factsSha)
      await scan(source)
      assert.equal(await status(cb),'stale')
    }))
}
