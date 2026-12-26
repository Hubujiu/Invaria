import { ensure, hash } from '../util.mjs'
import { context, lineBreaks } from '../evidence.mjs'
import { structure } from '../architecture.mjs'
import { moduleFor } from '../policy.mjs'

const decode = row => ({id:row.sid,name:row.name,...JSON.parse(row.data)})

export function historicalRead(db, command, args, head) {
  const meta = {snapshot:head.snapshot,revision:head.revision,...(Object.keys(head.gaps).length && {gaps:head.gaps})}
  ensure(args.snapshot === meta.snapshot,'STALE_SNAPSHOT','Pass the pinned snapshot returned by sync')
  const load = db.prepare('SELECT source AS text,lang FROM files WHERE file=?')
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
      else if (args.locate) {
        hit.name = detail.name
        if (ambiguous) hit.group = detail.group
        else hit.id = detail.id
      }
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



export function indexed(db,head) {
  const load = db.prepare('SELECT source AS text,lang FROM files WHERE file=?')
  let rows
  function manifest() {
    rows ??= new Map(db.prepare('SELECT file,bytes,sha,issue,mode,lang FROM files ORDER BY file').all().map(r=>[r.file,r]))
    return rows
  }
  return {
    roots:['.'],entries:{get:file=>load.get(file)},meta:{snapshot:head.snapshot,revision:head.revision},
    get files() { return [...manifest().keys()] },
    get total() { return [...manifest().values()].reduce((sum,r)=>sum+r.bytes,0) },
    describe:file=>manifest().get(file)
  }
}

export function symbolsFor(db,file) {
  return db.prepare('SELECT file,name,sid,data FROM symbols WHERE file=? ORDER BY pos').all(file)
    .map(r=>({file,...decode(r)}))
}

export function symbol(db,id) {
  const rows = db.prepare('SELECT file,name,sid,data FROM symbols WHERE sid=? LIMIT 2').all(id)
  ensure(rows.length === 1,'INVALID_CITATION','Unknown or ambiguous symbol. Use find again.')
  return {file:rows[0].file,...decode(rows[0])}
}

export function sourceFor(db,file) {
  const r = db.prepare('SELECT source,sha,lang,anchors FROM files WHERE file=?').get(file)
  ensure(r?.source != null && hash(r.source) === r.sha,'INVALID_CITATION','Cannot verify source '+file)
  const lines = [0]
  const eol = lineBreaks(r)
  for (const match of r.source.matchAll(eol)) lines.push(match.index+match[0].length)
  const offset=(line,column)=>lines[line-1]+column-1
  function quote(role,span,withText=false) {
    const [a,b,c,d] = span
    const start=offset(a,b), end=offset(c,d)
    ensure(start >= 0 && end > start && end <= r.source.length,'INVALID_CITATION','Bad anchor')
    const text=r.source.slice(start,end), byte=Buffer.byteLength(r.source.slice(0,start))
    return {role,file,sha:r.sha,span,bytes:[byte,byte+Buffer.byteLength(text)],digest:hash(text),
      ...(withText && {source:text})}
  }
  return {text:r.source,sha:r.sha,anchors:JSON.parse(r.anchors),quote,offset}
}

export function within(inner,outer) {
  const [a,b,c,d] = inner, [e,f,g,h] = outer
  return (a>e || a===e && b>=f) && (c<g || c===g && d<=h)
}

export function inspect(db,args) {
  const s = symbol(db,args.id)
  const {text,sha,anchors,quote} = sourceFor(db,s.file)
  const [start,body,end] = s.bytes
  const from = args.part === 'body' ? body : start
  const to = args.part === 'signature' ? body ?? end : end
  ensure(from !== null,'INVALID_CITATION','This declaration has no body')
  ensure(to-from <= 32768,'CONTEXT_LIMIT','Use context or read for a smaller range')
  const source = Buffer.from(text).toString('utf8',from,to)
  const hit = {symbol:s,sha,part:args.part ?? 'full',bytes:[from,to],digest:hash(source),source}
  if (args.anchors) {
    const rows = anchors.filter(([, ...span])=>within(span,s.span))
    const {offset=0,limit=10}=args
    hit.anchors = rows.slice(offset,offset+limit).map(([role,...span])=>quote(role,span))
    hit.total=rows.length
    if (rows.length>offset+limit) hit.nextOffset=offset+limit
  }
  return hit
}

export function find(db,head,args) {
  const {items,nextOffset} = historicalRead(db,'find',{...args,snapshot:head.snapshot,locate:true},head)
  return {items,...(nextOffset && {nextOffset})}
}

export function coverage(db,head,policy,variant='default') {
  const rows = db.prepare(`SELECT lang,coalesce(issue,'parsed') AS state,count(*) AS files,sum(bytes) AS bytes
    FROM files GROUP BY lang,issue ORDER BY lang,issue`).all()
  const dependencies = [...Map.groupBy(structure(db,policy,variant).links,l=>l.gap ?? 'resolved')]
    .sort(([a],[b])=>a<b?-1:1).map(([state,rows])=>({state,count:rows.length}))
  const claims = variant!=='default' ? [] : db.prepare('SELECT applicability,review,count(*) AS count FROM claims GROUP BY 1,2 ORDER BY 1,2').all()
  const modules = Object.entries(policy.modules).map(([name,paths])=>
    ({name,paths:[paths].flat(),files:0,parsedFiles:0,entities:Object.entries(policy.entities).filter(([,e])=>e.owner===name).map(([k])=>k)}))
  const unassigned = {name:null,files:0,parsedFiles:0}
  const byName = new Map(modules.map(m=>[m.name,m]))
  for (const {file,issue} of db.prepare('SELECT file,issue FROM files').iterate()) {
    const group = byName.get(moduleFor(policy,file)) ?? unassigned
    group.files++
    if (!issue) group.parsedFiles++
  }
  if (unassigned.files) modules.push(unassigned)
  return {files:head.files,parsedFiles:head.parsedFiles,symbols:head.symbols,syntax:rows,dependencies,
    ignored:head.ignored,modules,semantics:{claims,completion:'open',reason:'Assigned questions and reviewed witnesses cannot close undiscovered implementation paths'}}
}


export function directories(db,{path='',limit=10,offset=0}) {
  const byDir = new Map()
  for (const {file,bytes,issue} of db.prepare('SELECT file,bytes,issue FROM files ORDER BY file').iterate()) {
    if (path && !file.startsWith(path+'/')) continue
    const start = path ? path.length+1 : 0, end = file.indexOf('/',start)
    if (end<0) continue
    const dir = file.slice(0,end)
    if (!byDir.has(dir)) byDir.set(dir,{dir,files:0,parsedFiles:0,bytes:0})
    const row = byDir.get(dir)
    row.files++
    row.parsedFiles+=Number(!issue)
    row.bytes+=bytes
  }
  const items = [...byDir.values()].slice(offset,offset+limit)
  return {path,items,total:byDir.size,offset,...(offset+limit<byDir.size && {nextOffset:offset+limit})}
}

export function fileAnchors(db,{file,role,offset=0,limit=10}) {
  const row = db.prepare('SELECT issue,sha,mode,bytes,lang FROM files WHERE file=?').get(file)
  ensure(row,'INVALID_CITATION','File outside this view')
  if (row.issue) return {file,...row,items:[],total:0}
  const {quote,anchors} = sourceFor(db,file)
  const links = db.prepare('SELECT data FROM links WHERE file=? ORDER BY pos').all(file).map(r=>JSON.parse(r.data))
  const all = anchors.filter(a=>!role || role === a[0])
  let remaining = 32768
  const items = all.slice(offset,offset+limit).map(([kind,...span])=>{
    const e = quote(kind,span,true)
    const length = e.bytes[1]-e.bytes[0]
    if (length>remaining) {
      delete e.source
      e.truncated=true
    } else remaining-=length
    if (['import','export','call'].includes(kind)) {
      const matching = links.filter(l=>l.digest===e.digest && l.span.every((n,i)=>span[i]===n))
      if (matching.length) e.dependencies=matching
    }
    return e
  })
  return {file,...row,items,total:all.length,...(offset+limit<all.length && {nextOffset:offset+limit})}
}
