import fs from 'node:fs'
import path from 'node:path'
import { createPublicKey, createPrivateKey, sign, verify } from 'node:crypto'
import { ensure, hash, isObject, strictJSON } from './util.mjs'

export function schema(row, keys, required = keys, code = 'INVALID_INPUT') {
  ensure(isObject(row) && Object.keys(row).every(k=>keys.includes(k)) &&
    required.every(k=>Object.hasOwn(row,k)),code,'Expected fields: '+keys.join(', '))
}

export function outside(root, dest) {
  const rel = path.relative(root,dest)
  return rel === '..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel)
}

// Trust is supplied by the operator, never by the scanned tree. A malicious
// process running as the operator is outside the local trust boundary.
function protectedFile(root, input, secret) {
  const file = path.resolve(input), stat = fs.lstatSync(file)
  ensure(outside(root,file) && fs.realpathSync(file) === file && stat.isFile() && stat.nlink === 1 &&
    !(stat.mode & (secret ? 0o077 : 0o022)) && (!process.getuid || stat.uid === process.getuid()) &&
    stat.size <= 512*1024,'UNTRUSTED_INPUT','Expected a private regular file outside the target')
  const fd = fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const s = fs.fstatSync(fd)
    ensure(s.dev === stat.dev && s.ino === stat.ino && s.ctimeMs === stat.ctimeMs,
      'UNTRUSTED_INPUT','Trust input changed')
    return fs.readFileSync(fd,'utf8')
  } finally { fs.closeSync(fd) }
}

function valid(ok) {
  ensure(ok,'INVALID_POLICY','Invalid architecture policy. Use schema 4 and supported, literal scopes.')
}
function id(s) { valid(typeof s === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(s)) }
function relative(s) {
  valid(typeof s === 'string' && s.length <= 2048 && !/[\\\0:#*?]/.test(s) &&
    s.split('/').every(p=>p && p !== '.' && p !== '..'))
}
function pattern(s) {
  if (s !== '**') relative(typeof s === 'string' ? s.replace(/\/\*\*$/,'') : s)
}
export const matches = (file, pattern) => pattern === '**' ||
  (pattern.endsWith('/**') ? file.startsWith(pattern.slice(0,-2)) : file === pattern)
export function moduleFor(policy, file) {
  const owners = Object.entries(policy.modules).filter(([,paths])=>
    [paths].flat().some(p=>file === p || file.startsWith(p+'/')))
  return owners.length === 1 ? owners[0][0] : null
}

export function policyFor(root, location) {
  const raw = location ? strictJSON(protectedFile(root,location,false)) : {schema:4}
  const policy = {modules:{},entities:{},forbidImports:{},rules:[],principals:{},domain:'**',
    requiredVariants:['default'], ...raw}
  schema(policy,['schema','domain','modules','entities','forbidImports','rules','requiredVariants','principals'])
  valid(policy.schema === 4 && Array.isArray(policy.rules) &&
    [policy.modules,policy.entities,policy.forbidImports,policy.principals].every(isObject))
  valid(Array.isArray(policy.requiredVariants) && policy.requiredVariants.length)
  policy.requiredVariants.forEach(id)
  pattern(policy.domain)
  for (const [name,spec] of Object.entries(policy.modules)) {
    id(name)
    const paths = [spec].flat()
    valid(paths.length)
    paths.forEach(relative)
  }
  for (const [name,entity] of Object.entries(policy.entities)) {
    id(name)
    schema(entity,['binding','owner','public'],['binding','owner'])
    id(entity.owner)
    valid(typeof entity.binding === 'string' && entity.binding.split('#').length === 2)
    const [file,symbol] = entity.binding.split('#')
    relative(file)
    valid(symbol && symbol.trim() === symbol)
    if (entity.public !== undefined) valid(Array.isArray(entity.public) && entity.public.every(v=>typeof v === 'string'))
  }
  const ids = new Set()
  for (const [name,spec] of Object.entries(policy.forbidImports)) {
    id(name)
    schema(spec,['from','to','except'],['from','to'])
    pattern(spec.from)
    if (!/^node:[a-z0-9_/.-]+$/i.test(spec.to)) pattern(spec.to)
    if (spec.except !== undefined) {
      valid(Array.isArray(spec.except))
      spec.except.forEach(relative)
    }
    ids.add(name)
  }
  for (const r of policy.rules) {
    schema(r,['id','kind','entity'])
    id(r.id)
    id(r.entity)
    valid(r.kind === 'ownerWrite' && !ids.has(r.id))
    ids.add(r.id)
  }
  const keys = new Set()
  for (const [name,person] of Object.entries(policy.principals)) {
    id(name)
    schema(person,['role','publicKey'])
    valid(['analyst','reviewer','both'].includes(person.role) && typeof person.publicKey === 'string')
    const key = createPublicKey({key:Buffer.from(person.publicKey,'base64'),format:'der',type:'spki'})
    valid(key.asymmetricKeyType === 'ed25519' && person.publicKey === publicId(key) && !keys.has(person.publicKey))
    keys.add(person.publicKey)
  }
  return {policy,policyFile:location ? path.resolve(location) : null,policyHash:location ? hash(JSON.stringify(raw)) : null}
}

const publicId = key => key.export({format:'der', type:'spki'}).toString('base64')

export function attest(root, policy, keyFile, role, action) {
  const key = createPrivateKey(protectedFile(root,keyFile,true))
  const pub = createPublicKey(key)
  const entry = Object.entries(policy.principals).find(([,p])=>
    p.publicKey === publicId(pub) && (p.role === role || p.role === 'both'))
  ensure(entry && key.asymmetricKeyType === 'ed25519','UNAUTHORIZED','No trusted '+role+' key')
  const bytes = Buffer.from(JSON.stringify(action))
  const signature = sign(null,bytes,key)
  ensure(verify(null,bytes,pub,signature),'UNAUTHORIZED','Signature verification failed')
  return {actor:entry[0],signature:signature.toString('base64'),action}
}


export function verifyAttestation(policy, receipt, role) {
  const {actor,action,signature} = receipt
  ensure(Object.hasOwn(policy.principals,actor),'INVALID_HISTORY','Unknown signing principal')
  const actorKey = policy.principals[actor]
  const key = createPublicKey({key:Buffer.from(actorKey.publicKey,'base64'),format:'der',type:'spki'})
  ensure([role,'both'].includes(actorKey.role) && verify(null,Buffer.from(JSON.stringify(action)),key,
    Buffer.from(signature,'base64')),'INVALID_HISTORY','Invalid or unauthorized event signature')
}
