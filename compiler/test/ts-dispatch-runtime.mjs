// Isolated, reviewed fixtures only. No target path, tsconfig or plugin is
// accepted. Run explicitly to verify the observations consumed by the eval.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {execFileSync} from 'node:child_process'
import ts from 'typescript'
import {dispatchFixture} from './ts-dispatch-cases.mjs'
import {json} from '../snapshot.mjs'

const expected={guard:[9,9],debit:[9,11],assign:[3,-2],charge:[11,10],add:[15,13],read:[12,12],
  maybe:[11,11],twice:[6,10],some:[3,3]}
function observe(ext,patterns=false){
  const {input,sourceSHA256,probes}=dispatchFixture(ext,patterns)
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-ts-dispatch-'))
  try{
    const files=Object.entries(input.sources).map(([name,code])=>{
      const file=path.join(cwd,name)
      fs.mkdirSync(path.dirname(file),{recursive:true})
      fs.writeFileSync(file,code)
      return file
    })
    const program=ts.createProgram(files,{
      target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,
      allowJs:true,checkJs:true,strict:true,noEmitOnError:true,types:[],lib:['lib.es2022.d.ts'],
      rootDir:path.join(cwd,'src'),outDir:path.join(cwd,'dist')
    })
    const result=program.emit()
    assert(!result.emitSkipped,ts.formatDiagnostics(result.diagnostics,{
      getCanonicalFileName:f=>f,getCurrentDirectory:()=>cwd,getNewLine:()=>'\n'}))
    fs.writeFileSync(path.join(cwd,'package.json'),'{"type":"module"}')
    fs.writeFileSync(path.join(cwd,'measure.mjs'),`import * as probes from './dist/orders/checkout.js'
import {Stock} from './dist/ledger/data.js'
const balances={}
for(const [name,run] of Object.entries(probes)){
  Stock.set('tea',12)
  balances[name]=[3,-2].map(n=>{run(n);return Stock.get('tea')})
}
process.stdout.write(JSON.stringify(balances))`)
    const balances=JSON.parse(execFileSync(process.execPath,['measure.mjs'],{
      cwd,env:{},encoding:'utf8',timeout:15000
    }))
    assert.equal(Object.keys(balances).length,probes.length)
    for(const p of probes)assert.deepEqual(balances[p.name],expected[p.result],p.id)
    return {sourceSHA256,balances}
  }finally{fs.rmSync(cwd,{recursive:true,force:true})}
}

assert.equal(process.argv.length,2)
const results={typescript:ts.version,node:process.version,ts:observe('ts'),js:observe('js'),
  tsPatterns:observe('ts',true),jsPatterns:observe('js',true)}
assert.deepEqual(results.ts.balances,results.js.balances)
assert.deepEqual(results.tsPatterns.balances,results.jsPatterns.balances)
process.stdout.write(json(results))
