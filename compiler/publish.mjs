import fs from 'node:fs'
import path from 'node:path'
import { hash, json, strictJSON } from './snapshot.mjs'
import { verdict, readModel } from './verdict.mjs'
import { sarif, summary } from './report.mjs'

const meta='manifest.json'
const files=['model.json','index.html','verdict.json','results.sarif','summary.md']
const artifactLimit=256*1024*1024
const isManifest=x=>x?.version===1 && typeof x.sha256==='object' && x.sha256 &&
  Object.keys(x.sha256).length===files.length && files.every(f=>/^[a-f0-9]{64}$/.test(x.sha256[f]))
function directory(out, create) {
  const target=path.resolve(out)
  const {root}=path.parse(target)
  if(target===root) throw Error('Refusing to use filesystem root as output')
  let current=root
  for(const part of path.relative(root,target).split(path.sep)) {
    current=path.join(current,part)
    if(create) {
      try {fs.mkdirSync(current,{mode:0o700})}
      catch(error) {if(error.code!=='EEXIST') throw error}
    }
    if(!fs.lstatSync(current).isDirectory()) throw Error('Output path is not a directory or is a symbolic link: '+part)
  }
  return target
}
function regular(file, required) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:required})
  if(stat && !stat.isFile()) throw Error('Unexpected output type or symbolic link: '+path.basename(file))
  return stat
}

function checkDestination(dir, raw) {
  const present=new Map()
  for(const name of [...files,meta]) {
    const stat=regular(path.join(dir,name),false)
    if(stat) present.set(name,stat)
  }
  if(!present.size) return
  const manifest=present.get(meta)
  if(manifest && manifest.size<=8192) {
    let data
    try { data=strictJSON(fs.readFileSync(path.join(dir,meta),'utf8'),meta) } catch {}
    if(isManifest(data)) return
  }
  // A user may request a map beside a single unchanged model that they supplied.
  if(present.size===1 && present.get('model.json')?.size===Buffer.byteLength(raw) &&
      fs.readFileSync(path.join(dir,'model.json'),'utf8')===raw) return
  throw Error('Refusing to overwrite existing files without an Invaria manifest. Choose a new --out directory.')
}

// Each payload is replaced by rename. Install the checksummed manifest last.
// A reader racing publication either verifies one complete release or fails.
export function publish(out, model, html, prefix) {
  const dir=directory(out,true)
  const lock=path.join(dir,'.invaria-publish')
  try { fs.mkdirSync(lock,{mode:0o700}) }
  catch(e){ if(e.code==='EEXIST') throw Error('Output is locked by another publication: '+dir); throw e }
  try {
    const result=verdict(model)
    const payload={'model.json':json(model),'index.html':html,'verdict.json':json(result),
      'results.sarif':json(sarif(model,prefix)),'summary.md':summary(model,prefix)}
    for(const name of files) if(Buffer.byteLength(payload[name])>artifactLimit)
      throw Error('Artifact exceeds 256 MiB: '+name)
    checkDestination(dir,payload['model.json'])
    const checksums=Object.fromEntries(files.map(name=>[name,hash(payload[name])]))
    payload[meta]=json({version:1,digest:model.digest,status:result.status,exit:result.exit,sha256:checksums})
    for (const name of [...files,meta])
      fs.writeFileSync(path.join(lock,name),payload[name],{flag:'wx',mode:0o600,flush:true})
    for (const name of [...files,meta]) fs.renameSync(path.join(lock,name),path.join(dir,name))
  } finally { fs.rmSync(lock,{recursive:true,force:true}) }
}

export function verifyOutput(out, expected) {
  const dir=directory(out,false)
  const read=name=>{
    const file=path.join(dir,name)
    const st=regular(file,true)
    if(st.size>(name===meta?8192:artifactLimit)) throw Error('Artifact exceeds allowed size: '+name)
    return fs.readFileSync(file)
  }
  const bytes=read(meta)
  if (expected!==undefined && hash(bytes)!==expected) throw Error('Manifest SHA-256 mismatch')
  const manifest=strictJSON(bytes.toString('utf8'),meta)
  if (!isManifest(manifest))
    throw Error('Invalid report manifest')
  for(const name of files) if (hash(read(name))!==manifest.sha256[name])
    throw Error('Artifact checksum mismatch: '+name)
  const model=readModel(path.join(dir,'model.json'),manifest.sha256['model.json'])
  if(model.schema===1 && expected===undefined) throw Error('Legacy releases require a trusted manifest pin')
  const result=verdict(model)
  if (hash(json(result))!==manifest.sha256['verdict.json'] || result.digest!==manifest.digest ||
      result.status!==manifest.status || result.exit!==manifest.exit)
    throw Error('Manifest and model decisions differ')
  return { ...manifest, manifestHash:hash(bytes) }
}
