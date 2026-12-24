import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fixture, run } from './helpers.mjs'

test('clipped previews and column citations round-trip without cutting emoji', t => {
  const text = 'x'.repeat(511)+'🎯'+'.'.repeat(99)+'TARGET'+'z'.repeat(550)
  const {call} = fixture(t, {'src/x':text})
  const read = column => call('read',{file:'src/x',line:1,column})
  const first = read(1)
  assert.ok(first.source.endsWith('🎯'))
  assert.equal(first.nextColumn,514)
  const second = read(first.nextColumn)
  assert.equal(first.source+second.source+read(second.nextColumn).source,text)
  const hit = call('search',{query:'TARGET'}).items[0]
  assert.equal(hit.truncated,true)
  assert.ok(hit.source.startsWith('🎯'))
  assert.equal(call('context',{ranges:[hit.cite]}).items[0].source,hit.source)
  const result = call('verify',{snapshot:first.snapshot,question:'Which column?',unknowns:[],
    claims:[{layer:'L2',text:'TARGET',evidence:[hit.cite]}]})
  assert.equal(result.citations,1)
  for (const bad of ['src/x:1:511-512','src/x:1:513-518','src/x:1:5-2','src/x:1:1-9999','src/x:1:0-1']) {
    assert.throws(()=>call('context',{ranges:[bad]}),{code:'INVALID_CITATION'})
  }
  assert.throws(()=>read(513),{code:'INVALID_CITATION'})
  assert.throws(()=>call('read',{file:'src/x',column:2,lines:3}),{code:'INVALID_INPUT'})
})

test('the 12 MiB line and million-line page fit a 96 MiB JS heap', t => {
  const bytes = 12*1024*1024
  const {root} = fixture(t,{'src/one':'A_'.repeat((bytes-4)/2)+'中Z','src/many':'A\n'.repeat(1000017)})
  function invoke(...args) {
    const r = run(['--max-old-space-size=96','src/cli.mjs',...args,'--root',root])
    assert.equal(r.status,0,r.stderr)
    return JSON.parse(r.stdout)
  }
  const hit = invoke('search','_中z').items[0]
  assert.equal(hit.column,bytes-4)
  assert.ok(hit.truncated && hit.source.endsWith('A_中Z'))
  assert.equal(invoke('context',hit.cite).items[0].source,hit.source)
  const jump = invoke('search','a','--path','src/many','--offset','999999','--limit','5','--locations')
  assert.equal(jump.nextOffset,1000004)
  const last = invoke('search','a','--path','src/many','--offset',String(jump.nextOffset),'--limit','30')
  assert.equal(last.total,1000017)
  assert.equal(last.items.length,13)
  assert.equal(last.items.at(-1).line,last.total)
  assert.equal(last.nextOffset,undefined)
})

test('the aggregate byte limit includes binary files and is enforced before the last read', t => {
  const {put,root,call} = fixture(t)
  for (let i=0;i<8;i++) {
    put('src/'+i,'')
    fs.truncateSync(path.join(root,'src',String(i)),8*1024*1024)
  }
  const data = call('files')
  assert.equal(data.binary,8)
  assert.equal(data.bytes,64*1024*1024)
  put('src/z','x')
  assert.throws(()=>call('files'),{code:'SOURCE_LIMIT'})
})
