import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fixture } from '../../test/helpers.mjs'
import { bus } from '../../commands/index.mjs'
import { transaction } from '../../core/store.mjs'
import { equivalent } from '../guards.mjs'

const api = root => (name,args={})=>bus.dispatch(name,args,{root})
const fixtureCases = [
  ['ts','export function f(cb:any){return cb("a b")}','// new\nexport function f( cb : any ) {\n /*note*/ return cb( "a b" ) }','"a b"','"ab"'],
  ['py','def f(cb): return cb(1)','\n# header\ndef f(cb):\n    # sample\n    return cb( 1 )','1','2'],
  ['java','class A { static void f(Runnable r){ r.run(); } }','// note\nclass A { static void f(Runnable r){\n r.run(); } }','r.run()', 'if(r!=null) r.run()'],
  ['rs','pub fn run() { unknown!(1); }','\n\npub fn run() {\n// note\n unknown!(1); }','1','2'],
  ['c','int f(int (*cb)(int)){return cb(1);}','\nint f(int (*cb)(int)){\n//note\nreturn cb( 1 );}','1','2'],
  ['sql','PRAGMA abc;','-- note\nPRAGMA abc;','abc','other']
]
export const cases = {
  async 'syntax-trivia'() {
    const actual = []
    for (const [ext,original,formatted,old,next] of fixtureCases) {
      const file = 'src/input.'+ext
      await fixture({[file]:original},async(root,put)=>{
        const run = api(root)
        await run('sync')
        const [u] = (await run('facts')).facts.uncertainties
        assert.match(u.astDigest,/^[a-f0-9]{64}$/)
        const id = u.id, rationale = 'Inspected this operation'
        await assert.rejects(run('uncertainty dismiss',{id,rationale,astDigest:'bad'}),{code:'GENERATION_CHANGED'})
        await run('uncertainty dismiss',{id,rationale,astDigest:u.astDigest})
        put({[file]:formatted})
        const move = await run('sync')
        assert.deepEqual(move.stale,[],ext)
        const {uncertainty:current} = await run('uncertainty inspect',{id})
        assert.equal(current.status,'dismissed')
        assert.equal(current.astDigest,u.astDigest)
        assert(current.site.line>u.site.line)
        assert.equal(move.factsSha,(await run('sync',{full:true})).factsSha)
        put({[file]:formatted.replace(old,next)})
        const edit = await run('sync')
        assert.deepEqual(edit.stale,[id],ext)
        assert.equal((await run('uncertainty inspect',{id})).uncertainty.resolution.staleReason,'code-changed')
        actual.push(ext)
      })
    }
    return {actual,regression:'stale-miss'}
  },
  'ast-shape':()=>fixture({'src/a.ts':'export function f(cb:any){return cb(1)}'},async(root,put)=>{
    const run = api(root)
    await run('sync')
    const {id} = (await run('uncertainties')).items[0]
    await run('uncertainty dismiss',{id,rationale:'inspect ASI'})
    put({'src/a.ts':'export function f(cb:any){return\n cb(1)}'})
    assert.deepEqual((await run('sync')).stale,[id])
    const source = 'def f(cb, b):\n    if b:\n        cb(1)\n        cb(2)\n'
    put({'src/a.py':source,'src/a.ts':null})
    await run('sync')
    const both = (await run('uncertainties')).items.map(u=>u.id)
    for (const id of both) await run('uncertainty dismiss',{id,rationale:'same suite'})
    put({'src/a.py':source.replace('        cb(2)','    cb(2)')})
    assert.deepEqual((await run('sync')).stale,both)
  }),
  'format-and-delimiters':async()=>{
    for (const [before,formatted,changed] of [
      ["return cb(['a b'])",'return cb(\n  ["a b",],\n);','return cb(["a b",,]);'],
      ["for(cb('check');;) break",'for (cb("check"); ; ) break;','for (; cb("check"); ) break;'],
      ["if(ready) cb('go')",'if (ready) cb("go");','if (ready); cb("go");']
    ]) {
      const file = 'src/main.ts'
      const source = body=>'export function f(cb:any, ready:boolean){ '+body+' }'
      await fixture({[file]:source(before)},async(root,put)=>{
        const run = api(root)
        await run('sync')
        const {id} = (await run('uncertainties')).items[0]
        await run('uncertainty dismiss',{id,rationale:'reviewed the original call'})
        put({[file]:source(formatted)})
        const edit = await run('sync')
        assert.deepEqual(edit.stale,[],formatted)
        assert.deepEqual(edit.builds[0].stats.syntaxCutoff,[file])
        assert.equal(edit.factsSha,(await run('sync',{full:true})).factsSha)
        put({[file]:source(changed)})
        assert.deepEqual((await run('sync')).stale,[id],changed)
      })
    }
  },
  'direct-dependencies':()=>fixture({
    'src/main.ts':"import {adjust} from './a'\nexport function run(cb:any){return cb(adjust())}",
    'src/a.ts':'export function adjust():number{return 1}',
    'src/other.ts':'export function unused(){return 1}'
  },async(root,put)=>{
    const run = api(root)
    await run('sync')
    const {id} = (await run('uncertainties')).items[0]
    const {uncertainty:u} = await run('uncertainty inspect',{id})
    assert(u.dependencyDigest)
    await run('uncertainty dismiss',{id,rationale:'bound to adjust'})
    put({'src/other.ts':'export function unused(){return 2}'})
    assert.deepEqual((await run('sync')).stale,[])
    put({'src/a.ts':'\nexport function adjust():number{  /*note*/return 1 }'})
    const move = await run('sync')
    assert.deepEqual(move.stale,[])
    assert.deepEqual(move.builds[0].stats.syntaxCutoff,['src/a.ts'])
    assert.equal(move.builds[0].stats.linkedKeys,0)
    put({'src/a.ts':'export function adjust():number{return 2}'})
    const edit = await run('sync')
    assert.deepEqual(edit.builds[0].stats.parsed,['src/a.ts'])
    assert.deepEqual(edit.builds[0].stats.exportsCutoff,['src/a.ts'])
    assert.deepEqual(edit.stale,[id])
    assert.equal((await run('uncertainty inspect',{id})).uncertainty.resolution.staleReason,'dependency-changed')
    assert.equal(edit.factsSha,(await run('sync',{full:true})).factsSha)
  }),
  async 'constants-and-macros'() {
    const macro = '#define DO(x) x(10)\nint f(int (*cb)(int)){return DO(cb);}'
    for (const [caller,dependency,text,initial] of [
      ['src/a.ts','src/b.ts',"import {limit} from './b'; export function f(cb:any){cb(limit+1)}",'export const limit=10'],
      ['src/a.py','src/b.py','from b import limit\ndef f(cb): cb(limit+1)','limit=10'],
      ['src/a.c','src/a.c',macro,macro],
      ['src/a.c','src/b.h','#include "b.h"\nint f(int (*cb)(int)){return cb(LIMIT);}','#define LIMIT 10']
    ]) await fixture({[caller]:text,[dependency]:initial},async(root,put)=>{
      const run = api(root)
      await run('sync')
      const {id} = (await run('uncertainties')).items[0]
      await run('uncertainty dismiss',{id,rationale:'read the original constant'})
      put({[dependency]:'\n'+initial})
      assert.deepEqual((await run('sync')).stale,[])
      put({[dependency]:initial.replace('10','20')})
      const edit = await run('sync')
      assert.deepEqual(edit.stale,[id])
      const {uncertainty} = await run('uncertainty inspect',{id})
      assert.equal(uncertainty.resolution.staleReason,caller.endsWith('.c')?'code-changed':'dependency-changed')
      assert.equal(edit.factsSha,(await run('sync',{full:true})).factsSha)
    })
  },
  'expression-site':async()=>{
    const pack = method=>({id:'fw-select',kind:'framework',version:'1',languages:['lang-ecmascript'],
      rules:[{match:{kind:'call-anchor',module:'custom',method},emit:{kind:'uncertainty',message:'same rule'}}]})
    const file = 'src/a.ts'
    const input = "import {first,second} from 'custom';export function run(n:number){ first(n+1); second(n+1) }"
    await fixture({[file]:input,'pack.json':pack('first')},async(root,put)=>{
      const run = api(root)
      await run('plugin install',{source:'pack.json'})
      const {id} = (await run('uncertainties',{plugin:'fw-select'})).items[0]
      await run('uncertainty dismiss',{id,rationale:'only first is audited'})
      put({[file]:'// move\n'+input.replaceAll('n+1','n + 1')})
      const move = await run('sync')
      assert.deepEqual(move.stale,[])
      assert.equal(move.builds[0].stats.liftedFiles,0)
      const current = (await run('uncertainty inspect',{id})).uncertainty
      assert.equal(current.reason.expression,'first(n + 1)')
      put({'pack.json':pack('second')})
      assert.deepEqual((await run('sync')).stale,[id])
      const changed = (await run('uncertainty inspect',{id})).uncertainty
      assert.equal(changed.reason.expression,'second(n + 1)')
      assert.notEqual(current.astDigest,changed.astDigest)
    })
  },
  async 'native-constants'() {
    const samples = [
      ['java','class A { static final int LIMIT=10; static void before(){} static void run(Runnable r){ if(LIMIT>0) r.run(); } }'],
      ['rs','const LIMIT:usize=10; pub fn run(cb:fn(usize)){ cb(LIMIT); }'],
      ['go','package x\nconst (LIMIT = 10; Next)\nfunc run(cb func(int)) { cb(Next) }']
    ]
    for (const [language,text] of samples) {
      const file = 'src/A.'+language
      await fixture({[file]:text},async(root,put)=>{
        const run = api(root)
        await run('sync')
        const {facts} = await run('facts')
        const u = facts.uncertainties.find(row=>row.kind==='dynamic-dispatch')
        assert(u,language+' has an open callback')
        assert.equal(u.enclosing,file+'#run')
        assert(u.dependencyDigest,language+' records the constant')
        assert.equal(facts.accesses.length,0)
        await run('uncertainty dismiss',{id:u.id,rationale:'reviewed callback input'})
        put({[file]:'\n'+text.replace('10',' 10 ')})
        assert.deepEqual((await run('sync')).stale,[])
        put({[file]:text.replace('10','11')})
        const edit = await run('sync')
        assert.deepEqual(edit.stale,[u.id],language)
        assert.equal((await run('uncertainty inspect',{id:u.id})).uncertainty.resolution.staleReason,'dependency-changed')
        assert.equal(edit.factsSha,(await run('sync',{full:true})).factsSha)
      })
    }
  },
  'ordered-config':()=>fixture({
    'src/first.ts':'export function value(){return 1}',
    'src/second.ts':'export function value(){return 2}',
    'src/use.ts':"import {value} from '@lib/first';value()",
    'invaria.analysis.json':{ecmascript:{paths:{'@lib/*':['src/*'],'@lib/first':['src/second']}}}
  },async(root,put)=>{
    const run = api(root)
    const initial = await run('sync')
    assert.equal((await run('facts')).facts.calls[0].to,'src/first.ts#value')
    put({'invaria.analysis.json':{ecmascript:{paths:{'@lib/first':['src/second'],'@lib/*':['src/*']}}}})
    const edit = await run('sync')
    assert.notEqual(edit.snapshotSha,initial.snapshotSha)
    assert.equal(edit.builds[0].stats.durability.highest,'MEDIUM')
    assert.equal(edit.builds[0].stats.durability.recomputed,1)
    assert.equal((await run('facts')).facts.calls[0].to,'src/second.ts#value')
    assert.equal(edit.factsSha,(await run('sync',{full:true})).factsSha)
  }),
  'framework-reads':()=>fixture({
    'src/config.ts':"export const TABLE='one'",
    'src/main.ts':"import {TABLE} from './config'; export function take(){return TABLE}",
    'src/other.ts':'export function unused(){}',
    'plugin.mjs':`
      import fs from 'node:fs'
      export const manifest = {id:'fw-decl',kind:'framework',version:'1',languages:['lang-ecmascript']}
      export function provideVirtualStubs({options}) {
        fs.appendFileSync(new URL('provided',import.meta.url),'x')
        return {config:options.content ?? 'stub'}
      }
      export function lift({file,anchors,imported}) {
        const decl = imported.find(a=>a.name==='TABLE')
        if (!decl) return {consumedAnchorIds:[]}
        const {line,column,end} = anchors[0]
        return {consumedAnchorIds:[],resources:[{file,line,column,end,id:file+'#table',kind:'resource',name:'L'+decl.line}]}
      }`
  },async(root,put)=>{
    const run = api(root)
    const name = async()=>(await run('facts')).facts.resources[0]?.name
    const supplied = ()=>fs.readFileSync(path.join(root,'provided'),'utf8').length
    await run('plugin install',{source:'plugin.mjs'})
    assert.equal(await name(),'L1')
    assert.equal(supplied(),1)
    put({'src/config.ts':"\nexport const TABLE='one'"})
    const {stats} = (await run('sync')).builds[0]
    assert.deepEqual(stats.parsed,['src/config.ts'])
    assert.deepEqual(stats.syntaxCutoff,stats.parsed)
    assert.deepEqual(stats.lifted.filter(r=>r.plugin==='fw-decl').map(r=>r.file),['src/config.ts','src/main.ts'])
    assert(stats.skippedFrameworkChecks>0)
    assert.equal(supplied(),1)
    assert.equal(await name(),'L2')
    const changed = await run('plugin config',{id:'fw-decl',config:{content:'new'}})
    assert.equal(changed.builds[0].stats.durability.highest,'MEDIUM')
    assert.equal(supplied(),2)
    assert.equal(changed.builds[0].stats.parsedFiles,3)
    assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
    assert.equal(supplied(),3)
  }),
  'cutoff-and-reads':()=>fixture({'src/client.ts':"import {f} from './lib'; f(1)",'src/lib.ts':'export function f(x:number){return x}'},
    async(root,put)=>{
      const run = api(root)
      const stats = async()=> (await run('sync')).builds[0].stats
      assert.equal((await stats()).durability.highest,'HIGH')
      put({'src/client.ts':"// moved\nimport {f} from './lib';\n  f( 1 )"})
      const warm = await stats()
      assert.deepEqual(warm.syntaxCutoff,['src/client.ts'])
      assert.equal(warm.durability.highest,'LOW')
      assert.equal(warm.durability.verified,0)
      assert(warm.durability.reused>0)
      assert.equal(warm.liftedFiles+warm.linkedKeys,0)
      const {facts} = await run('facts')
      assert.deepEqual([facts.calls[0].line,facts.calls[0].column],[3,3])
      await run('sync',{full:true})
      equivalent(facts,(await run('facts')).facts,'logical sites')
      const edges = () => transaction(root,'read',({read})=>read.readers('default','lang_facts'))
      const initial = await edges()
      assert.deepEqual([...new Set(initial.map(r=>r.durability))].sort(),['HIGH','LOW','MEDIUM'])
      assert(initial.some(r=>r.kind==='exports' && r.input_key==='src/lib.ts' && r.item==='src/client.ts'))
      put({'src/client.ts':'export const foo=1','invaria.analysis.json':{ecmascript:{paths:{}}}})
      assert.equal((await stats()).durability.highest,'MEDIUM')
      assert(!(await edges()).some(r=>r.kind==='exports'))
      put({'src/lib.ts':'export function f(){return 1}'})
      assert.deepEqual((await stats()).parsed,['src/lib.ts'])
      put({'src/client.ts':null})
      await run('sync')
      assert(!(await edges()).some(r=>r.item==='src/client.ts'))
      return {actual:{syntax:warm.syntaxCutoff,lifted:warm.liftedFiles,linked:warm.linkedKeys}}
    })
}
