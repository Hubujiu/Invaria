import assert from 'node:assert/strict'
import test from 'node:test'
import {readProbes} from '../eval/probes.mjs'

const group='probe-next-lang'
const file='compiler/eval/runtime/'+group+'.json'
const sourceSHA256='b'.repeat(64)
const source=(text,names=[file])=>({names,get:path=>{
  assert.equal(path,file)
  return Buffer.from(text)
}})
const probe={gate:['UNRESOLVED@2:3']}
const run={sourceSHA256,runtime:[true,9],alternate:[false,11]}
const archive=JSON.stringify({rebind:run})
const observations={[group]:{rebind:probe}}
test('new language observations are paired with independent data without importing project code',()=>{
  assert.deepEqual(readProbes(observations,source(archive)),{[group]:{rebind:{...probe,...run}}})
  assert.deepEqual(observations[group].rebind,probe)
  assert.deepEqual(readProbes({},source('',[])),{})
  for(const name of ['navigation','probe-','probe-../python','probe-TS','probe-js/file','__proto__','constructor'])
    assert.throws(()=>readProbes({[name]:{}},source('',[])),/Invalid probe group/)
})
test('missing, duplicate and substituted observations and unregistered evidence fail closed',()=>{
  for(const names of [[],[file,file],[file,file+'.old']])
    assert.throws(()=>readProbes(observations,source(archive,names)),/runtime files/)
  const duplicate=archive.slice(0,-1)+',"rebind":{}}'
  assert.throws(()=>readProbes(observations,source(duplicate)),/duplicate/)
  for(const key of ['alternate','runtime','sourceSHA256'])
    assert.throws(()=>readProbes({[group]:{rebind:{...probe,[key]:run[key]}}},source(archive)),/shadows/)
  for(const record of [{},{missing:run},{rebind:run,extra:run},
      ...[{runtime:[]},{runtime:undefined},{alternate:[]},{sourceSHA256:'unbound'},{gate:[]},
        {observed:{}}].map(patch=>({rebind:{...run,...patch}}))])
    assert.throws(()=>readProbes(observations,source(JSON.stringify(record))))
})
