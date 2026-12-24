import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fixture, market } from './helpers.mjs'
import { invoke } from '../src/tools.mjs'
import { hash } from '../src/util.mjs'

test('repeated reads are stateless, scopes sort deterministically and source stays data', t => {
  const source = "throw Error('do not execute') // search me"
  const {root,call} = fixture(t, {
    'lib/工具 my file.v2':source, 'src/a':source, 'src/.git/config':'private',
    'src/.invaria/state.sqlite':'private', 'src/node_modules/test':'private',
    'src/.env.local':'private', 'src/binary':Buffer.from([0,1]), 'src/bad':Buffer.from([0xff]),
    'invaria.json':'{malformed', 'src/__proto__':'data'
  })
  const scope = {src:'src,lib,invaria.json'}
  const data = call('files',{...scope,hashes:true})
  assert.deepEqual(data.items.map(x=>x.file),['invaria.json','lib/工具 my file.v2','src/__proto__','src/a','src/bad','src/binary'])
  assert.equal(data.items[1].sha256,hash(source))
  assert.equal(data.binary,2)
  assert.deepEqual(call('files',{src:'lib,invaria.json,src',hashes:true}),data)
  assert.equal(call('search',{...scope,query:'private'}).total,0)
  assert.equal(call('read',{...scope,file:'invaria.json'}).source,'{malformed')
  assert.equal(call('search',{...scope,query:'search',path:'lib'}).total,1)
  assert.equal(call('search',{...scope,query:'search',path:'li'}).total,0)
  assert.equal(call('read',{file:'src/__proto__'}).source,'data')
  assert.ok(!fs.existsSync(path.join(root,'.invaria')))
  for (const file of ['src/bad','src/binary','../test','lib/工具 my file.v2']) {
    assert.throws(()=>call('read',{file}),{code:'INVALID_CITATION'})
  }
})

test('literal search handles CR, LF, Unicode columns, metacharacters and pagination', t => {
  const {call} = fixture(t, {'src/a':'😀 A.a A.a\r\nabc\ra.A\n[.*]\n', 'src/b':'a.a'})
  const result = call('search',{query:'A.a',limit:1})
  assert.equal(result.total,3)
  assert.deepEqual(result.items,[{file:'src/a',line:1,column:4,source:'😀 A.a A.a'}])
  const tail = call('search',{query:'a.a',locations:true,offset:result.nextOffset,snapshot:result.snapshot})
  assert.deepEqual(tail.items,[{file:'src/a',line:3,column:1},{file:'src/b',line:1,column:1}])
  assert.ok(!('nextOffset' in tail))
  assert.equal(call('search',{query:'A.a',sensitive:true}).total,1)
  assert.equal(call('search',{query:'[.*]'}).total,1)
  assert.equal(call('search',{query:'a.a',offset:10}).items.length,0)
  assert.throws(()=>call('search',{query:'a\na'}),{code:'INVALID_INPUT'})
})

test('read and context agree for sparse index boundaries and mixed line endings', t => {
  const rows = Array.from({length:385},(_,i)=>'row '+(i+1)+['\r','\n','\r\n'][i%3])
  const {call} = fixture(t, {'src/f':rows.join('')})
  for (const line of [1,127,128,129,254,255,256,257,384,385]) {
    const read = call('read',{file:'src/f',line,lines:3})
    assert.equal(read.source,rows.slice(line-1,line+2).join('').trimEnd())
    assert.equal(call('context',{ranges:[read.cite]}).items[0].source,read.source)
  }
  assert.throws(()=>call('read',{file:'src/f',line:386}),{code:'INVALID_CITATION'})
  assert.throws(()=>call('context',{ranges:['src/f:1-241']}),{code:'CONTEXT_LIMIT'})
})

test('report validation binds every claim to this exact scope, never validates semantics', t => {
  const {call,put} = fixture(t, {'src/a':'line\n\nonward\n','src/b':'untouched'})
  const {snapshot} = call('files')
  const claim = {layer:'L2',text:'An interpretation',evidence:['src/a:1']}
  const report = {question:'Q',claims:[claim,{...claim,layer:'L3'}],unknowns:['No runtime data'],snapshot}
  const result = call('verify',report)
  assert.equal(result.citations,1)
  assert.equal(result.semantics,'unchecked')
  assert.equal(call('verify',{...report,claims:[]}).citations,0)
  for (const bad of [
    {claims:[],unknowns:[]}, {approved:true}, {claims:[{...claim,text:' '}]},
    {claims:[{...claim,layer:'L4'}]}, {claims:[{...claim,evidence:[]}]}, {claims:[{...claim,verdict:'pass'}]}
  ]) assert.throws(()=>call('verify',{...report,...bad}),{code:'INVALID_INPUT'})
  for (const range of ['src/a:0','src/a:2','src/a:2-1','src/a:2-4','src/a:NaN','src/a:3-','../a:1','src/missing:1']) {
    assert.throws(()=>call('verify',{...report,claims:[{...claim,evidence:[range]}]}),{code:'INVALID_CITATION'})
  }
  assert.throws(()=>call('verify',{...report,src:'src/a'}),{code:'STALE_SNAPSHOT'})
  put('src/b','changed an uncited dependency')
  assert.throws(()=>call('verify',report),{code:'STALE_SNAPSHOT'})
  assert.throws(()=>call('search',{snapshot,query:'changed'}),{code:'STALE_SNAPSHOT'})
})

test('Git comparison uses raw blobs and does not change the working tree', t => {
  const {root,put,git,call} = fixture(t, {'src/sub/a file':'original\r\nbefore\n','src/drop':'gone','src/empty':''})
  git('init','-q')
  git('add','.')
  git('commit','-qm','base')
  const base = git('rev-parse','HEAD')
  put('src/sub/a file','original\r\nafter\n')
  put('src/add','new')
  fs.unlinkSync(path.join(root,'src/drop'))
  const result = call('diff',{base})
  assert.deepEqual(result.items,[
    {file:'src/add',change:'added',after:'src/add:1'},{file:'src/drop',change:'removed',before:'src/drop:1'},
    {file:'src/sub/a file',change:'modified',before:'src/sub/a file:2',after:'src/sub/a file:2'}
  ])
  assert.equal(result.base.revision,base)
  assert.equal(call('read',{ref:base,file:'src/sub/a file',snapshot:result.base.snapshot}).source,'original\r\nbefore')
  assert.equal(call('read',{file:'src/sub/a file',snapshot:result.snapshot}).source,'original\r\nafter')
  assert.equal(call('diff',{base,ref:'HEAD'}).total,0)
  assert.equal(call('diff',{base,src:'src/add'}).items[0].change,'added')
  assert.equal(call('diff',{base,src:'src/drop'}).items[0].change,'removed')
  git('add','-A')
  git('commit','-qm','head')
  assert.deepEqual(call('diff',{base:'HEAD~1',ref:'HEAD'}).items,result.items)
  assert.equal(git('status','--porcelain'),'')
  const nested = invoke('files',{src:'.',ref:'HEAD'},path.join(root,'src/sub'))
  assert.equal(nested.items[0].file,'a file')
  assert.throws(()=>call('files',{ref:'--help'}),{code:'INVALID_REF'})
  assert.throws(()=>call('files',{ref:'no-such-ref'}),{code:'GIT_ERROR'})
})

test('invalid, missing and overlapping roots cannot silently broaden the scope', t => {
  const {call} = fixture(t, {'src/a':'ok','other/f':'excluded'})
  for (const src of ['../','/tmp','src/..','.git','src/.invaria','src//a','src,src/a','.,src','src,src','C:\\dir','src,']) {
    assert.throws(()=>call('files',{src}),{code:'INVALID_SCOPE'})
  }
  assert.throws(()=>call('files',{src:'absent'}),{code:'EMPTY_SCOPE'})
  assert.deepEqual(call('files',{src:'absent,src'}).missing,['absent'])
})

test('path filters paginate the same snapshot and handle empty files and directories', t => {
  const {call,git,put} = fixture(t, {'src/api/a':'', 'src/api/b':'b\n', 'src/apis/c':'c\n', 'notes':'text'})
  git('init','-q')
  git('add','.')
  git('commit','-qm','files')
  const {snapshot,total,bytes} = call('files',{src:'.'})
  assert.deepEqual([total,bytes],[4,8])
  const opts = {src:'.',path:'src/api',limit:1,snapshot}
  const first = call('files',opts)
  assert.deepEqual(first.items,[{file:'src/api/a',bytes:0}])
  assert.deepEqual([first.total,first.nextOffset],[2,1])
  assert.equal(call('files',{...opts,offset:first.nextOffset}).items[0].file,'src/api/b')
  assert.throws(()=>call('read',{file:'src/api/a'}),{code:'INVALID_CITATION'})
  put('src/api/a','created')
  put('src/apis/c','also changed')
  assert.deepEqual(call('diff',{base:'HEAD',path:opts.path}).items,[
    {file:'src/api/a',change:'modified',after:'src/api/a:1'}
  ])
})

test('single file, ancestor and Git symlinks are rejected', t => {
  const {root,git,call} = fixture(t, {'outside/f':'outside','src/a':'ok'})
  fs.symlinkSync('../outside',path.join(root,'src/link'),'dir')
  for (const src of ['src','src/link','src/link/f']) assert.throws(()=>call('files',{src}),{code:'INVALID_SOURCE'})
  git('init','-q')
  git('add','.')
  git('commit','-qm','link')
  assert.throws(()=>call('files',{ref:'HEAD'}),{code:'INVALID_SOURCE'})
})

test('oversized requests and files fail explicitly', t => {
  const {call,put} = fixture(t, {'src/f':'a'.repeat(33000)+'尾'})
  const match = call('search',{query:'尾'}).items[0]
  assert.equal(match.truncated,true)
  assert.equal(match.column,33001)
  assert.ok(match.source.endsWith('尾'))
  assert.throws(()=>call('read',{file:'src/f'}),{code:'CONTEXT_LIMIT'})
  assert.throws(()=>call('context',{ranges:['src/f:1']}),{code:'CONTEXT_LIMIT'})
  put('src/g', Buffer.alloc(12*1024*1024+1))
  assert.throws(()=>call('files'),{code:'SOURCE_LIMIT'})
})

test('the market example needs no initialization or analysis state', () => {
  assert.equal(invoke('files',{},market).total,12)
  assert.equal(invoke('search',{query:'同一订单重试'},market).items[0].line,4)
})

test('filters apply before opening files, are part of the snapshot and apply on both sides', t => {
  const {call,put,git,root} = fixture(t, {
    'src/api.py':'original','src/sub/abc.py':'before','src/sub/tests/check.py':'test','src/tmp.js':'excluded'
  })
  fs.symlinkSync('tmp.js',path.join(root,'src/linked'))
  git('init','-q')
  git('add','.')
  git('commit','-qm','initial')
  const scope = {include:'**/*.py',exclude:'**/{tests,migrations}/**'}
  const disk = call('files',scope)
  assert.deepEqual(disk.items.map(x=>x.file),['src/api.py','src/sub/abc.py'])
  assert.deepEqual(call('files',{...scope,ref:'HEAD'}).items,disk.items)
  assert.throws(()=>call('read',{...scope,file:'src/tmp.js'}),{code:'INVALID_CITATION'})
  assert.throws(()=>call('files',{...scope,exclude:'**/tests/**',snapshot:disk.snapshot}),{code:'STALE_SNAPSHOT'})
  put('src/tmp.js','changed outside scope')
  assert.deepEqual(call('files',{...scope,snapshot:disk.snapshot}),disk)
  put('src/sub/abc.py','after')
  assert.deepEqual(call('diff',{...scope,base:'HEAD'}).items,[
    {file:'src/sub/abc.py',change:'modified',before:'src/sub/abc.py:1',after:'src/sub/abc.py:1'}
  ])
})

test('diff trims identical lines without losing partial prefixes, mixed line endings or binary edits', t => {
  const {call,put,git} = fixture(t, {
    'src/a':'start\nsame\nend\n','src/b':'start\nsample\nsame\nend\n',
    'src/c':'1\r\n2\r3\n4\n','src/d':'x\ny\nz\nw\n','src/e':Buffer.from([0])
  })
  git('init','-q')
  git('add','.')
  git('commit','-qm','before')
  put('src/a','start\nsample\nsame\nend\n')
  put('src/b','start\nsame\nend\n')
  put('src/c','1\r\n2\r\n3\n4\n')
  put('src/d','changed\ny\nchanged\nw\n')
  put('src/e',Buffer.from([0,1]))
  const change = call('diff',{base:'HEAD'})
  assert.deepEqual(change.items.map(({before,after,binary})=>[before,after,binary]),[
    [undefined,'src/a:2',undefined],['src/b:2',undefined,undefined],['src/c:2','src/c:2',undefined],
    ['src/d:1-3','src/d:1-3',undefined],[undefined,undefined,true]
  ])
  const from = call('context',{ranges:[change.items[3].before],ref:change.base.revision,snapshot:change.base.snapshot})
  const to = call('context',{ranges:[change.items[3].after],snapshot:change.snapshot})
  assert.equal(from.items[0].source,'x\ny\nz')
  assert.equal(to.items[0].source,'changed\ny\nchanged')
})
