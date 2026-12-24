import { ensure } from './util.mjs'
import { access, metadata } from './index/store.mjs'
import { coverage, find, indexed, inspect, directories, fileAnchors } from './index/query.mjs'
import { queue, detail } from './tasks.mjs'
import { decide, listClaims } from './ops/claims.mjs'
import { evaluate } from './ops/rules.mjs'
import { project, markdown } from './ops/graph.mjs'

function read(session,tool,args) {
  const {head,db,policy,stats} = session
  if (tool.execute) {
    ensure(!args.snapshot || args.snapshot === head.snapshot,'STALE_SNAPSHOT','Source changed. Collect the evidence again.')
    return tool.execute(indexed(db,head),args)
  }
  switch (tool.name) {
    case 'status':
    case 'sync':
      return {files:head.files,parsedFiles:head.parsedFiles,symbols:head.symbols,gaps:head.gaps,
        ignored:head.ignored.length,semanticCoverage:'open',...stats}
    case 'check': return evaluate(session)
    case 'coverage': {
      const measured = coverage(db,head,policy)
      const work = queue(db,policy,{limit:0})
      const statuses = db.prepare(`SELECT review,count(*) AS count FROM claims
        WHERE applicability='current' GROUP BY review ORDER BY review`).all()
      const counts = Object.fromEntries(statuses.map(r=>[r.review,r.count]))
      measured.semantics.directWriteQuestions = {known:work.total,confirmed:counts.confirmed ?? 0,
        proposed:counts.proposed ?? 0,open:work.total-(counts.confirmed ?? 0)-(counts.proposed ?? 0)}
      return measured
    }
    case 'directories': return directories(db,args)
    case 'anchors': return fileAnchors(db,args)
    case 'find':
      ensure(new Set(args.names).size===args.names.length,'INVALID_INPUT','Duplicate names')
      return find(db,head,args)
    case 'inspect': return inspect(db,args)
    case 'queue': return queue(db,policy,args)
    case 'task': return detail(db,policy,args.id)
    case 'claim list':
    case 'claim show': return listClaims(db,args)
    case 'graph': return project(db,args)
    case 'export': {
      const graph = project(db,args), check = evaluate(session)
      return args.format === 'md' ? markdown(head,check,graph) : {check,graph}
    }
    case 'changes': {
      ensure(args.since<=head.g,'GENERATION_CHANGED','Future generation')
      const {limit=10,offset=0} = args
      const rows = db.prepare('SELECT key,g FROM changes WHERE g>? ORDER BY key LIMIT ? OFFSET ?').all(args.since,limit+1,offset)
      return {items:rows.slice(0,limit),...(rows.length>limit && {nextOffset:offset+limit})}
    }
    default: return decide(session,tool.name.split(' ')[1],args)
  }
}

export async function command(tool,args,root) {
  const mode = args.key ? 'mutate' : tool.name === 'check' ? 'check' :
    tool.name === 'sync' || (!args.view && (tool.execute || args.ref)) ? 'sync' : 'read'
  return access(root,args,mode,session=>{
    const result = read(session,tool,args)
    if (typeof result === 'string') return result
    return {...metadata(session.head),freshness:mode === 'read' ? 'as-of':'verified',...result}
  })
}
