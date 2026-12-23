import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { parse } from '../plugins/builtin/languages/ecmascript/index.mjs'
import { fixture } from './helpers.mjs'

const file = 'src/archive.ts'
const id = name=>file+'#'+name
function analyze(source,name=file,options={},paths=[name]) {
  const ir = parse({files:{[name]:source},paths,options,virtualStubs:{}}).byFile[name]
  assert.deepEqual(ir.parseErrors,[])
  const flow = ir.syntax.flow ?? []
  return {ir,flow,paths:flow.filter(r=>r.operation?.resourceKind)}
}
function scenario(source,check) {
  return fixture({[file]:source},async(root,put)=>{
    const run = (op,args={})=>bus.dispatch(op,args,{root})
    await run('sync')
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return check(facts,run,put)
  })
}
function single(facts,expression) {
  const rows = facts.uncertainties.filter(u=>u.reason.expression===expression)
  assert.equal(rows.length,1,expression)
  return rows[0]
}

test('Node path positions survive renamed imports, immutable aliases and destructured require',()=>{
  for (const name of ['src/io.js','src/io.ts']) {
    const {paths,ir} = analyze(`
      import {promises as asyncIO, existsSync as probe} from 'node:fs'
      import * as stream from 'fs'
      import files from 'node:fs/promises'
      const {appendFileSync: append} = require('fs')
      function read(path,body){
        const {readFile:load} = asyncIO
        load(path)
        probe(path)
        stream.createWriteStream(path)
        append(path,body)
        files.rm(path)
        require('node:fs/promises').mkdir(path)
        const io = require('fs').promises
        io['readdir'](path)
      }`,name)
    assert.deepEqual(paths.map(({operation:o})=>[o.method,o.kind,o.resourceKind]),[
      ['readFile','read','file'],['existsSync','read','file'],['createWriteStream','write','file'],
      ['appendFileSync','write','file'],['rm','write','file'],['mkdir','write','directory'],
      ['readdir','read','directory']])
    for (const row of paths) {
      assert.deepEqual(row.value,{owner:name+'#read',index:0,stable:true})
      assert.equal(row.kind,'receiver')
      assert.equal(row.operation.certainty,'open')
      assert.equal(row.operation.argumentSite.line,row.line)
      assert(row.operation.argumentSite.column>row.column)
    }
    assert.deepEqual(ir.accesses,[])
  }
})

test('shadowed, erased, rebound, replaced and non-Node APIs cannot establish file operations',()=>{
  const {paths} = analyze(`
    import fs from 'fs'
    import type {appendFile} from 'node:fs/promises'
    import {readFile as fake} from './alternate'
    import {writeFileSync as write} from 'fs'
    const original = fs
    original.existsSync = substitute
    const promises = original.promises
    Object.defineProperty(promises,'writeFile',descriptor)
    function changed(path){const alias=path; [path]=other; fs.readFileSync(alias)}
    function shadow(fs,require,path){ fs.readFile(path); require('fs').unlink(path) }
    function use(path,api,method) {
      const obj = { readFile(){} }
      obj.readFile(path); api.readFile(path); fake(path); appendFile(path,'')
      fs.existsSync(path); promises.writeFile(path,''); fs[method](path)
      fs.readFileSync(...path); fs.writeFileSync(path); fs.read(path,bytes)
      promises.readFileSync(path); write = other; write(path,'x')
      const info = fs.readFile; return path.length
    }`)
  assert.deepEqual(paths,[])
  const source = "import fs from 'fs'; function read(path){fs.readFileSync(path)}"
  assert.deepEqual(analyze(source,file,{paths:{fs:['src/shim']}},[file,'src/shim.ts']).paths,[])
})

test('rename and copy preserve exact argument sites, separate path reads and open effects',()=>
  scenario(`import io from 'node:fs'
    class Archive {
      temporary=''; destination=''; content=''
      save(){
        io.writeFileSync(this.temporary,this.content)
        io.renameSync(
          this.temporary,
          this.destination)
        io.copyFileSync(this.destination,this.temporary)
        io.existsSync('unbound')
        return this.destination
      }
    }`,async(facts,run)=>{
    const temp = id('Archive.temporary::file'), dest = id('Archive.destination::file')
    const select = method=>facts.uncertainties.filter(u=>u.reason.expression?.startsWith('io.'+method+'('))
    const move = select('renameSync')
    assert.deepEqual(move.map(u=>[u.site.line,u.site.column,u.site.end,u.evidence.argumentSite.line,
      u.evidence.argumentSite.column,u.subject.effectBound,u.evidence.flow.targets]),[
      [6,9,8,7,11,'may-write',[temp]],[6,9,8,8,11,'may-write',[dest]]])
    assert.notEqual(move[0].id,move[1].id)
    assert.deepEqual(select('copyFileSync').map(u=>[u.subject.effectBound,u.evidence.flow.targets]),[
      ['may-read',[dest]],['may-write',[temp]]])
    assert.deepEqual(select('writeFileSync').map(u=>u.evidence.flow.targets),[[temp]])
    assert.deepEqual(select('existsSync').map(u=>u.evidence.flow.targets),[[]])
    assert.deepEqual(facts.resources.map(r=>r.id).sort(),[dest,temp])
    assert.deepEqual(facts.accesses,[])
    const start = id('save@1')
    const result = await run('effects',{start,view:'possible',binding:dest})
    assert.equal(result.truth,'unknown')
    assert.deepEqual(result.items.map(i=>i.kind).sort(),['read','write'])
    assert.equal((await run('effects',{start,binding:dest})).total,0)
  }))

test('path derivation follows a real path module and preserves its directory across forwarding',()=>
  scenario(`
    import {resolve as derive} from 'node:path'
    import {readFile} from 'fs/promises'
    const base='root'
    function get(name){return readFile(name)}
    function send(file){return get(file)}
    class Reader {
      folder=''
      open(part){
        const file=derive(this.folder,part)
        send(file)
        send(require('path').join(base,part))
      }
      fake(path,part){send(path.join(this.folder,part))}
    }`,facts=>{
    const u=single(facts,'readFile(name)')
    assert.deepEqual(u.evidence.flow.targets,[id('Reader.folder::directory'),id('base::directory')])
    assert.deepEqual(u.evidence.flow.steps.map(s=>s.from),[id('send'),id('open@1'),id('open@1')])
    assert(facts.resources.every(r=>r.location.kind==='directory'))
    assert.equal(u.evidence.candidateSetClosed,false)
  }))

test('native receiver effects and entries are open, with registration distinct from invocation',()=>
  scenario(`
    function mark(record){record.seen=true}
    function task(){}
    class Catalog {
      #rows=[]
      lookup=Object.create(null)
      table=new Map()
      put(k,v){
        const rows=this.#rows
        rows.push(v)
        this.table.set('run',task)
        this.lookup[k]=v
      }
      select(k){
        mark(this.#rows[k])
        mark(this.lookup[k])
        mark(this.table.get(k))
        const a=this.lookup[k], b=this.table.get(k)
        a.count++; b.count++
        this.table.get('run')()
      }
    }`,async(facts,run)=>{
    const targets=['lookup','private:rows','table'].map(name=>id('Catalog.'+name))
    assert.deepEqual(single(facts,'record.seen=true').evidence.flow.targets,targets)
    for (const [expr,target] of [['a.count++',targets[0]],['b.count++',targets[2]]])
      assert.deepEqual(single(facts,expr).evidence.flow.targets,[target])
    for (const [expr,method,kind,target] of [
      ['rows.push(v)','push','write',targets[1]],["this.table.set('run',task)",'set','write',targets[2]],
      ["this.table.get('run')",'get','read',targets[2]]]) {
      const u=single(facts,expr)
      assert.equal(u.subject.effectBound,'may-call')
      assert.deepEqual(u.evidence.flow.effects,[{kind,method,target}])
    }
    const call=single(facts,"this.table.get('run')()")
    assert.deepEqual(call.evidence.flow.targets,[id('task')])
    assert.equal(call.evidence.flow.role,'invoke')
    assert(!facts.calls.some(c=>c.to===id('task')))
    assert.deepEqual(facts.accesses,[])
    const result=await run('effects',{start:id('put@1'),binding:targets[1],view:'possible'})
    assert.deepEqual(result.items.map(i=>i.kind),['write'])
    assert.equal(result.counts.confirmed,0)
  }))

test('a class name or method name without an intact native receiver supplies no capability',()=>{
  const {flow} = analyze(`
    class Custom { set(k,v){} get(k){} }
    class View {
      table=new Map()
      custom=new Custom()
      typed:Map<string,unknown>
      reset=[]
      list=[]
      run(k,v,other){
        const alias=this.table
        Object.defineProperty(alias,'get',desc)
        this.table.get(k)
        this.table.set(k)
        this.custom.set(k,v)
        this.typed.set(k,v)
        this.reset=other
        this.reset.push(v)
        this.list.push(v)
      }
    }
    Array.prototype.push = replace
    function make(Map) { class Local { data=new Map(); run(){this.data.get(0)} } }`)
  assert.deepEqual(flow.filter(row=>row.method || row.value.requiresMethod),[])
})

test('adapter dispatch follows just the constructed lexical class and stays separate from static calls',()=>{
  const source=`
    import {unlinkSync} from 'node:fs'
    class Primary { send(file){unlinkSync(file)} }
    class Secondary { send(file){} }
    class Job {
      path=''
      constructor(){this.worker=new Primary()}
      run(){const worker=this.worker; worker.send(this.path)}
    }`
  return scenario(source,async(facts,run,put)=>{
    const dispatch=single(facts,'worker.send(this.path)')
    assert.equal(dispatch.evidence.flow.role,'invoke')
    assert.deepEqual(dispatch.evidence.flow.targets,[id('send@1')])
    assert.equal(dispatch.evidence.candidateSetClosed,false)
    assert.deepEqual(single(facts,'unlinkSync(file)').evidence.flow.targets,[id('Job.path::file')])
    assert(!facts.calls.some(c=>c.to.startsWith(id('send@'))))
    put({[file]:source.replace('new Primary()','new Secondary()')})
    const update=await run('sync')
    const next=(await run('facts')).facts
    assert.deepEqual(single(next,'worker.send(this.path)').evidence.flow.targets,[id('send@2')])
    assert.deepEqual(single(next,'unlinkSync(file)').evidence.flow.targets,[])
    assert.equal(update.factsSha,(await run('sync',{full:true})).factsSha)
  })
})

test('shadowed constructors, replaced delegates and ambiguous methods never borrow a matching name',()=>{
  const {flow} = analyze(`
    class Engine { act(){} }
    class Ambiguous { act(){} act(){} }
    class Shadow {constructor(Engine){this.worker=new Engine()} run(){this.worker.act()}}
    class Other {constructor(){this.worker=new Engine()} run(o){this.worker=o;this.worker.act()}}
    class Changed {worker=new Engine(); run(o){const w=this.worker; w.act=o; this.worker.act()}}
    class Unknown {worker=new Ambiguous(); run(){this.worker.act()}}
    class Unbound {run(worker){worker.act()}} `)
  assert.deepEqual(flow.filter(r=>r.kind==='invoke'),[])
})

test('only closures capturing a concrete native container acquire an open lexical state',()=>
  scenario(`
    function mark(record){record.seen=true}
    function make(){
      const scratch=[]
      scratch.push(42)
      const cache=new Map(), rows=[], dict={}
      const alias=rows
      function put(key,value){cache.set(key,value); alias.push(value); dict[key]=value}
      function read(key){mark(cache.get(key)); mark(rows[key]); mark(dict[key])}
      function unrelated(cache){cache.clear()}
      return {put,read,unrelated}
    }
    function other(Map){
      const cache=new Map()
      return ()=>cache.clear()
    }
    function rebound(){
      const queue=[]
      queue=other
      return ()=>queue.pop()
    }`,async(facts,run)=>{
    const targets=['cache','dict','rows'].map(name=>id('make.'+name))
    assert.deepEqual(facts.symbols.filter(s=>s.slot).map(s=>s.id).sort(),targets)
    assert.deepEqual(single(facts,'record.seen=true').evidence.flow.targets,targets)
    for (const u of facts.uncertainties.filter(u=>u.reason.expression==='cache.clear()'))
      assert.equal(u.evidence.flow,undefined)
    assert.deepEqual(facts.accesses,[])
    const result=await run('effects',{start:id('put@1'),view:'possible'})
    assert.deepEqual(result.items.map(i=>i.binding).sort(),targets)
    assert.equal(result.counts.confirmed,0)
  }))

test('a forwarded receiver method needs both the supplied protocol and an intact parameter',()=>
  scenario(`
    function update(items){items.push(1)}
    function changed(items){items=other; items.push(2)}
    function replaced(items){const second=items; second.push=replacement; items.push(3)}
    function nested(items){items.push(4)}
    class Group {
      rows=[]
      table=new Map()
      run(){
        update(this.rows)
        update(this.table)
        changed(this.rows)
        replaced(this.rows)
        nested(this.rows[0])
      }
    }`,facts=>{
    assert.deepEqual(single(facts,'items.push(1)').evidence.flow.effects,
      [{method:'push',kind:'write',target:id('Group.rows')}])
    assert.equal(single(facts,'items.push(2)').evidence.flow,undefined)
    assert.equal(single(facts,'items.push(3)').evidence.flow.effects,undefined)
    assert.equal(single(facts,'items.push(4)').evidence.flow?.effects,undefined)
  }))

test('pushing a callback supplies a possible indexed value without executing it',()=>
  scenario(`
    function handler(){}
    class Queue {
      pending=[]
      register(){this.pending.push(handler)}
      run(){this.pending.at(0)(); this.pending[1]()}
    }`,facts=>{
    for (const expr of ['this.pending.at(0)()','this.pending[1]()']) {
      const u=single(facts,expr)
      assert.deepEqual(u.evidence.flow.targets,[id('handler')])
      assert.equal(u.evidence.flow.role,'invoke')
      assert.deepEqual(u.evidence.flow.steps.map(s=>[s.kind,s.selected]),[['store',false]])
    }
    assert.equal(single(facts,'this.pending.push(handler)').evidence.flow.role,'receiver')
    assert.equal(facts.functionInputs.filter(i=>i.target===id('handler')).length,1)
    assert(!facts.calls.some(c=>c.to===id('handler')))
  }))
