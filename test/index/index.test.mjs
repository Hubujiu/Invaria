import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import { join } from 'node:path'
import { fixture, run as processRun } from '../helpers.mjs'
import { run } from '../../src/index/store.mjs'
import { parse } from '../../src/index/parse.mjs'
import { hash } from '../../src/util.mjs'

function workspace(t,files) {
  const {root,put,call,git} = fixture(t,files)
  const cache = fixture(t).root
  let head
  const sync = async args => head = await run('sync',{root,cache,...args})
  const read = (command,args) => run(command,{cache,g:head.g,snapshot:head.snapshot,...args})
  const find = async name => (await read('find',{name,details:true})).items
  return {root,cache,put,call,git,sync,read,find}
}

const file = 'src/x.ts'
const ts = 'export function f(x: string) { return x }'
const py = 'src/y.py'

test('one-based UTF-16, exclusive end, original UTF-8 bytes, exact slices and unchanged context', async t=>{
  const prefix = '/*😀*/ '
  const source = 'function 计(x: string) {\r\n\treturn "😀" + x\r}'
  const w = workspace(t,{[file]:prefix+source+'\n\n',[py]:'@wrap\ndef foo(x):\r\n    return "a#b"  # ordinary'})
  const first = await w.sync()
  assert.deepEqual([first.g,first.files,first.parsed,first.symbols],[1,2,2,2])
  const [s] = await w.find('计')
  assert.deepEqual(s.span,[1,prefix.length+1,3,2])
  assert.deepEqual(s.nameSpan,[1,17,1,18])
  const head = 'function 计(x: string) '
  assert.deepEqual(s.bytes,[prefix,prefix+head,prefix+source].map(v=>Buffer.byteLength(v)))
  for (const [part,expected] of [['signature',head],['body',source.slice(head.length)],['full',source]]) {
    const {items} = await w.read('slice',{id:s.id,source:part})
    assert.equal(items[0].source,expected)
  }
  const [foo] = await w.find('foo')
  assert.equal((await w.read('slice',{id:foo.id})).items[0].source,'def foo(x):\r\n    return "a#b"')
  const ranges = [file+':1-3',file+':2:10-11',py+':3']
  const expected = w.call('context',{ranges})
  w.put(file,'export const x = 2')
  assert.equal(JSON.stringify(await w.read('context',{ranges})),JSON.stringify(expected)) // CLI wire format
  await assert.rejects(w.read('context',{ranges:[file+':2:10-10']}),{code:'INVALID_CITATION'})
  await w.sync()
  await assert.rejects(w.read('context',{ranges,snapshot:first.snapshot,g:undefined}),{code:'STALE_SNAPSHOT'})
  await assert.rejects(w.read('slice',{id:s.id}),{code:'INVALID_CITATION'})
})

test('anchors stay lexical, preserve repeated calls and round-trip through cursor pages', async t=>{
  const w = workspace(t,{
    [file]:"import { x as y } from './a'\nexport class C extends B implements I { f(n:number) { if(n) y.a(n); y.a(n) } }",
    [py]:'from a import x as y\n@tag\nclass C(B):\n    def f(self,n):\n        if n: y.a(n)\n        y.a(n)'
  })
  await w.sync()
  for (const name of [file,py]) {
    const all = (await w.read('anchors',{file:name,limit:50})).items
    const paged = []
    let offset = 0
    do {
      const page = await w.read('anchors',{file:name,limit:2,offset})
      paged.push(...page.items)
      offset = page.nextOffset
    } while (offset !== undefined)
    assert.deepEqual(paged,all)
    const roles = all.map(a=>a[0])
    for (const role of ['import','extends','parameters','branch','call','member','arguments',
      ...(name === file ? ['export','implements'] : ['decorator'])]) assert(roles.includes(role),role)
    assert.equal(roles.filter(r=>r === 'call').length,2)
    assert.equal(new Set(all.map(a=>a.join())).size,all.length)
  }
  const {items,nextOffset} = await w.read('find',{name:'f',limit:1})
  assert.deepEqual([items[0].owner,nextOffset],[['C'],1])
  assert.equal((await w.read('find',{name:'f',offset:1})).items[0].file,py)
  assert.equal((await w.find('F')).length,0)
  await assert.rejects(w.read('anchors',{file:'not-here'}),{code:'INVALID_CITATION'})
})

test('no conflation of overloads, duplicate declarations or equal names in distinct owners',async t=>{
  const w = workspace(t,{[file]:'function f(a:string):void; function f(a:number):void; function f(a:any){}',
    [py]:'class A:\n    def f(self): pass\nclass B:\n    def f(self): pass\ndef g(): pass\ndef g(): pass'})
  await w.sync()
  const rows = await w.find('f')
  assert.equal(rows.length,5)
  assert.equal(new Set(rows.map(s=>s.id)).size,5)
  const [method] = (await w.read('find',{name:'f',owner:'A',details:true})).items
  assert.equal(method.id,rows[3].id)
  w.put(file,'function f(a:number):void; function f(a:string):void; function f(a:any){return a}')
  await w.sync()
  const updated = await w.find('f')
  assert.deepEqual(updated.map(r=>r.id),[rows[1],rows[0],...rows.slice(2)].map(r=>r.id))
  assert.equal((await w.read('slice',{id:rows[0].id})).items[0].source,'function f(a:string):void;')
  for (const s of await w.find('g')) {
    assert(s.ambiguous && s.group && !s.id)
    await assert.rejects(w.read('slice',{id:s.group}),{code:'INVALID_CITATION'})
  }
})

test('batched names preserve every result and its order across page boundaries',async t=>{
  const w = workspace(t,{[file]:'class C { f(){} g(){} }\nfunction f(){}',[py]:'def g(): pass\ndef f(): pass'})
  await w.sync()
  const names = ['g','missing','f'], items = []
  let offset = 0
  do {
    const page = await w.read('find',{names,offset,limit:2})
    items.push(...page.items)
    offset = page.nextOffset
  } while (offset !== undefined)
  assert.deepEqual(items.map(r=>r.name),['f','g','f','g','f'])
  for (const name of names) {
    const rows = items.filter(r=>r.name === name).map(({name,...rest})=>rest)
    assert.deepEqual(rows,(await w.read('find',{name})).items)
  }
  const methods = await w.read('find',{names,owner:'C',source:'body'})
  assert.deepEqual(methods.items.map(s=>[s.name,s.source]),[['f','{}'],['g','{}']])
})

test('gaps are explicit and syntax loss revokes old rows without fabricating edges', async t=>{
  const dense = ';'.repeat(50001)
  assert.equal((await parse(file,{text:dense,bytes:dense.length,sha:hash(dense)})).issue,'size')
  const w = workspace(t,{[file]:ts,'src/unknown.go':'package fixture','src/b.py':Buffer.from([255]),
    'src/large.ts':' '.repeat(1024*1024+1),'src/deep.ts':'('.repeat(270)+'x'+')'.repeat(270)})
  const first = await w.sync()
  assert.deepEqual(first.gaps,{unsupported:1,binary:1,size:1,depth:1})
  const [before] = await w.find('f')
  w.put(file,'function f(')
  const next = await w.sync()
  assert.equal(next.gaps.syntax,1)
  assert.equal((await w.find('f')).length,0)
  assert.equal((await w.read('anchors',{file})).issue,'syntax')
  const keys = (await w.read('changes',{since:1})).items.map(r=>r.key)
  assert(keys.includes('coverage') && keys.includes('body:'+before.id))
  await assert.rejects(w.read('context',{ranges:['src/b.py:1']}),{code:'INVALID_CITATION'})
  assert.equal((await w.read('context',{ranges:[file+':1']})).items[0].source,'function f(')
  w.put(file,'const str = "' + 'a'.repeat(33000) + '"')
  await w.sync()
  await assert.rejects(w.read('find',{name:'str',source:'full'}),{code:'CONTEXT_LIMIT'})
  assert.equal((await w.read('find',{name:'str',source:'body'})).items[0].source,null)
})

test('unexpected extraction errors abort the transaction and do not turn into syntax gaps',async t=>{
  const w = workspace(t,{[file]:ts})
  await w.sync({g:0})
  w.put(file,'function interrupted(){}')
  const measure = Buffer.byteLength
  const hook = t.mock.method(Buffer,'byteLength',(value,...args)=>{
    if (value === 'function interrupted()') throw Error('broken extractor')
    return measure(value,...args)
  })
  await assert.rejects(w.sync(),/broken extractor/)
  hook.mock.restore()
  assert.equal((await w.find('f')).length,1)
  assert.equal((await w.sync({g:1})).g,2)
})

test('syntax keys handle trivia, significant whitespace, compiler directives, decorators and peer declarations',async()=>{
  const syntax = async (source,name='f',path=file)=>{
    const result = await parse(path,{text:source,sha:hash(source),bytes:Buffer.byteLength(source)})
    assert(!result.issue)
    return result.symbols.find(s=>s.name === name).syntax
  }
  assert.equal(await syntax(ts),await syntax('// note\r\n'+ts.replace('return','/* before */ return  ')))
  const base = 'function f(){return x}'
  for (const sep of ['\n','\u2028','/*\n*/']) assert.notEqual(await syntax(base),await syntax(base.replace(' x',sep+'x')))
  assert.notEqual(await syntax(base),await syntax('function f(){\n// @ts-ignore\nreturn x}'))
  assert.equal(await syntax('export const a=1,f=()=>3'),await syntax('export const a=2,f=()=>3'))
  assert.notEqual(await syntax('class C { @a f(){} }'),await syntax('class C { @b f(){} }'))
  const python = s=>syntax(s,'f',py)
  const def = '@a\ndef f(n):\n    if n:\n        g()\n    h()'
  assert.equal(await python(def),await python(def.replaceAll('\n','\r\n')+' # shifted'))
  assert.notEqual(await python(def),await python(def.replace('    h','        h')))
  assert.notEqual(await python(def),await python(def.replace('@a','@b')))
  for (const [path,comment] of [[file,'// note'],[py,'# note']]) {
    assert.equal((await parse(path,{text:''})).syntax,(await parse(path,{text:comment})).syntax)
  }
  const multiline = 'def f():\n    return """a\nb"""'
  assert.equal(await python(multiline),await python(multiline.replaceAll('\n','\r\n')))
})

test('dependency keys distinguish body from signature, retain tombstones and reject stale generations',async t=>{
  const w = workspace(t,{[file]:ts})
  const original = await w.sync()
  const [fn] = await w.find('f')
  assert.equal((await w.sync()).parsed,0)
  assert.equal((await w.sync({full:true})).g,1)
  w.put(file,'// moved\r\n'+ts)
  const moved = await w.sync()
  assert.deepEqual([moved.invalidated,(await w.find('f'))[0].id],[0,fn.id])
  w.put(file,ts.replace('return x','return x.trim()'))
  await w.sync()
  const keys = async since=>(await w.read('changes',{since,limit:50})).items.map(r=>r.key)
  assert.deepEqual(await keys(1),['body:'+fn.id,'file:'+file])
  w.put(file,ts)
  const restored = await w.sync()
  assert.equal(restored.snapshot,original.snapshot)
  assert.deepEqual(await keys(1),['body:'+fn.id,'file:'+file])
  await assert.rejects(w.sync({g:original.g}),{code:'GENERATION_CHANGED'})
  await assert.rejects(w.read('find',{name:'f',g:original.g}),{code:'GENERATION_CHANGED'})
  await assert.rejects(w.read('changes',{since:100}),{code:'GENERATION_CHANGED'})
  w.put(file,ts.replace('string','number'))
  const sig = await w.sync()
  assert((await keys(restored.g)).includes('signature:'+fn.id))
  w.put(py,'def f(x): return x')
  const add = await w.sync()
  assert((await keys(sig.g)).includes('name:f'))
  fs.unlinkSync(join(w.root,py))
  const remove = await w.sync()
  assert.equal(remove.removed,1)
  assert((await keys(add.g)).includes('name:f'))
  const profile = await w.sync({profile:'release'})
  assert.deepEqual([profile.parsed,await keys(remove.g)],[0,['profile']])
  fs.unlinkSync(join(w.root,file))
  assert.equal((await w.sync({profile:'release'})).files,0)
  assert.equal((await w.find('f')).length,0)
})

test('synthetic dependency matrix has no missed or spurious invalidations',async t=>{
  const ids = Array.from({length:128},(_,i)=>i)
  const source = ids.map(i=>'export function f'+i+'(n:number){return n}').join('\n')
  const other = 'src/other.ts'
  const w = workspace(t,{[file]:source,[other]:'const unrelated=1'})
  let prior = await w.sync()
  const names = []
  for (const i of ids) names.push((await w.find('f'+i))[0].id)
  // Each record reads one body, its successor's signature and a potentially absent name.
  const dependencies = ids.map(i=>['profile','body:'+names[i],'signature:'+names[(i+1)%ids.length],'name:alt'+i])
  let expected = 0, retained = 0
  async function step(label,affected,profile) {
    const next = await w.sync({profile})
    const keys = new Set()
    let offset = 0
    do {
      const page = await w.read('changes',{since:prior.g,offset,limit:5})
      for (const {key,g} of page.items) {
        assert.equal(g,next.g)
        keys.add(key)
      }
      offset = page.nextOffset
    } while (offset !== undefined)
    assert.equal(keys.size,next.invalidated)
    assert.deepEqual(ids.filter(i=>dependencies[i].some(k=>keys.has(k))),affected,label)
    expected += affected.length
    retained += ids.length-affected.length
    prior = next
  }
  w.put(file,'// note\r\n'+source.replaceAll('\n','\r\n').replaceAll('return ','return  '))
  await step('trivia',[])
  w.put(other,'const unrelated=2')
  await step('other file',[])
  w.put(file,source.replace('return n','return n+1'))
  await step('body',[0])
  w.put(file,source.replace('n:number','n:string'))
  await step('changed signature',[0,127])
  w.put(file,source)
  await step('restored signature',[0,127])
  w.put(py,'def alt9(): pass')
  await step('new candidate',[9])
  fs.unlinkSync(join(w.root,py))
  await step('lost candidate',[9])
  w.put(file,'function f(')
  await step('lost parse',ids)
  w.put(file,source)
  await step('recovered',ids)
  await step('policy or variant',ids,'release')
  await step('same profile',[],'release')
  t.diagnostic(JSON.stringify({synthetic:true,expected,retained,misses:0,extras:0}))
})

test('pins local Git objects, rejects accidental changes of project, mode, filters or scopes',async t=>{
  const w = workspace(t,{[file]:ts})
  w.git('init','-q')
  w.git('add','src')
  w.git('commit','-qm','init')
  const a = await w.sync({ref:'HEAD'})
  w.put(file,'invalid!')
  assert.equal((await w.sync({ref:a.revision})).g,a.g)
  for (const args of [{},{ref:'HEAD',include:'**/*.ts'},{ref:'HEAD',src:file}]) {
    await assert.rejects(w.sync(args),{code:'SCOPE_CHANGED'})
  }
  await assert.rejects(w.sync({root:fixture(t,{[file]:ts}).root}),{code:'SCOPE_CHANGED'})
  assert.equal((await w.find('f')).length,1)
})

test('legacy index remains bounded and the default CLI exposes sync',t=>{
  const {root,cache} = workspace(t,{[file]:ts})
  const cli = (args,status=0)=>{
    const p = processRun(['src/index/cli.mjs',...args])
    assert.equal(p.status,status,p.stderr)
    assert.equal(p.stdout.trim().split('\n').length,1)
    return JSON.parse(p.stdout)
  }
  assert(JSON.parse(processRun(['src/cli.mjs','--describe']).stdout).some(t=>t.name==='sync'))
  const whole = processRun(['src/cli.mjs','sync','--root',root,'--state',fixture(t).root])
  assert.equal(whole.status,0,whole.stderr)
  assert.equal(JSON.parse(whole.stdout).parsed,1)
  assert.match(processRun(['src/index/cli.mjs','--help']).stdout,/--snapshot/)
  assert.equal(Object.keys(cli(['--describe']).commands).length,6)
  const dir = ['--cache',cache]
  const {snapshot} = cli(['sync','--root',root,...dir])
  const flags = [...dir,'--snapshot',snapshot]
  const {items:[fn]} = cli(['find','f','--details',...flags])
  assert.equal(cli(['find','f','other',...flags]).items[0].name,'f')
  assert.deepEqual(cli(['find','f','--owner','Absent',...flags]).items,[])
  assert.equal(cli(['slice',fn.id,'--source','body',...flags]).items[0].source,'{ return x }')
  assert.equal(cli(['context',file+':1',...flags]).items[0].source,ts)
  assert(cli(['anchors',file,...flags]).items.length)
  assert.deepEqual(cli(['changes','--g','1','--since','1',...flags]).items,[])
  for (const bad of [['find','f','--limit','0'],['find','f','--limit','51'],['find','f','--offset','-1'],
    ['find','f','--source','unknown'],['context',...Array(21).fill(file+':1')],['changes','--since','1'],
    ['bad'],['find','f','f'],['find',...Array.from({length:21},(_,i)=>'f'+i)],
    ['sync','--full','--full'],['find','f','--details','--details']]) assert(cli([...bad,...flags],2).error)
  assert.equal(cli(['find','f',...dir],2).error.code,'INVALID_INPUT')
  assert.equal(cli(['find','f',...dir,'--snapshot','wrong'],1).error.code,'STALE_SNAPSHOT')
})
