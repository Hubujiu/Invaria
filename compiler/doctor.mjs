// A working installation must bind a real call and an actual mutation, not just
// find an executable. The target repository is used only for extension selection.
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { adapters } from './facts.mjs'
import { snapshot } from './snapshot.mjs'
import { compile } from './model.mjs'
import { release } from './verdict.mjs'

const examples=fileURLToPath(new URL('../examples/polyglot/',import.meta.url))
function sampleFor(adapter,exts,cgo) {
  if(adapter.id==='sql')return ['sqlite']
  if(adapter.id==='go'&&cgo)return ['go','cgo']
  if(adapter.id==='clang') return [...(!exts||exts.some(k=>['.c','.h'].includes(k))?['c']:[]),
    ...(!exts||exts.some(k=>!['.c','.h'].includes(k))?['cpp']:[])]
  if(adapter.id==='ecmascript') return [...(!exts||exts.some(x=>x.includes('ts'))?['typescript']:[]),
    ...(!exts||exts.some(x=>x.includes('js'))?['javascript']:[])]
  return [adapter.id]
}
export function doctor(input) {
  const pending=input?new Set(Object.keys(input.sources).map(k=>path.extname(k))):undefined
  const checks=[]
  const nativeGo=!pending || (pending.has('.go') && ['.c','.cpp','.h','.rs'].some(k=>pending.has(k)))
  for(const adapter of adapters) {
    const selected=pending?adapter.extensions.filter(k=>pending.delete(k)):null
    if(selected && !selected.length) continue
    for(const example of sampleFor(adapter,selected,nativeGo)){
      const probe={adapter:adapter.id,example}
      try {
        const sample=snapshot(path.join(examples,example))
        if(example==='rust') {
          // Exercise the shipped expander too. This is reviewed probe text,
          // independent of the target project, even for --root.
          const file='src/orders/mod.rs'
          sample.sources[file]='macro_rules! checkout { ($s:expr,$q:expr) => { Reserve($s,$q) }; }\n'+
            sample.sources[file].replace('Reserve(sku, qty)','checkout!(sku, qty)')
        }
        const m=compile(sample)
        probe.engine=m.facts.engine
        if(example==='rust'&&!m.facts.calls.some(c=>c.proof?.detail==='checkout!'))
          throw Error('Rust macro engine did not produce its call witness')
        const proof=m.entities[0].paths[0]
        if(m.diagnostics.length || !proof || !proof.calls.length || m.facts.accesses[proof.write].kind!=='write')
          throw Error('Ownership smoke check failed '+(m.diagnostics[0]?.message??'incomplete write path'))
        probe.ok=true
      } catch(e) {
        probe.ok=false
        let damaged
        if(example==='rust' && e.message.includes('Rust macro engine checksum mismatch'))
          damaged='Rust macro engine checksum mismatch'
        if(adapter.id==='clang' && e.message==='Unverified SQLite C API header')damaged=e.message
        probe.error=damaged||e.message.slice(0,320)
        probe.hint=damaged?'Reinstall Invaria from the trusted distribution and verify its digest':
          ({go:'Install the Go SDK or set INVARIA_GO',java:'Install JDK 21 or set INVARIA_JAVA',
          ecmascript:'Install the locked npm production dependencies',python:'Set INVARIA_PYTHON to a compatible CPython interpreter'
        })[adapter.id]??'Run python3 -I compiler/setup.py with trusted assets and verify INVARIA_PYTHON'
      }
      checks.push(probe)
    }
  }
  const unsupported=pending?[...pending].sort():[]
  const ok=checks.length>0 && checks.every(c=>c.ok) && !unsupported.length
  return {compiler:release,node:process.version,platform:process.platform,arch:process.arch,
    scope:input?'selected source extensions':'all',exit:ok?0:2,status:ok?'ready':'error',checks,unsupported}
}
