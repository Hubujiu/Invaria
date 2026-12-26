import fs from 'node:fs'
import { isBuiltin } from 'node:module'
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
export function protectedFile(root, input, secret, limit=512*1024, encoding='utf8') {
  const file = path.resolve(input), stat = fs.lstatSync(file)
  ensure(outside(root,file) && fs.realpathSync(file) === file && stat.isFile() && stat.nlink === 1 &&
    !(stat.mode & (secret ? 0o077 : 0o022)) && (!process.getuid || stat.uid === process.getuid()) &&
    stat.size <= limit,'UNTRUSTED_INPUT','Expected a private regular file outside the target')
  const fd = fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const s = fs.fstatSync(fd)
    ensure(s.dev === stat.dev && s.ino === stat.ino && s.ctimeMs === stat.ctimeMs,
      'UNTRUSTED_INPUT','Trust input changed')
    return fs.readFileSync(fd,encoding)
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

export const predicates = ['call','inject','route','read','write','flow','mapsTo','no-effect','summary']
function names(values,check) {
  valid(Array.isArray(values) && values.length<=32 && new Set(values).size===values.length)
  values.forEach(check)
}

// Only the first # separates the path. A member may have a literal private name, e.g. Cell.#value.
export function splitSymbol(ref) {
  const at=ref.indexOf('#')
  const name=ref.slice(at+1)
  const id=name.match(/@(s_[\w-]{43})$/)?.[1]
  return [ref.slice(0,at),id ? name.slice(0,-id.length-1) : name,id]
}

function binding(ref) {
  valid(typeof ref === 'string' && ref.includes('#'))
  const [file,name] = splitSymbol(ref)
  relative(file)
  valid(name && name.trim()===name && !name.includes('\0') && !name.includes('@') && !/(?:^|[^.])#|#(?:\.|$)/.test(name))
}

function locator(ref) {
  binding(ref)
  valid(ref.length<=2048)
}

export const questionKey = q=>hash(JSON.stringify([q.from,q.to,q.context,q.predicate,q.effect]),'base64url')

export function validateQuestion(q) {
  const required = ['id','from','to','predicate','context','question']
  schema(q,[...required,'via','watch','lookup','effect','exclusive','gaps'],required,'INVALID_POLICY')
  id(q.id)
  id(q.context)
  if (q.exclusive !== undefined) id(q.exclusive)
  locator(q.from)
  locator(q.to)
  valid(predicates.includes(q.predicate))
  valid(['no-effect','summary'].includes(q.predicate) ? ['read','write'].includes(q.effect) : q.effect===undefined)
  const text = s=>valid(typeof s==='string' && s.trim() && !s.includes('\0') && s.length<=2048)
  text(q.question)
  for (const [field,check] of [['via',locator],['watch',relative],['lookup',text],['gaps',text]]) {
    if (q[field]!==undefined) names(q[field],check)
  }
}

function allowed(actual,role) {
  return actual===role || actual==='both' && role!=='maintainer' || actual==='maintainer' && role==='reviewer'
}

// Legacy write policies without a review section retain their designated independent reviewer.
export function reviewFor(policy,fact) {
  const protectedKind = ['write','no-effect','summary'].includes(fact.predicate)
  if (protectedKind && (fact.schema===2 || policy.review || policy.questions.length)) {
    return {role:'maintainer',count:policy.review?.protected ?? 1}
  }
  return {role:'reviewer',count:1}
}

export function policyFor(root, location) {
  const raw = location ? strictJSON(protectedFile(root,location,false)) : {schema:4}
  const policy = {questions:[],modules:{},entities:{},forbidImports:{},rules:[],principals:{},domain:'**',
    requiredVariants:['default'],variants:{}, ...raw}
  schema(policy,['schema','domain','modules','entities','forbidImports','rules','requiredVariants','variants','principals','questions','review'],['schema'])
  valid(policy.schema === 4 && Array.isArray(policy.rules) &&
    [policy.modules,policy.entities,policy.forbidImports,policy.principals,policy.variants].every(isObject))
  names(policy.requiredVariants,id)
  valid(policy.requiredVariants.length)
  for (const [name,profile] of Object.entries(policy.variants)) {
    id(name)
    schema(profile,['aliases'])
    valid(isObject(profile.aliases))
    for (const [request,target] of Object.entries(profile.aliases)) {
      valid(/^[a-zA-Z0-9@_][-a-zA-Z0-9@_./]*$/.test(request) && !isBuiltin(request))
      relative(target)
    }
  }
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
    binding(entity.binding)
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
    const fields = (required=[],optional=[]) => schema(r,['id','kind',...required,...optional],['id','kind',...required],'INVALID_POLICY')
    valid(isObject(r))
    id(r.id)
    valid(!ids.has(r.id))
    switch (r.kind) {
      case 'ownerWrite':
        fields(['entity'])
        id(r.entity)
        break
      case 'onlyImports':
        fields(['from','allow'])
        pattern(r.from)
        names(r.allow,p=>{ if (!/^node:[a-z0-9_/.-]+$/i.test(p)) pattern(p) })
        break
      case 'layers':
        fields(['order'],['adjacent'])
        valid(Array.isArray(r.order) && r.order.length>=2 && r.order.every(a=>Array.isArray(a) && a.length))
        names(r.order.flat(),id)
        valid(r.adjacent===undefined || typeof r.adjacent==='boolean')
        break
      case 'forbidDependency':
        fields(['from','to'])
        id(r.from)
        id(r.to)
        valid(r.from!==r.to)
        break
      case 'entrypoints':
        fields(['module','paths'])
        id(r.module)
        names(r.paths,relative)
        valid(r.paths.length)
        break
      case 'noCycles':
        fields()
        break
      default: valid(false)
    }
    ids.add(r.id)
  }
  valid(Array.isArray(policy.questions) && new Set(policy.questions.map(q=>q?.id)).size===policy.questions.length)
  const exclusive = new Map(), assigned = new Set()
  for (const q of policy.questions) {
    validateQuestion(q)
    valid(!assigned.has(questionKey(q)))
    assigned.add(questionKey(q))
    valid(!/^(?:task_|t_|q_|agent_)/.test(q.id))
    if (q.exclusive) {
      const scope = JSON.stringify([q.from,q.predicate,q.context,q.effect])
      valid(!exclusive.has(q.exclusive) || exclusive.get(q.exclusive)===scope)
      exclusive.set(q.exclusive,scope)
    }
  }
  if (policy.review!==undefined) {
    schema(policy.review,['protected'])
    valid([1,2].includes(policy.review.protected))
  }
  const keys = new Set()
  for (const [name,person] of Object.entries(policy.principals)) {
    id(name)
    schema(person,['role','publicKey'])
    valid(['analyst','reviewer','both','maintainer'].includes(person.role) && typeof person.publicKey === 'string')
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
    p.publicKey === publicId(pub) && allowed(p.role,role))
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
  ensure(allowed(actorKey.role,role) && verify(null,Buffer.from(JSON.stringify(action)),key,
    Buffer.from(signature,'base64')),'INVALID_HISTORY','Invalid or unauthorized event signature')
}

export function describe(policy) {
  const principals=Object.fromEntries(Object.entries(policy.principals).map(([name,{role,publicKey}])=>
    [name,{role,fingerprint:hash(Buffer.from(publicKey,'base64'))}]))
  return {...policy,principals}
}

// Trust rotation remains an operator action. Comparing protected files here
// neither replaces the pinned path nor promotes changes from the target.
export function policyPreview(root,{policy:input,against}) {
  root=fs.realpathSync(root)
  const current=policyFor(root,input)
  if (!against) return {valid:true,policyHash:current.policyHash,definition:describe(current.policy)}
  const next=policyFor(root,against)
  const left=describe(current.policy), right=describe(next.policy)
  const changes=Object.keys(left).filter(k=>JSON.stringify(left[k])!==JSON.stringify(right[k]))
    .map(field=>({field,before:left[field],after:right[field]}))
  for (const field of Object.keys(right)) if (!Object.hasOwn(left,field)) changes.push({field,after:right[field]})
  return {policyHash:current.policyHash,nextPolicyHash:next.policyHash,changes,
    invalidatesCurrentClaims:current.policyHash!==next.policyHash}
}
