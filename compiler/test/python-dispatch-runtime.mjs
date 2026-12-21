// Execute only the built-in teaching cases in fresh isolated interpreters.
// The compiler and the evaluation never import this module.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {hash,json,snapshot} from '../snapshot.mjs'
import {cases,pythonFixture} from './python-dispatch-cases.mjs'
import {root} from './fixture.mjs'

const script=`import sys,json
sys.path.insert(0,"src")
from ledger.data import Stock
import inventory.api as api
from orders.checkout import Checkout
def run(override):
    command = dict(api="Hold" if override else "Reserve",
                   op="pop" if override else "get",
                   fn=api.Hold if override else api.Reserve,
                   override=override)
    Stock["tea"] = 12
    result = []
    for qty in (3, -2):
        try:
            outcome = Checkout("tea", qty, command)
        except TypeError:
            outcome = "TypeError"
        result.extend((outcome, Stock.get("tea")))
    return result
print(json.dumps([run(False), run(True)]))`
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-pattern-'))
const data={}
try{
  for(const id of cases){
    const {sources,policy}=pythonFixture(id)
    const cwd=path.join(tmp,id)
    for(const [file,body] of Object.entries({...sources,'invaria.json':policy})){
      const target=path.join(cwd,file)
      fs.mkdirSync(path.dirname(target),{recursive:true})
      fs.writeFileSync(target,body,{flag:'wx'})
    }
    assert.deepEqual(snapshot(cwd).sources,sources)
    const result=execFileSync(process.env.INVARIA_PYTHON||'python3',['-ISB','-c',script],
      {cwd,timeout:15000,encoding:'utf8',env:{PATH:process.env.PATH,LANG:'C.UTF-8'}})
    const [runtime,alternate]=JSON.parse(result)
    data[id]={sourceSHA256:hash(json(sources)),runtime,alternate}
  }
}finally{fs.rmSync(tmp,{recursive:true,force:true})}
fs.mkdirSync(path.join(root,'output'),{recursive:true})
fs.writeFileSync(path.join(root,'output/python-dispatch.json'),json(data))
assert.deepEqual(data,JSON.parse(fs.readFileSync(new URL('../eval/runtime/probe-python.json',import.meta.url))))
console.log('PASS',cases.length,'Python programs with two commands and two requests each')
