import { setTimeout as delay } from 'node:timers/promises'
import { resolveName, route, references, triage } from './navigation.mjs'
import { describe, policyPreview } from './policy.mjs'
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
import { report } from './reports.mjs'
import { project, effects } from './ops/graph.mjs'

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
      const variant=args.variant ?? 'default'
      const measured = {...coverage(db,head,policy,variant),variant}
      if (variant==='default') Object.assign(measured.semantics,workload(db,policy))
      else measured.semantics.reason='No reviewed facts for this variant'
      return measured
    }
    case 'directories': return directories(db,args)
    case 'anchors': return fileAnchors(db,policy,args)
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
    case 'resolve': return resolveName(session,args)
    case 'route': return route(session,args)
    case 'refs': return references(session,args)
    case 'triage': return triage(session,args)
    case 'graph': return project(session,args)
    case 'export': return report(session,args)
    case 'policy show': return {definition:head.policyHash ? describe(policy):null}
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

// Reconcile the same full inventory used by sync. Atomic saves, directory
// renames and lost filesystem notifications need no special event handler.
async function* watch(root,{state,policy,interval=250,count=Infinity}) {
  const controller=new AbortController()
  const stop=()=>controller.abort()
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  let previous, emitted=0
  try {
    while (!controller.signal.aborted) {
      try {
        const row=await access(root,{state,policy},'sync',session=>({
          ...metadata(session.head),...session.stats,files:session.head.files
        }))
        if (previous!==row.view) {
          yield {event:previous?'updated':'ready',...row,previous}
          previous=row.view
          if (++emitted>=count) return
        }
      } catch (error) {
        if (!['SOURCE_CHANGED','VIEW_CHANGED'].includes(error.code)) throw error
        yield {event:'retry',reason:error.code}
      }
      await delay(interval,undefined,{signal:controller.signal})
    }
  } catch (error) {
    if (error.name!=='AbortError') throw error
  } finally {
    process.off('SIGINT',stop)
    process.off('SIGTERM',stop)
  }
}

export async function indexedRead(tool,args,root) {
  return access(root,args,'fixed-read',session=>({
    ...metadata(session.head),freshness:'as-of',...read(session,tool,args)
  }))
}

export async function command(tool,args,root) {
  if (tool.name==='policy validate' || tool.name==='policy diff') return policyPreview(root,args)
  if (tool.name==='watch') return watch(root,args)
  if (tool.name==='pr' || tool.name==='impact') return compare(root,args,tool.name==='pr')
  if (tool.name==='backup') return backup(root,args)
  if (tool.name==='restore') return restore(root,args)
  const mode = args.key ? 'mutate' : tool.name === 'check' ? 'check' :
    tool.name === 'sync' || (!args.view && (tool.execute || args.ref)) ? 'sync' : 'read'
  return access(root,args,mode,session=>{
    const result = read(session,tool,args)
    if (typeof result === 'string' || args.format==='sarif') return result
    if (args.impact) result.impact=impact(session.before,capture(session))
    return {...metadata(session.head),freshness:mode === 'read' ? 'as-of':'verified',...result}
  },args.impact ? capture:undefined)
}
