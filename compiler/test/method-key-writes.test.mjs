import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {normalize,sourceIndex} from '../core/facts.mjs'
import {parse} from '../plugins/builtin/languages/ecmascript/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const box='src/box.ts', keys='src/keys.ts', patch='src/patch.ts', leaf='src/leaf.ts', helper='src/helper.ts'
const id=name=>box+'#'+name
const source=`import {choices} from './barrel'
const state=new Map()
function commit(){state.clear()}
export class Box {
 constructor(){for(const key of choices)Object.defineProperty(this,key,{value:this[key].bind(this)})}
 change(fn){fn()}
 run(){this.change(commit)}
}
export class Plain {
 perform(){state.clear()}
 step(){this.perform()}
}`
const named="import {names} from './keys';"
const rationale='Checked this declaration and the source of its method names.'
function scenario(changes,check) {
  const files={[box]:source,[keys]:"export const names=['change']",[patch]:'',[leaf]:'',[helper]:'',
    'src/barrel.ts':"export {names as choices} from './keys'",...changes}
  return ()=>fixture(files,async(root,put)=>{
    const ask=(name,args={})=>pool.run(()=>bus.dispatch(name,args,{root,actor:'human'}))
    const writes=async name=>(await ask('effects',{start:id(name),view:'confirmed',kind:'write'})).items.map(i=>i.binding)
    const sync=async(changes={})=>{
      put(changes)
      const {stale,factsSha}=await ask('sync')
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      const {model}=await ask('model')
      assert.equal((await ask('sync',{full:true})).factsSha,factsSha)
      assert.deepEqual((await ask('model')).model,model)
      const find=expr=>facts.uncertainties.find(u=>u.reason.expression===expr)
      const rows=[find('this.change(commit)'),find('fn()')]
      assert.deepEqual(rows.map(u=>u.evidence.flow.targets),[[id('change@1')],[id('commit')]])
      assert(rows.every(u=>!u.evidence.candidateSetClosed))
      assert(!facts.calls.some(c=>c.to===id('change@1')))
      return {facts,model,stale,factsSha,rows,plain:find('this.perform()')}
    }
    const initial=await sync(), ids=initial.rows.map(u=>u.id).sort()
    const approve=async(...rows)=>{
      for (const row of rows) await ask('uncertainty resolve',{id:row.id,to:row.evidence.flow.targets[0],rationale})
    }
    await approve(initial.plain,...initial.rows)
    const confirm=async(changes,expires)=>{
      const result=await sync(changes)
      assert.deepEqual(result.stale.sort(),expires?ids:[],JSON.stringify(changes))
      assert.deepEqual(await writes('step@1'),[id('state')])
      assert.deepEqual(await writes('run@1'),expires?[]:[id('state')])
      if (expires) {
        const restore=await sync(files)
        assert.equal(restore.factsSha,initial.factsSha)
        for (const id of ids) assert.equal(restore.model.uncertainties.find(u=>u.id===id).status,'stale')
        await approve(...restore.rows)
      }
    }
    await check(confirm,files)
  })
}

for(const decl of ['let','const']) test(decl+' method names react to lexical writes through aliases and re-exports',
  scenario({[keys]:'export '+decl+" names=['change'];"},async(confirm,files)=>{
    for (const statement of [
      "const other=['change'];other[0]='run'","function edit(names){names[0]='run'};edit(['x'])",
      "names.slice(0);names.includes('run')","names.unknown('run')","names.get('run')"
    ]) await confirm({[patch]:named+statement},false)
    for (const edit of [
      {[keys]:files[keys]+"names[0]='run'"},
      {[patch]:named+"const alias=names;alias[0]='run'"},
      {[patch]:named+"Object.defineProperty(names,0,{value:'run'})"},
      {[patch]:named+"names.push('run')"},
      {[patch]:"import * as ns from './barrel';const alias=ns.choices;alias.splice(0,1)"},
      ...(decl==='let'?[{[keys]:files[keys]+"names=['run']"}]:[])
    ]) await confirm(edit,true)
  }))

test('only the formal receiving the affected key set contributes a forwarded write',scenario({},async confirm=>{
  const relay=named+"import {edit} from './helper';const other=['x'];function relay(a,b){edit(b,a)};"
  const write="export function edit(ignore,list){list.push('run')}"
  const read="export function edit(ignore,list){list.includes('run')}"
  await confirm({[helper]:write,[patch]:relay+'relay(other,names)'},false)
  await confirm({[helper]:read,[patch]:relay+'relay(names,other)'},false)
  await confirm({[helper]:write,[patch]:relay+'relay(names,other)'},true)
  await confirm({[helper]:write.replace("list.push('run')","list[0]='run'"),[patch]:relay+'relay(names,other)'},true)
}))

const imported=named+"import {operation} from './leaf';"
const edit="names[0]=operation; names[0]='run';"
test('preserve comments and independent edits, but expire on assignment order or an imported value change',
  scenario({[patch]:imported+edit,[leaf]:"export const operation='change'"},async confirm=>{
    await confirm({[patch]:imported+"const other=[0];other[0]=1; names[0] = /* source */ operation;\n names[0]='run';"},false)
    await confirm({[patch]:imported+"names[0]='run';names[0]=operation;"},true)
    await confirm({[leaf]:"export const operation='other'"},true)
  }))

for (const writer of ['names[0]=next','function inner(){names[0]=next} inner()',
  "['x'].forEach(()=>{names.push(next)})"]) {
  const body=imported+"export function edit(){const unused=0;const source=operation;let next='initial';"+
    "if(source)next='change';"+writer+"}"
  test('only local declarations and assignments feeding the writer affect approvals for '+writer,
    scenario({[patch]:body,[leaf]:"export const operation='change'"},async confirm=>{
      await confirm({[patch]:body.replace('unused=0','unused=1').replace('source=operation','source= /* key */ operation')},false)
      await confirm({[patch]:body.replace('initial','alternate')},true)
      await confirm({[patch]:body.replace("next='change'","next='run'")},true)
      await confirm({[leaf]:"export const operation='other'"},true)
    }))
}

test('capture records require an enclosing lexical owner and that owner’s dependencies',()=>{
  const files={[keys]:"export const input='change';export const names=['change'];\n"+
    "export function outer(){const alias=input;\n function inner(){names[0]=alias}inner()}\n"+
    "export function separate(){return input}"}
  const ir=parse({files,paths:[keys],virtualStubs:{},options:{}}).byFile[keys]
  const index=sourceIndex(files), symbols=new Map(ir.symbols.map(s=>[s.id,s]))
  const [site]=ir.syntax.bindingWrites.sites
  const [capture]=site.captures
  assert.deepEqual(capture,{from:keys+'#outer',inputs:[keys+'#input']})
  const check=captures=>normalize({id:'lang-demo',manifest:{kind:'language'}},
    structuredClone({...ir,syntax:{...ir.syntax,bindingWrites:{sites:[{...site,captures}]}}}),index,symbols,'test')
  check([capture])
  for(const invalid of [[],[capture,capture],[{...capture,from:keys+'#separate'}],
    [{from:site.from}],[{...capture,inputs:[site.target]}],[{...capture,inputs:[]}],
    [capture,{from:capture.from}],Array.from({length:33},(_,i)=>({from:String(i)}))])
    assert.throws(()=>check(invalid),{code:'PLUGIN_CONTRACT'})
})

test('binding write records only name available bindings and lexical inputs',()=>{
  const files={[keys]:"export let names=['x'];names[0]='y'; export function edit(p){p.push('z')}"}
  const ir=parse({files,paths:[keys],virtualStubs:{},options:{}}).byFile[keys]
  const index=sourceIndex(files), symbols=new Map(ir.symbols.map(s=>[s.id,s]))
  const check=bindingWrites=>normalize({id:'lang-demo',manifest:{kind:'language'}},
    structuredClone({...ir,syntax:{...ir.syntax,bindingWrites}}),index,symbols,'test')
  const {sites,possible}=ir.syntax.bindingWrites
  check({sites,possible})
  const local=sites.find(s=>s.index===undefined), parameter=sites.find(s=>s.index===0)
  assert.equal(local.target,keys+'#names')
  assert.equal(parameter.target,keys+'#edit')
  assert(possible[local.target].includes('push'))
  for(const invalid of [
    {sites:[{...local,from:'absent.ts#<module>'}]},{sites:[{...local,target:parameter.target}]},
    {sites:[{...local,index:0}]},{sites:[{...parameter,target:local.target}]},
    {sites:[{...local,inputs:['other.ts#input']}]},{sites:[{...local,digest:'changed'}]},
    {sites:[{...local,inputs:Array.from({length:65},(_,i)=>String(i))}]},
    {possible:{[parameter.target]:['push']}},{possible:{[local.target]:['push','push']}},{}
  ]) assert.throws(()=>check(invalid),{code:'PLUGIN_CONTRACT'})
})

test('export assignments, function aliases and self-imports require a writable local identity',()=>{
  const factory="exports.build=()=>true; const invoke=()=>0;const alias=invoke;alias.memo=1;"+
    "Object.assign(invoke,{flag:true}); const names=[];names.push('x');function change(p){p.push('y')}"
  const files={'src/create.js':factory,'src/other.cjs':factory,
    'src/cycle.ts':"export const names=[];import * as own from './cycle';own.names.push('x');own.missing.push('y')"}
  const units=parse({files,paths:Object.keys(files),virtualStubs:{},options:{}}).byFile
  for (const [file,ir] of Object.entries(units)) {
    const symbols=new Map(ir.symbols.map(s=>[s.id,s]))
    const check=unit=>normalize({id:'lang-demo',manifest:{kind:'language'}},structuredClone(unit),
      sourceIndex(files),symbols,'test')
    check(ir)
    const {sites}=ir.syntax.bindingWrites
    const named=[[file+'#names',undefined]]
    if (!file.endsWith('.ts')) named.push([file+'#change',0])
    assert.deepEqual(sites.map(s=>[s.target,s.index]),named)
    // A forged direct write to a function (or a missing self-import)
    // still fails normalization, even with a lexical dependency on it.
    sites[0].target=file+(file.endsWith('.ts')?'#missing':'#invoke')
    assert.throws(()=>check(ir),{code:'PLUGIN_CONTRACT'})
  }
})
