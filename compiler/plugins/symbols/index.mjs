import fs from 'node:fs'
import path from 'node:path'
import { digest,hash,ensure,strictJSON,isObject } from '../../core/util.mjs'
import { scip } from './scip.mjs'
import { lsp } from './lsp.mjs'

export function provider(source,manifest) {
  const cwd = path.dirname(source)
  const {entry,runtime,languageId,timeoutMs,maxRequests,maxRssMb} = manifest
  ensure(manifest.kind==='symbol-provider' && manifest.languages?.length,'PLUGIN_CONTRACT','Specify the language plugin IDs')
  if (manifest.provider==='scip') {
    ensure(manifest.index && !runtime && !entry,'PLUGIN_CONTRACT','Expected an index path for SCIP')
    const index = path.resolve(cwd,manifest.index)
    const stat = fs.lstatSync(index)
    ensure(stat.isFile() && stat.size<=128*1024*1024,'PLUGIN_CONTRACT','Expected a SCIP file up to 128 MiB')
    const bytes = fs.readFileSync(index)
    const digests = manifest.digests ? strictJSON(fs.readFileSync(path.resolve(cwd,manifest.digests),'utf8'),'SCIP digests') : {}
    ensure(isObject(digests) && Object.values(digests).every(h=>/^[a-f0-9]{64}$/.test(h)),
      'PLUGIN_CONTRACT','Expected a map of source digests')
    return {fingerprint:digest([manifest,hash(bytes),digests]),
      call:(method,params)=>scip(bytes,digests,method==='probe' ? undefined : params)}
  }
  ensure(runtime && languageId && !manifest.index && !manifest.digests,'PLUGIN_CONTRACT','Expected an LSP runtime and languageId')
  const file = entry && path.resolve(cwd,entry)
  const argv = [...(manifest.args ?? []),...(file ? [file] : [])]
  const fingerprint = digest([manifest,file && hash(fs.readFileSync(file))])
  const spec = {key:source,revision:fingerprint,cwd,runtime,argv,languageId,timeoutMs,maxRequests,maxRssMb}
  return {fingerprint,call:(method,params)=>lsp(spec,method==='probe' ? undefined : params)}
}
