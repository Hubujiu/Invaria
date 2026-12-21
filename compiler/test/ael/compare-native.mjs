// A small reproducible control. AEL and CBM are optional, never part of check/pr.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { root,repository } from '../fixture.mjs'
import { variations } from '../variations.mjs'
import { snapshot,json } from '../../snapshot.mjs'
import { compile } from '../../model.mjs'
import { reference } from '../../reference.mjs'
import { fixture, projects } from '../boundary-cases.mjs'
import { selectVariant, verdict } from '../../verdict.mjs'

const out = path.join(root,'output/reference')
fs.mkdirSync(out,{recursive:true})
const tmp = fs.mkdtempSync(path.join(out,'compare-'))
const log = []
const comparisons=[]
try {
  for (const lang of ['interop','bridge','c','rust','hybrid','django','sqlite','cgo',...projects]) {
    const cwd = path.join(tmp,lang)
    const boundary=projects.includes(lang)?fixture(lang):null
    const {commit} = repository(cwd,boundary?.dir??path.join(root,'examples/polyglot',lang))
    const {sources} = snapshot(cwd)
    const orders = Object.keys(sources).find(f=>f.startsWith('src/orders/'))
    const catalog = Object.keys(sources).find(f=>f.startsWith('src/catalog/'))
    const run = (...args) => {
      const r = spawnSync(process.env.INVARIA_AEL || 'ael',['--no-daemon',...args],
        {cwd,env:{HOME:tmp,PATH:process.env.PATH,LC_ALL:'C.UTF-8',AEL_NO_DAEMON:'1'},encoding:'utf8',timeout:60000})
      if(r.error) throw r.error
      log.push('$ ael --no-daemon '+args.join(' ')+'\n'+(r.stdout+r.stderr).replaceAll(cwd,'.').trim()+'\n[exit '+r.status+']')
      return r.status
    }
    log.push('## '+lang)
    commit('source')
    assert.equal(run('--version'),0)
    assert.equal(run('scan','--path','src','--section','one-way'),0)
    assert.equal(run('init'),0)
    fs.copyFileSync(new URL('./native.k',import.meta.url),path.join(cwd,'.ael/system.k'))
    assert.equal(run('vet'),0)
    assert.equal(run('pin'),0)
    commit('good')
    if(boundary) {
      for(const [name,source] of [['good',null],['bypass',boundary.bad],['uncertain',boundary.unknown]]) {
        if(source)commit(name,{[boundary.file]:source})
        log.push('### '+name)
        const rc=run('check','--strict',...(source?['--base','good']:[]))
        assert([0,1].includes(rc))
        const m=compile(snapshot(cwd))
        if(name==='uncertain')assert(m.diagnostics.length&&m.diagnostics.every(x=>x.status==='unknown'))
        else assert.deepEqual(m.diagnostics.map(d=>d.rule),source?['OWNER_WRITE']:[])
        const result=await reference(selectVariant(m,lang==='native'?'fast':undefined),'stock','Reserve')
        const evidence=lang+'-'+name+'.json'
        fs.writeFileSync(path.join(out,evidence),json(result))
        comparisons.push({project:lang,scenario:name,aelExit:rc,invariaExit:verdict(m).exit,invaria:m.diagnostics.map(x=>x.rule),
          digest:m.digest,evidence,indexed:result.codebaseMemory.indexed,unresolved:result.codebaseMemory.unresolved})
        log.push('Invaria '+json(m.diagnostics).trim())
        console.log(lang,name,'ael strict',rc,'Invaria exit',verdict(m).exit,'findings',m.diagnostics.length)
      }
      continue
    }
    const diff=variations(lang,sources[orders])
    const terminal='src/orders/terminal.cs'
    const more=['hybrid','django','sqlite','cgo'].includes(lang)
    const same=lang==='rust'?
      sources[catalog].replace('    Stock[sku].load','    Stock[sku].store(0, Ordering::SeqCst);\n    Stock[sku].load') :
      lang==='django'?sources[catalog].replace('    item =','    Stock.objects.filter(pk=sku).update(quantity=0)\n    item =') :
      lang==='sqlite'?sources[catalog].replace('const lookup =','db.prepare("UPDATE Stock SET quantity = 0 WHERE sku = ?").run(sku)\n    const lookup =') :
      sources[catalog].replace('    return','    if (sku >= 0 && sku < 2) Stock[sku] = 0;\n    return')
    for (const [name,patch] of [
      ['good',null],
      ['direct',{[orders]:diff.direct}],
      ['same-import',{[orders]:sources[orders],[catalog]:same}],
      ...(more?[
        ['uncertain',{[catalog]:sources[catalog],[orders]:diff.uncertain}],
        ['private',lang==='hybrid'?{[orders]:sources[orders],[terminal]:sources[terminal].replace('"Reserve"','"Hold"')}:
          {[orders]:diff.privateCall}]
      ]:[])
    ]) {
      if(patch) commit(name,patch)
      log.push('### '+name)
      const rc=run('check','--strict',...(patch?['--base','good']:[]))
      assert([0,1].includes(rc))
      const m=compile(snapshot(cwd))
      assert.deepEqual(m.diagnostics.map(x=>x.rule),patch?[({uncertain:lang==='sqlite'?'UNRESOLVED':'UNCERTAIN',private:'PRIVATE_ENTRY'})[name]??'OWNER_WRITE']:[])
      const point={project:lang,scenario:name,aelExit:rc,invariaExit:verdict(m).exit,invaria:m.diagnostics.map(x=>x.rule),digest:m.digest}
      comparisons.push(point)
      log.push('Invaria '+json(m.diagnostics).trim())
      console.log(lang,name,'ael strict',rc,'Invaria exit',verdict(m).exit,'findings',m.diagnostics.length)
      if (lang==='interop' || lang==='bridge' || more) {
        const result = await reference(m,'stock','Reserve')
        const prefix = lang==='interop' ? '' : lang+'-'
        point.evidence=prefix+name+'.json'
        point.indexed=result.codebaseMemory.indexed
        point.unresolved=result.codebaseMemory.unresolved
        fs.writeFileSync(path.join(out,prefix+name+'.json'),json(result))
      }
    }
  }
  assert.equal(comparisons.length,44)
  assert.equal(new Set(comparisons.map(c=>c.project+'/'+c.scenario)).size,44)
  assert.equal(comparisons.filter(c=>c.evidence).length,38)
  fs.writeFileSync(path.join(tmp,'matrix.json'),json(comparisons))
  fs.renameSync(path.join(tmp,'matrix.json'),path.join(out,'matrix.json'))
} finally {
  fs.writeFileSync(path.join(out,'ael.txt'),log.join('\n\n')+'\n')
  fs.rmSync(tmp,{recursive:true,force:true})
}
