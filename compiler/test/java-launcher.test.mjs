import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {java} from '../adapters/native.mjs'

test('Java source launch profile uses UTF-8 byte lengths and only retries unsupported JVM options',
  {skip:process.platform==='win32'},t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-jvm-'))
    const initial=process.env.INVARIA_JAVA
    t.after(()=>{
      if(initial===undefined)delete process.env.INVARIA_JAVA
      else process.env.INVARIA_JAVA=initial
      fs.rmSync(dir,{recursive:true,force:true})
    })
    const file=path.join(dir,'launcher')
    process.env.INVARIA_JAVA=file
    function run(content,error='',exit=1){
      const log=path.join(dir,'started')
      fs.writeFileSync(log,'')
      fs.writeFileSync(file,`#!/usr/bin/env node
const fs=require('node:fs')
const args=process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n')
const input=fs.readFileSync(0,'utf8')
if(args[0].startsWith('-XX:') && ${JSON.stringify(error)}){
  console.error(${JSON.stringify(error)})
  process.exit(${exit})
}
console.log(JSON.stringify({input}))`,{mode:0o700})
      const source={'src/C.java':content}
      const calls=()=>fs.readFileSync(log,'utf8').trim().split('\n').map(x=>JSON.parse(x))
      if(error && (exit!==1 || !error.startsWith('Unrecognized '))) {
        assert.throws(()=>java.extract(source),/java adapter failed/)
        return calls()
      }
      assert.deepEqual(java.extract(source),{input:'src/C.java\t'+Buffer.from(content).toString('base64')})
      return calls()
    }
    const regular=['-Duser.language=en','-Dfile.encoding=UTF-8','JavaAdapter.java']
    const quick=['-XX:TieredStopAtLevel=1',...regular]
    const size='é'.repeat(128*1024)
    assert.deepEqual(run(size),[quick])
    assert.deepEqual(run(size+'a'),[regular])
    const error="Unrecognized VM option 'TieredStopAtLevel=1'"
    assert.deepEqual(run('class C {}',error),[quick,regular])
    assert.deepEqual(run('class C {}','Unrecognized option: -XX:TieredStopAtLevel=1'),[quick,regular])
    assert.deepEqual(run('class C {}','javac failed\n'+error),[quick])
    assert.deepEqual(run('class C {}',error,2),[quick])
  })
