import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { snapshot } from '../snapshot.mjs'
import { context } from '../evidence.mjs'
import { ensure, hash } from '../util.mjs'
import { format, parse } from './parse.mjs'

const schema = `
  CREATE TABLE head(singleton INTEGER PRIMARY KEY CHECK(singleton=1), g INTEGER, scope TEXT, format TEXT, profile TEXT, meta TEXT);
  CREATE TABLE files(file TEXT PRIMARY KEY, sha TEXT, syntax TEXT, issue TEXT, source TEXT, anchors TEXT);
  CREATE TABLE symbols(file TEXT REFERENCES files ON DELETE CASCADE, pos INTEGER, name TEXT, sid TEXT, data TEXT,
                       PRIMARY KEY(file,pos)) WITHOUT ROWID;
  CREATE INDEX ids ON symbols(sid);
  CREATE INDEX names ON symbols(name,file,pos);
  CREATE TABLE changes(key TEXT PRIMARY KEY, g INTEGER) WITHOUT ROWID;
  PRAGMA application_id=0x494e5658;
  PRAGMA user_version=1;`

// The operator chooses a private cache outside the source tree. Never adopt an existing foreign database.
function open(cache, root) {
  const dest = path.resolve(cache)
  const dir = path.join(fs.realpathSync(path.dirname(dest)),path.basename(dest))
  if (root) {
    const rel = path.relative(root,dir)
    ensure(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel),
      'INVALID_CACHE', 'Keep the cache outside the target')
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, {mode:0o700})
  }
  const stat = fs.lstatSync(dir)
  ensure(fs.realpathSync(dir) === dir && stat.isDirectory() && !(stat.mode & 0o077) &&
    (!process.getuid || stat.uid === process.getuid()), 'INVALID_CACHE', 'Use a private directory (0700)')
  const file = path.join(dir,'index.sqlite')
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const s = fs.lstatSync(file + suffix, {throwIfNoEntry:false})
    ensure(!s || s.isFile() && s.nlink === 1 && (!process.getuid || s.uid === process.getuid()),
      'INVALID_CACHE', 'Unsafe cache file')
  }
  const fresh = root && !fs.existsSync(file)
  return {db:new DatabaseSync(file,{readOnly:!root,timeout:3000}),fresh}
}

const decode = row => ({id:row.sid,name:row.name,...JSON.parse(row.data)})

function fingerprints(symbols) {
  const keys = new Map()
  function add(key, value) {
    keys.set(key, (keys.get(key) ?? '') + value)
  }
  for (const s of symbols) {
    add('body:' + s.id, s.syntax)
    add('signature:' + s.id, s.signature)
    add('name:' + s.name, s.id)
  }
  return keys
}

// Keep the last generation that invalidated each dependency, including deleted keys.
// A later A → B → A source edit cannot erase the intervening invalidation.
async function sync(db, root, args, head) {
  const view = snapshot(root,args,!!head)
  const scope = hash(JSON.stringify([root,view.roots,args.include,args.exclude,!!args.ref]))
  ensure(!head || scope === head.scope, 'SCOPE_CHANGED', 'Use one cache per project, scope and source mode')
  const prior = head ? JSON.parse(head.meta) : null
  const profile = args.profile ? hash(args.profile) : null
  const profileChanged = head && head.profile !== profile
  const g = (head?.g ?? 0) + Number(prior?.snapshot !== view.meta.snapshot || profileChanged)
  const old = new Map(db.prepare('SELECT file,sha,syntax,issue FROM files').all().map(f=>[f.file,f]))
  const before = db.prepare('SELECT sid,name,data FROM symbols WHERE file=? ORDER BY pos')
  const remove = db.prepare('DELETE FROM files WHERE file=?')
  const save = db.prepare('INSERT INTO files VALUES(?,?,?,?,?,?)')
  const insert = db.prepare('INSERT INTO symbols VALUES(?,?,?,?,?)')
  const touch = db.prepare('INSERT OR REPLACE INTO changes VALUES(?,?)')
  const dirty = new Set()
  if (profileChanged) dirty.add('profile')
  let parsed = 0, removed = 0
  for (const file of new Set([...view.files,...old.keys()])) {
    const entry = view.entries.get(file), prev = old.get(file)
    if (!args.full && entry?.sha === prev?.sha) continue
    const next = entry && await parse(file,entry)
    if (head && next?.syntax !== prev?.syntax) {
      dirty.add('file:' + file)
      if (prev?.issue || next?.issue) dirty.add('coverage')
      const was = fingerprints(before.all(file).map(decode))
      const now = fingerprints(next?.symbols ?? [])
      for (const key of new Set([...was.keys(),...now.keys()])) if (was.get(key) !== now.get(key)) dirty.add(key)
    }
    if (prev) remove.run(file)
    if (!entry) { removed++; continue }
    if (!next.issue) parsed++
    save.run(file,entry.sha,next.syntax,next.issue ?? null,entry.text,JSON.stringify(next.anchors))
    const groups = Map.groupBy(next.symbols,s=>s.id)
    for (const s of next.symbols) {
      const {id,name,...data} = s
      if (groups.get(id).length > 1) data.ambiguous = true
      insert.run(file,s.bytes[0],name,id,JSON.stringify(data))
    }
  }
  for (const key of dirty) touch.run(key,g)
  const gaps = db.prepare('SELECT issue,count(*) AS n FROM files WHERE issue IS NOT NULL GROUP BY issue').all()
  const meta = {...view.meta, ...(gaps.length && {gaps:Object.fromEntries(gaps.map(r=>[r.issue,r.n]))})}
  if (g !== head?.g) db.prepare('INSERT OR REPLACE INTO head VALUES(1,?,?,?,?,?)').run(g,scope,format,profile,JSON.stringify(meta))
  const {n:symbols} = db.prepare('SELECT count(*) AS n FROM symbols').get()
  return {g,...meta,files:view.files.length,symbols,parsed,removed,invalidated:dirty.size}
}

function read(db, command, args, head) {
  const meta = JSON.parse(head.meta)
  ensure(args.snapshot === meta.snapshot,'STALE_SNAPSHOT','Pass the pinned snapshot returned by sync')
  const load = db.prepare('SELECT source AS text FROM files WHERE file=?')
  const cached = new Map()
  function get(file) {
    if (!cached.has(file)) cached.set(file,load.get(file))
    return cached.get(file)
  }
  if (command === 'context') {
    const {gaps,...snapshot} = meta
    return {...snapshot,...context({entries:{get}},args)}
  }
  const {limit = 10,offset = 0} = args
  const page = {g:head.g,...meta}
  let items
  if (command === 'find' || command === 'slice') {
    const slice = command === 'slice', field = slice ? 'sid' : 'name'
    ensure(!slice || args.id,'INVALID_CITATION','A unique symbol ID is required')
    const keys = slice ? [args.id] : args.names ?? [args.name]
    const owner = args.owner ? JSON.stringify(args.owner.split('.')) : null
    const rows = db.prepare(`SELECT file,sid,name,data FROM symbols WHERE `+field+` IN (`+keys.map(()=>'?').join(',')+`)
      AND (? IS NULL OR json_extract(data,'$.owner')=?) ORDER BY file,pos LIMIT ? OFFSET ?`)
    let bytes = 0
    items = rows.all(...keys,owner,owner,limit+1,offset).map((row,i)=>{
      const {file} = row
      const {owner,kind,span,ambiguous,...detail} = decode(row)
      const hit = {file,owner,kind,span,...(ambiguous && {ambiguous})}
      ensure(!slice || !ambiguous, 'INVALID_CITATION', 'Ambiguous symbol')
      if (ambiguous) { detail.group = detail.id; delete detail.id }
      if (keys.length > 1) hit.name = detail.name
      if (args.details || slice) Object.assign(hit,detail)
      if ((args.source || slice) && i < limit) {
        const [start,body,end] = detail.bytes
        const entry = get(file)
        entry.buffer ??= Buffer.from(entry.text)
        const lo = args.source === 'body' ? body : start
        const hi = args.source === 'signature' ? body ?? end : end
        bytes += lo === null ? 0 : hi - lo
        ensure(bytes <= 32768, 'CONTEXT_LIMIT', 'Use find without --source, then context for a smaller range')
        hit.source = lo === null ? null : entry.buffer.toString('utf8',lo,hi)
      }
      return hit
    })
    ensure(!slice || items.length === 1, 'INVALID_CITATION', 'Unknown or ambiguous symbol. Run find --details again')
  } else if (command === 'anchors') {
    const row = db.prepare('SELECT anchors,issue FROM files WHERE file=?').get(args.file)
    ensure(row, 'INVALID_CITATION', 'File outside snapshot')
    if (row.issue) page.issue = row.issue
    items = JSON.parse(row.anchors).slice(offset,offset+limit+1)
  } else {
    ensure(args.since <= head.g, 'GENERATION_CHANGED', 'Future generation')
    items = db.prepare('SELECT key,g FROM changes WHERE g>? ORDER BY key LIMIT ? OFFSET ?').all(args.since,limit+1,offset)
  }
  return {...page,items:items.slice(0,limit),...(items.length > limit && {nextOffset:offset+limit})}
}

export async function run(command,args) {
  const root = command === 'sync' && fs.realpathSync(args.root)
  const {db,fresh} = open(args.cache,root)
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON')
    if (fresh) db.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;' + schema + 'COMMIT')
    const version = db.prepare('PRAGMA user_version').get().user_version
    const id = db.prepare('PRAGMA application_id').get().application_id
    ensure(id === 0x494e5658 && version === 1, 'INVALID_CACHE', 'Expected an Invaria index')
    db.exec(root ? 'BEGIN IMMEDIATE' : 'BEGIN')
    const head = db.prepare('SELECT * FROM head').get()
    ensure(head ? head.format === format : root,'INVALID_CACHE','Use a new cache for this parser version')
    ensure(args.g === undefined || args.g === (head?.g ?? 0),'GENERATION_CHANGED','Check the committed generation')
    const result = root ? await sync(db,root,args,head) : read(db,command,args,head)
    db.exec('COMMIT')
    return result
  } finally { db.close() } // SQLite rolls back any uncommitted writes.
}
