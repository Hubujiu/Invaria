import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {parse} from '../plugins/builtin/languages/ecmascript/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const rationale='Review the actual destination supplied by this return path.'
const issue=facts=>facts.uncertainties.find(u=>u.subject.effectBound==='may-write' && u.evidence.flow?.resourceKind)

function scenario(language,check) {
  const py=language==='py', ts=language==='ts'
  const file='src/run.'+language, lib='src/factory.'+language, start=file+'#run', right=file+'#right::directory'
  const call=py?`from shutil import copyfile
from factory import choose
left='left'
right='right'
def run(flag): copyfile(left,choose(right,flag))`:`import {copyFileSync} from 'node:fs'
import {choose} from './factory'
const left='left', right='right'
export function run(flag){copyFileSync(left,choose(right,flag))}`
  const known="join(root,'leaf')"
  const branch=(expr,flag='flag')=>py?'if '+flag+': return '+expr:'if ('+flag+') return '+expr
  const source=(statements=[],otherwise=known)=>py?`from os.path import join
aux='aux'
def opaque(): return 'outside'
def relay(): return opaque()
def choose(root,flag):
    ${[...statements,'return '+otherwise].join('\n    ')}`:`import {join} from 'node:path'
const aux='aux'
function opaque(){return 'outside'}
function relay(){return opaque()}
export function choose(${ts?'root:string,flag:boolean':'root,flag'}){
    ${[...statements,'return '+otherwise].join(';\n    ')}
}`
  return fixture({[file]:call,[lib]:source()},async(root,put)=>{
    const ask=(op,args={},actor='human')=>pool.run(()=>bus.dispatch(op,args,{root,actor}))
    const read=async code=>{
      if (code) put({[lib]:code})
      const {factsSha,stale}=await ask('sync')
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      assert.equal((await ask('sync',{full:true})).factsSha,factsSha)
      return {factsSha,stale,u:issue(facts)}
    }
    const confirm=(u,actor)=>ask('uncertainty resolve',{id:u.id,rationale,
      supplementalFacts:{accesses:[{from:start,binding:right,kind:'write'}]}},actor)
    const writes=async(view='confirmed')=>(await ask('effects',{start,kind:'write',view})).items
      .filter(i=>i.location).map(i=>i.binding)
    await check({py,lib,right,source,branch,known,ask,read,confirm,writes})
  })
}

for (const lang of ['js','ts','py']) {
  test(lang+' an untracked return alternative keeps the imported operation partial even after restoration',()=>
    scenario(lang,async({py,lib,right,source,branch,known,ask,read,confirm,writes})=>{
      const original=await read()
      assert.deepEqual(await writes(),[])
      await confirm(original.u)
      assert.deepEqual(await writes(),[right])
      const variants=[
        [source([branch("'outside'")]),'choose'],
        [source([],py?"'outside' if flag else "+known:"flag?'outside':"+known),'choose'],
        [source([branch("aux+'/leaf'")]),'choose'],
        [source([(py?'':'let ')+'path=root',py?'if flag: path=aux':'if (flag) path=aux',
          branch("join(path,'leaf')")]),'choose'],
        [source([branch('relay()')]),'opaque']
      ]
      for (const [code,name] of variants) {
        const {u,stale}=await read(code)
        if (code===variants[0][0]) assert(stale.includes(original.u.id))
        const flow=u.evidence.flow
        assert.deepEqual(flow.targets,[right])
        assert.equal(flow.unboundInputs,true)
        assert.equal(flow.inputGapCount,1)
        assert.deepEqual(flow.inputGaps.map(g=>[g.kind,g.owner,g.from]),[['result',lib+'#'+name,lib+'#'+name]])
        assert.deepEqual(await writes('possible'),[right])
        assert.deepEqual(await writes(),[])
        await assert.rejects(confirm(u),{code:'INVALID_RESOLUTION'})
        await assert.rejects(confirm(u,'ai'),{code:'HUMAN_REQUIRED'})
      }
      assert.equal((await read(source())).factsSha,original.factsSha)
      assert.deepEqual(await writes(),[])
      const {projection}=await ask('projection')
      assert.equal(projection.uncertainties.find(i=>i.id===original.u.id).status,'stale')
    }))

  test(lang+' no-value exits and unreachable returns are not competing path results',()=>
    scenario(lang,async({py,source,branch,read,confirm,writes,right})=>{
      const exits=py?['None','']:['null','undefined','void 0','']
      for (const stmt of [...exits.map(expr=>branch(expr)),branch("'outside'",py?'False':'false')]) {
        const {u}=await read(source([stmt]))
        assert.equal(u.evidence.flow.inputGapCount,undefined,stmt)
        assert.deepEqual(u.evidence.flow.targets,[right])
      }
      const {u}=await read(source([branch(exits[0])]))
      await confirm(u)
      assert.deepEqual(await writes(),[right])
    }))
}

test('untracked literals and a duplicate local function name never manufacture a module result',()=>{
  for (const lang of ['js','ts']) {
    const file='src/unit.'+lang
    const code=`function literal(flag){return flag?'left':'right'}
      function get(){return 1}
      const a=function same(){return get()}
      const b=function same(){return get()}
      function* sequence(){yield 1; return 'finished'}
      function select(flag){if (flag) return undefined; return get}`
    const unit=parse({files:{[file]:code},paths:[file],options:{},virtualStubs:{}}).byFile[file]
    assert.deepEqual(unit.parseErrors,[])
    const results=unit.syntax.flow.filter(r=>r.kind==='result')
    assert(!results.some(r=>r.value.unknown || r.from===file+'#<module>'))
    assert(results.some(r=>r.from===file+'#select' && r.value.symbol===file+'#get'))
  }
})

for (const lang of ['js','ts','py']) {
  test(lang+' links a literal alternative across modules without assigning it a sibling resource',async()=>{
    const py=lang==='py', file='src/main.'+lang, other='src/other.'+lang
    const outside=expr=>py?'def fallback(): return '+expr:'export function fallback(){return '+expr+'}'
    const inner=py?`from os.path import join
from other import fallback
right='right'
def choose(flag):
    if flag: return fallback()
    return join(right,'leaf')
def use(flag): open(choose(flag),'w')`:`import {join} from 'node:path'
import {writeFileSync} from 'node:fs'
import {fallback} from './other'
const right='right'
function choose(flag){if(flag)return fallback();return join(right,'leaf')}
export function use(flag){writeFileSync(choose(flag),'')}`
    const none=outside(py?'None':'null')
    await fixture({[file]:inner,[other]:none},async(root,put)=>{
      const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root}))
      async function scan(code) {
        if (code) put({[other]:code})
        const edit=await ask('sync')
        const {facts}=await ask('facts')
        assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
        return {edit,u:issue(facts)}
      }
      const first=await scan()
      const decide={id:first.u.id,rationale,kind:'write',binding:file+'#right::directory'}
      assert(!first.u.evidence.flow.inputGaps)
      await ask('uncertainty resolve',decide)
      const {edit,u}=await scan(outside("'elsewhere'"))
      assert(edit.stale.includes(first.u.id))
      assert.deepEqual(u.evidence.flow.targets,[decide.binding])
      assert.deepEqual(u.evidence.flow.inputGaps.map(g=>[g.kind,g.owner]),[['result',other+'#fallback']])
      await assert.rejects(ask('uncertainty resolve',decide),{code:'INVALID_RESOLUTION'})
      const {items:[{context}]}=await ask('bindings context',{ids:[u.id]})
      assert(context.sources.some(s=>s.symbol===other+'#fallback'))
      const restored=await scan(none)
      assert.equal(restored.edit.factsSha,first.edit.factsSha)
      assert.equal((await ask('effects',{start:file+'#use',kind:'write',view:'confirmed'})).total,0)
    })
  })
}
