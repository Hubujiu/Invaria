import { compare, capture, impact } from './impact.mjs'
import { backup, restore, history } from './transfer.mjs'
import { ensure } from './util.mjs'
import { access, metadata } from './index/store.mjs'
import { coverage, find, indexed, inspect, directories, fileAnchors } from './index/query.mjs'
import { queue, detail, workload, taskHistory } from './tasks.mjs'
import { decide, listClaims } from './ops/claims.mjs'
import { evaluate } from './ops/rules.mjs'
import { accepted } from './facts.mjs'
import { knowledge, reviewPacket } from './knowledge.mjs'
import { project, markdown, effects } from './ops/graph.mjs'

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
      Object.assign(measured.semantics,workload(db,policy))
      return measured
    }
    case 'directories': return directories(db,args)
    case 'anchors': return fileAnchors(db,args)
    case 'find':
      ensure(new Set(args.names).size===args.names.length,'INVALID_INPUT','Duplicate names')
      return find(db,head,args)
    case 'inspect': return inspect(db,args)
    case 'queue': return queue(db,policy,args)
    case 'task history': return taskHistory(db,args)
    case 'task':
    case 'task show': return detail(db,policy,args)
    case 'review': return reviewPacket(listClaims(db,policy,args).items[0],accepted(db),head.view)
    case 'knowledge': return knowledge(accepted(db),args)
    case 'effects': return effects(db,args)
    case 'claim list':
    case 'claim show': return listClaims(db,policy,args)
    case 'graph': return project(session,args)
    case 'export': {
      const graph = project(session,args), check = evaluate(session)
      return args.format === 'md' ? markdown(head,check,graph) : {check,graph}
    }
    case 'history': return history(db,args)
    case 'changes': {
      ensure(args.since<=head.g,'GENERATION_CHANGED','Future generation')
      const {limit=10,offset=0} = args
      const rows = db.prepare('SELECT key,g FROM changes WHERE g>? ORDER BY key LIMIT ? OFFSET ?').all(args.since,limit+1,offset)
      return {items:rows.slice(0,limit),...(rows.length>limit && {nextOffset:offset+limit})}
    }
    default: return decide(session,tool.name.replace(/^claim /,'').replace(' ','-'),args)
  }
}

export async function command(tool,args,root) {
  if (tool.name==='pr' || tool.name==='impact') return compare(root,args,tool.name==='pr')
  if (tool.name==='backup') return backup(root,args)
  if (tool.name==='restore') return restore(root,args)
  const mode = args.key ? 'mutate' : tool.name === 'check' ? 'check' :
    tool.name === 'sync' || (!args.view && (tool.execute || args.ref)) ? 'sync' : 'read'
  return access(root,args,mode,session=>{
    const result = read(session,tool,args)
    if (typeof result === 'string') return result
    if (args.impact) result.impact=impact(session.before,capture(session))
    return {...metadata(session.head),freshness:mode === 'read' ? 'as-of':'verified',...result}
  },args.impact ? capture:undefined)
}
