import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensure, hash } from '../util.mjs'
import { snapshot } from '../snapshot.mjs'
import { inventory, revision } from './inventory.mjs'
import { format, parse, language } from './parse.mjs'
import { resolveImport } from './resolve.mjs'
import { outside, policyFor } from '../policy.mjs'
import { refreshClaims, verifyKnowledge } from '../facts.mjs'
import { historicalRead } from './query.mjs'

const schema = `
  CREATE TABLE head(singleton INTEGER PRIMARY KEY CHECK(singleton=1),g INTEGER,scope TEXT,format TEXT,profile TEXT,meta TEXT);
  CREATE TABLE files(file TEXT PRIMARY KEY, mode TEXT, oid TEXT, bytes INTEGER, lang TEXT,
                     sha TEXT, syntax TEXT, issue TEXT, source TEXT, anchors TEXT, requests TEXT);
  CREATE TABLE symbols(file TEXT REFERENCES files ON DELETE CASCADE, pos INTEGER, name TEXT, sid TEXT, data TEXT,
                       PRIMARY KEY(file,pos)) WITHOUT ROWID;
  CREATE INDEX ids ON symbols(sid);
  CREATE INDEX names ON symbols(name,file,pos);
  CREATE TABLE links(file TEXT REFERENCES files ON DELETE CASCADE, pos INTEGER, target TEXT, gap TEXT, data TEXT,
                     PRIMARY KEY(file,pos)) WITHOUT ROWID;
  CREATE INDEX reverse_links ON links(target);
  CREATE TABLE changes(key TEXT PRIMARY KEY,g INTEGER) WITHOUT ROWID;
  CREATE TABLE claims(id TEXT PRIMARY KEY,task TEXT,author TEXT,submission TEXT,review TEXT,reviewer TEXT,
                      applicability TEXT,proof TEXT,reasons TEXT);
  CREATE TABLE dependencies(key TEXT,id TEXT REFERENCES claims,PRIMARY KEY(key,id)) WITHOUT ROWID;
  CREATE TABLE events(k INTEGER PRIMARY KEY,g INTEGER,kind TEXT,id TEXT,request TEXT UNIQUE,payload TEXT,chain TEXT);
  PRAGMA application_id=0x494e5658;
  PRAGMA user_version=2;`

function stateFile(root, state, create) {
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(),'.local','state')
  const dir = path.resolve(state ?? path.join(base,'invaria','m2',hash(root)))
  let parent = dir
  while (!fs.lstatSync(parent,{throwIfNoEntry:false})) parent = path.dirname(parent)
  ensure((!root || outside(root,dir)) && fs.realpathSync(parent) === parent,
    'INVALID_CACHE','Use a separate private state directory outside the repository')
  if (dir !== parent) {
    ensure(create,'INDEX_REQUIRED','No index. Run sync first.')
    fs.mkdirSync(dir,{recursive:true,mode:0o700})
  }
  const stat = fs.lstatSync(dir)
  ensure(stat.isDirectory() && !(stat.mode & 0o077) && fs.realpathSync(dir) === dir &&
    (!process.getuid || stat.uid === process.getuid()),'INVALID_CACHE','Use a private directory (0700)')
  const file = path.join(dir,'index.sqlite')
  for (const suffix of ['', '-wal','-shm','-journal']) {
    const s = fs.lstatSync(file+suffix,{throwIfNoEntry:false})
    ensure(!s || s.isFile() && s.nlink === 1 && (!process.getuid || s.uid === process.getuid()),
      'INVALID_CACHE','Unsafe state file')
  }
  return file
}

function open(file, write) {
  const fresh = !fs.existsSync(file)
  ensure(!fresh || write,'INDEX_REQUIRED','Run sync before reading a pinned view')
  const db = new DatabaseSync(file,{readOnly:!write,timeout:10000})
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON')
    if (fresh) {
      db.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE')
      if (!db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) db.exec(schema)
      db.exec('COMMIT')
    }
    ensure(db.prepare('PRAGMA user_version').get().user_version === 2 &&
      db.prepare('PRAGMA application_id').get().application_id === 0x494e5658,
      'INVALID_CACHE','Expected an Invaria index')
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

function readHead(db) {
  const row = db.prepare('SELECT * FROM head').get()
  if (!row) return
  // M2.1 and the first M3 have identical AST, identifier and resolution
  // semantics. Only this exact pair may advance to a new view in place.
  const upgrade = row.format==='2d5112415c44e10c751d5c4e46da58587b98f88847ba5e65408991713c48d1e4' &&
    format==='abf803553125433032d24820f224298ca107cda013ee04188dd168cc417fecf4'
  ensure(upgrade || row.format === format,'INVALID_CACHE','Different parser release. Use a new state directory.')
  return {...JSON.parse(row.meta),upgrade,g:row.g,scope:row.scope,profile:row.profile}
}

export function publish(db, head) {
  const {g,scope,profile,upgrade,...meta} = head
  head.view = meta.view = 'v_'+hash(JSON.stringify([format,g,head.snapshot,head.policyHash,profile,
    head.k,head.chain,head.sourceChain]),'base64url')
  db.prepare('INSERT OR REPLACE INTO head VALUES(1,?,?,?,?,?)').run(g,scope,format,profile,JSON.stringify(meta))
}

function fingerprints(symbols) {
  const keys = new Map()
  function add(key, value) { keys.set(key,(keys.get(key) ?? '')+value) }
  for (const s of symbols) {
    add('body:'+s.id,s.syntax)
    add('signature:'+s.id,s.signature)
    add('name:'+s.name,s.id)
  }
  return keys
}

// Phase 1 callers have a separate namespace. They cannot supply a filtered view to governance.
function scoped(root, args, allowEmpty) {
  const v = snapshot(root,args,allowEmpty)
  return {entries:v.entries,...v.meta,ignored:[]}
}

async function prepare(db, root, args, prior, legacy) {
  const trust = policyFor(root,args.policy ?? prior?.policyFile)
  const profile = args.profile ? hash(args.profile) : null
  const scope = hash(JSON.stringify([root,legacy,!!args.ref,args.src,args.include,args.exclude]))
  ensure(!prior || scope === prior.scope,'SCOPE_CHANGED','Use one state directory per workspace and source mode')
  ensure(!prior || prior.policyFile === null || prior.policyFile === trust.policyFile,
    'POLICY_CHANGED','The trusted policy location is pinned to this state')
  const old = new Map(db.prepare('SELECT file,oid,mode,sha,syntax,issue FROM files ORDER BY file').all().map(f=>[f.file,f]))
  const current = legacy ? scoped(root,args,!!prior) :
    inventory(root,{ref:args.ref,previous:args.full ? undefined : old})
  const {entries,snapshot:id,revision:rev,ignored} = current
  const changed = prior?.upgrade || prior?.snapshot !== id || profile !== prior?.profile || prior.policyHash !== trust.policyHash
  const g = (prior?.g ?? 0) + Number(changed)
  const next = {g,scope,profile,root,legacy,git:!!args.ref,snapshot:id,revision:rev,ignored,
    policyHash:trust.policyHash,policyFile:trust.policyFile, k:prior?.k ?? 0,chain:prior?.chain ?? null,
    sourceChain:changed ? hash(JSON.stringify([prior?.sourceChain,id,trust.policyHash,profile])) : prior.sourceChain}
  const dirty = new Set(), staged = new Map()
  if (prior && prior.profile !== profile) dirty.add('profile')
  if (prior && prior.policyHash !== trust.policyHash) dirty.add('policy')
  const before = db.prepare('SELECT sid,name,data FROM symbols WHERE file=? ORDER BY pos')
  let parsed=0, removed=0, relink=!!args.full
  const paths = new Map()
  for (const file of new Set([...entries.keys(),...old.keys()])) {
    const entry = entries.get(file), prev = old.get(file)
    if (!args.full && prev && entry && prev.sha === entry.sha && prev.mode === (entry.mode ?? '100644')) {
      paths.set(file,prev.issue)
      continue
    }
    const result = entry && await parse(file,entry)
    if (entry) paths.set(file,result.issue ?? null)
    if (prior && result?.syntax !== prev?.syntax) {
      dirty.add('file:'+file)
      if (prev?.issue || result?.issue) {
        dirty.add('coverage')
        if (!legacy && language(file)) dirty.add('unknown-syntax')
      }
      if (/(^|\/)(?:package\.json|[jt]sconfig[^/]*\.json|pyproject\.toml|.*\.lock|package-lock\.json)$/.test(file)) dirty.add('config')
      const was = fingerprints(before.all(file).map(r=>({id:r.sid,name:r.name,...JSON.parse(r.data)})))
      const now = fingerprints(result?.symbols ?? [])
      for (const key of new Set([...was.keys(),...now.keys()])) if (was.get(key) !== now.get(key)) dirty.add(key)
    }
    if (!prev || !entry || !!result.issue !== !!prev.issue) relink=true
    if (!entry) {
      staged.set(file,null)
      removed++
      continue
    }
    if (!result.issue) parsed++
    if (!legacy && result.issue === 'size') entry.text=null
    const groups = Map.groupBy(result.symbols,s=>s.id)
    const rows = result.symbols.map(({id,name,...data})=>{
      if (groups.get(id).length > 1) data.ambiguous=true
      return [file,data.bytes[0],name,id,JSON.stringify(data)]
    })
    staged.set(file,{rows,requests:result.imports,values:[file,entry.mode ?? '100644',entry.oid ?? null,
      entry.bytes,language(file),entry.sha,result.syntax,result.issue ?? null,entry.text,
      JSON.stringify(result.anchors),JSON.stringify(result.imports)]})
  }

  const links = new Map()
  if (!legacy && staged.size) {
    if (relink) for (const {file,requests} of db.prepare("SELECT file,requests FROM files WHERE requests!='[]'").iterate()) {
      if (!staged.has(file)) links.set(file,JSON.parse(requests))
    }
    for (const [file,row] of staged) if (row?.requests.length) links.set(file,row.requests)
    const existing = db.prepare('SELECT data FROM links WHERE file=? ORDER BY pos')
    const identity = e=>[e.kind,e.request,e.target,e.gap,e.candidates]
    for (const [file,requests] of links) {
      const resolved = requests.map(r=>resolveImport(file,r,paths))
      const previous = prior ? existing.all(file).map(r=>JSON.parse(r.data)) : []
      if (prior && JSON.stringify(previous.map(identity)) !== JSON.stringify(resolved.map(identity))) dirty.add('resolution:'+file)
      if (!staged.has(file) && JSON.stringify(previous) === JSON.stringify(resolved)) links.delete(file)
      else links.set(file,resolved)
    }
  }
  return {next,changed,dirty,staged,links,parsed,removed,trust}
}

function apply(db, prepared) {
  const {staged,links,dirty,next,changed} = prepared
  const remove = db.prepare('DELETE FROM files WHERE file=?')
  const fileRow = db.prepare('INSERT INTO files VALUES(?,?,?,?,?,?,?,?,?,?,?)')
  const symbolRow = db.prepare('INSERT INTO symbols VALUES(?,?,?,?,?)')
  for (const [file,entry] of staged) {
    remove.run(file)
    if (!entry) continue
    fileRow.run(...entry.values)
    for (const values of entry.rows) symbolRow.run(...values)
  }
  const reset = db.prepare('DELETE FROM links WHERE file=?')
  const save = db.prepare('INSERT INTO links VALUES(?,?,?,?,?)')
  for (const [file,rows] of links) {
    if (!staged.has(file)) reset.run(file)
    rows.forEach((link,i)=>save.run(file,i,link.target ?? null,link.gap ?? null,JSON.stringify(link)))
  }
  if (!changed) return
  const touch = db.prepare('INSERT OR REPLACE INTO changes VALUES(?,?)')
  for (const key of dirty) touch.run(key,next.g)
  const gaps = db.prepare('SELECT issue,count(*) AS n FROM files WHERE issue IS NOT NULL GROUP BY issue ORDER BY issue').all()
  next.gaps = Object.fromEntries(gaps.map(r=>[r.issue,r.n]))
  next.files = db.prepare('SELECT count(*) AS n FROM files').get().n
  next.symbols = db.prepare('SELECT count(*) AS n FROM symbols').get().n
  next.parsedFiles = next.files-gaps.reduce((n,r)=>n+r.n,0)
  prepared.stale = refreshClaims(db,next,staged,prepared.trust.policy)
  publish(db,next)
}


function checkInput(root, args, next, legacy) {
  if (legacy) return
  const valid = args.ref ? revision(root,args.ref) === next.revision : inventory(root,{verifyOnly:true}).snapshot === next.snapshot
  ensure(valid,'SOURCE_CHANGED','Source changed during sync. Retry with a stable workspace.')
  ensure(policyFor(root,next.policyFile).policyHash === next.policyHash,
    'POLICY_CHANGED','Trust input changed during sync')
}

export function metadata(head) {
  const {view,g,k,snapshot,revision,policyHash} = head
  return {view,g,k,snapshot,...(revision && {revision}),policyHash,variant:'default'}
}

// A read transaction pins head, trust, facts and projections together. Parsing
// runs before the write lock. Re-check the head and source before publication.
export async function access(root, args, mode, handler, observe) {
  const legacy = mode.startsWith('legacy')
  const read = mode.endsWith('read')
  root = root && fs.realpathSync(root)
  const allowInit = !legacy && mode!=='fixed-read' && !args.view
  const file = stateFile(root,args.state ?? args.cache,!read || allowInit)
  const init = !fs.existsSync(file) && allowInit
  const refresh = !read || init
  const db = open(file,refresh)
  try {
    db.exec('BEGIN')
    let head = readHead(db)
    if (mode==='restore') ensure(!head,'INVALID_CACHE','Restoration requires a new state')
    if (head) ensure(head.legacy === legacy && (!root || root === head.root),'SCOPE_CHANGED','Wrong workspace')
    ensure(args.g === undefined || args.g === (head?.g ?? 0),'GENERATION_CHANGED','Check the committed generation')
    const expected = args['expect-view']
    let stats, trust, before
    if (refresh) {
      ensure(!expected || head?.view === expected || mode === 'mutate','VIEW_CHANGED','Pinned view has changed')
      const prepared = await prepare(db,root,args,head,legacy)
      const {next,changed,parsed,removed,dirty} = prepared
      trust = prepared.trust
      if (observe && head) {
        const policy = head.policyHash===trust.policyHash ? trust.policy : null
        if (policy) verifyKnowledge(db,head,policy)
        before = observe({db,head,policy})
      }
      if (changed || args.full || mode === 'mutate') {
        db.exec('COMMIT; BEGIN IMMEDIATE')
        const latest = readHead(db)
        ensure(latest?.view === head?.view,legacy ? 'GENERATION_CHANGED':'VIEW_CHANGED','A newer view was published')
        checkInput(root,args,next,legacy)
        apply(db,prepared)
        if (changed) head = next
        if (changed && mode === 'mutate') {
          db.exec('COMMIT')
          ensure(false,'VIEW_CHANGED','Inputs changed. Inspect the new version before submitting.')
        }
      }
      stats = {parsed,removed,invalidated:dirty.size,stale:prepared.stale ?? 0}
    } else {
      ensure(head,'INVALID_CACHE','Run sync to initialize this state')
      ensure(!head.upgrade,'INDEX_REQUIRED','Run sync to advance this M2.1 index before reading.')
      trust = policyFor(root,head.policyFile)
      ensure(trust.policyHash === head.policyHash,'POLICY_CHANGED','Policy changed. Run sync before reading.')
      ensure(!args.ref || (head.git && revision(root,args.ref) === head.revision),'VIEW_CHANGED','Revision differs')
    }
    ensure(!args.view || args.view === head.view,'VIEW_CHANGED','Re-read the latest view')
    verifyKnowledge(db,head,trust.policy)
    const result = handler({db,head,root,policy:trust.policy,stats,before})
    if (mode==='restore') verifyKnowledge(db,head,trust.policy)
    if (['check','mutate','restore'].includes(mode)) checkInput(root,args,head,false)
    db.exec('COMMIT')
    if (mode === 'check') ensure(readHead(db).view === head.view,'VIEW_CHANGED','Concurrent knowledge change. Retry check.')
    return result
  } finally { db.close() }
}

export async function run(command,args) {
  const sync = command === 'sync'
  return access(sync && args.root,args,sync ? 'legacy-sync' : 'legacy-read',({db,head,stats})=>{
    if (!sync) return historicalRead(db,command,args,head)
    const {g,snapshot,revision,gaps,files,symbols} = head
    const {parsed,removed,invalidated} = stats
    return {g,snapshot,revision,...(Object.keys(gaps).length && {gaps}),files,symbols,parsed,removed,invalidated}
  })
}
