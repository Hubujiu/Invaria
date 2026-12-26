import fs from 'node:fs'
import path from 'node:path'
import { access, metadata, publish } from './index/store.mjs'
import { format } from './index/parse.mjs'
import { outside, protectedFile, schema } from './policy.mjs'
import { ensure, hash, strictJSON } from './util.mjs'

// Only transfer the knowledge journal and its projections. A fresh index
// supplies every file, symbol, scope and source position at the destination.
// Neither SQL nor table/column names are taken from the archive.
const tables = {
  events:['k,g,kind,id,request,payload,chain','k'],
  claims:['id,task,author,submission,review,reviewer,applicability,proof,reasons','id'],
  dependencies:['key,id','key,id'],
  changes:['key,g','key']
}
const maxBytes = 64*1024*1024
const valid = ok=>ensure(ok,'INVALID_BUNDLE','Bundle must match the pinned history, inputs and policy')

function pack({db,head}) {
  ensure(head.policyHash,'POLICY_REQUIRED','Provide a trusted policy before saving a portable journal')
  const archive = {version:1,format,head:{...metadata(head),chain:head.chain,sourceChain:head.sourceChain}}
  for (const [name,[fields,order]] of Object.entries(tables)) {
    archive[name]=db.prepare('SELECT '+fields+' FROM '+name+' ORDER BY '+order).all()
  }
  const bytes = Buffer.from(JSON.stringify(archive)+'\n')
  ensure(bytes.length<=maxBytes,'BUNDLE_LIMIT','Portable history exceeds 64 MiB')
  return {bytes,digest:hash(bytes),claims:archive.claims.length}
}

export function readBundle(root,{bundle,digest}) {
  ensure(bundle && digest,'INVALID_INPUT','Supply both --bundle and a separately trusted --digest')
  const bytes=protectedFile(root,bundle,true,maxBytes,null)
  ensure(hash(bytes)===digest,'DIGEST_MISMATCH','Wrong bundle or outdated trusted digest')
  const data=strictJSON(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
  schema(data,['version','format','head',...Object.keys(tables)])
  valid(data.version===1 && data.format===format)
  return data
}

function unpack(session,data,digest) {
  const {db,head}=session, saved=data.head
  valid(saved && saved.snapshot===head.snapshot && saved.policyHash===head.policyHash &&
    saved.revision===head.revision && saved.variant==='default' && !head.k &&
    Number.isSafeInteger(saved.g) && saved.g>0 && Number.isSafeInteger(saved.k) && saved.k>=0 &&
    typeof saved.sourceChain==='string' && /^[0-9a-f]{64}$/.test(saved.sourceChain))
  for (const [name,[fields]] of Object.entries(tables)) {
    const keys=fields.split(',')
    const insert=db.prepare('INSERT INTO '+name+'('+fields+') VALUES('+keys.map(()=>'?').join(',')+')')
    valid(Array.isArray(data[name]))
    for (const row of data[name]) {
      schema(row,keys)
      if ('g' in row) valid(Number.isSafeInteger(row.g) && row.g>0 && row.g<=saved.g)
      insert.run(...keys.map(k=>row[k]))
    }
  }
  const {g,k,chain,sourceChain}=saved
  Object.assign(head,{g,k,chain,sourceChain})
  publish(db,head)
  valid(head.view===saved.view && pack(session).digest===digest)
  return {...metadata(head),digest,claims:data.claims.length}
}

function destination(root,input) {
  const file=path.resolve(input), parent=path.dirname(file)
  ensure(outside(root,file) && fs.realpathSync(parent)===parent &&
    !fs.lstatSync(file,{throwIfNoEntry:false}),'INVALID_DESTINATION','Use a new path outside the target under an existing directory')
  return file
}

export async function backup(root,args) {
  root=fs.realpathSync(root)
  const target=destination(root,args.out)
  const {bytes,digest,claims,meta}=await access(root,args,'check',session=>({...pack(session),meta:metadata(session.head)}))
  const temp=fs.mkdtempSync(path.join(path.dirname(target),'.invaria-save-'))
  try {
    const file=path.join(temp,'journal')
    fs.writeFileSync(file,bytes,{mode:0o600,flag:'wx',flush:true})
    fs.linkSync(file,target)
    return {...meta,digest,claims,bytes:bytes.length}
  } finally { fs.rmSync(temp,{recursive:true,force:true}) }
}

export async function restore(root,args) {
  root=fs.realpathSync(root)
  const state=destination(root,args.state)
  const data=readBundle(root,args)
  const stage=fs.mkdtempSync(path.join(path.dirname(state),'.invaria-rebuild-'))
  try {
    // Validate and commit on a private staging database. WAL is checkpointed
    // on the last close. Never merge into, rename over or delete a live state.
    const result=await access(root,{...args,state:stage},'restore',session=>unpack(session,data,args.digest))
    const db=path.join(stage,'index.sqlite')
    valid(!fs.existsSync(db+'-wal'))
    fs.mkdirSync(state,{mode:0o700})
    try { fs.linkSync(db,path.join(state,'index.sqlite')) }
    catch (error) {
      if (fs.readdirSync(state).length===0) fs.rmdirSync(state)
      throw error
    }
    return result
  } finally { fs.rmSync(stage,{recursive:true,force:true}) }
}

export function history(db,{offset=0,limit=10}) {
  const rows=db.prepare('SELECT * FROM events ORDER BY k DESC LIMIT ? OFFSET ?').all(limit+1,offset)
  const items=rows.slice(0,limit).map(({payload,...row})=>{
    const {signed,ids,task,reason,reasons}=JSON.parse(payload)
    return {...row,actor:signed?.actor ?? null,ids,task,reason:reason ?? signed?.action.reason,reasons}
  })
  return {items,...(rows.length>limit && {nextOffset:offset+limit})}
}
