// Only run repository-owned, reviewed examples. This file is never imported by the gate.
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { root } from './fixture.mjs'
import { variations } from './variations.mjs'
import { cases } from './native-cases.mjs'
import { execFileSync } from 'node:child_process'

import { languages, runExample } from './drivers.mjs'
for(const [ext,{body,build:[bin,...args]}] of Object.entries(cases)) {
  test(ext+' native alias and branch witness: 12 → 9',t=>{
    const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-view-'))
    t.after(()=>fs.rmSync(cwd,{recursive:true}))
    fs.writeFileSync(path.join(cwd,'cart.'+ext),body)
    execFileSync(bin,[...args,'cart.'+ext,'-o','check'],{cwd,timeout:30000})
    execFileSync('./check',[],{cwd,timeout:10000})
  })
}
for(const lang of languages) for (const scenario of ['good','direct','uncertain']){
  test(lang+' '+scenario+' runtime: '+(scenario==='direct'?'bypass actually zeroes stock':'12 → 9, invalid quantities refused'),t=>{
    const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-run-'))
    t.after(()=>fs.rmSync(cwd,{recursive:true}))
    fs.cpSync(path.join(root,'examples/polyglot',lang,'src'),cwd,{recursive:true})
    if (scenario !== 'good') {
      const dir = path.join(cwd,'orders')
      const source = path.join(dir,fs.readdirSync(dir)[0])
      fs.writeFileSync(source,variations(lang,fs.readFileSync(source,'utf8'))[scenario])
    }
    runExample(cwd,lang,scenario)
  })
}
