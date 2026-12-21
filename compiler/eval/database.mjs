// Recompile each probe with the current analyzers. Archived row hooks and
// executed SQL stay external to the analysis and are checked separately.
import assert from 'node:assert/strict'
import { compile } from '../model.mjs'
import { reviewExtractor } from '../facts.mjs'
import { fixture } from '../test/boundary-cases.mjs'
import * as orm from '../test/sqlalchemy-cases.mjs'
import * as asyncORM from '../test/async-sqlalchemy-cases.mjs'
import * as kysely from '../test/kysely-cases.mjs'
import * as tags from '../test/tag-cases.mjs'
import * as builder from '../test/builder-cases.mjs'
import * as knex from '../test/knex-cases.mjs'
import * as drizzle from '../test/drizzle-cases.mjs'
import * as aio from '../test/aiosqlite-cases.mjs'
import * as jdbc from '../test/jdbc-cases.mjs'
import * as go from '../test/gosql-cases.mjs'
import * as rust from '../test/rusqlite-cases.mjs'
import { nativeSources,nativeSQL } from '../test/native-sql-cases.mjs'
import { injected } from '../test/opaque-clients.mjs'
import { hash } from '../snapshot.mjs'

function reader(input) {
  const extract=reviewExtractor()
  return change=>{
    const sources={...input.sources,...change}
    return compile({...input,sources},extract(sources,input.analysis,input.sourceRoots))
  }
}

export function database(record) {
  const input=fixture('sqlalchemy').input,run=reader(input)
  function observe(name,c,m,file,effects,issues,individual=false) {
    const id='database/'+name+'/'+c.id
    const classification=issues.some(d=>d.status==='unknown')?'review':
      effects.some(a=>a.kind==='write')?'write':effects.length?'read':'none'
    assert.equal(classification,c.expect,id)
    if(c.expect==='write'){
      assert.deepEqual(issues.map(d=>d.rule),['OWNER_WRITE'],id)
      const writes=effects.filter(a=>a.kind==='write')
      assert.equal(writes.length,1,id)
      const [a]=writes
      assert.deepEqual([a.binding,a.file,a.line,a.column],
        [jdbc.table,issues[0].file,issues[0].line,issues[0].column],id)
    }
    if(c.expect==='review')assert(issues.every(d=>d.status==='unknown') && !effects.some(a=>a.kind==='write'),id)
    const sites=effects.map(a=>[a.kind,a.method,a.line,a.column,
      ...(name==='async-sqlalchemy'?[a.proof.origin?.line??null]:[])])
    const gate=issues.map(d=>individual?d.rule:[d.rule,d.line,d.column])
    // Use the exact source from the compiled model, including the full
    // function when preparation or lazy construction never executes.
    const fn=m.facts.symbols.find(s=>s.id===file+'#'+c.id)
    assert(fn,id+' missing source symbol')
    const code=m.sources[file].split('\n').slice(fn.line-1,fn.end).join('\n')
    const marks=issues.map(d=>[d.rule,d.line,d.column])
    const primary=issues[0]??effects[0]
    const proof=primary?.proof
    const snippet={file,line:fn.line,code,sha256:hash(JSON.stringify([file,fn.line,code])),marks}
    if(proof){
      snippet.detail=proof.detail
      if(proof.origin){
        const {file,line,column}=proof.origin
        snippet.origin={file,line,column}
      }
    }
    record(id,{classification,sites,gate},{snippet})
  }
  function individual(name,c,file,body) {
    const m=run({[file]:body})
    observe(name,c,m,file,m.facts.accesses.filter(a=>a.file===file && (name!=='kysely' || a.from===file+'#'+c.id)),m.diagnostics,true)
  }
  function shared(name,{cases,file,probes,sites=jdbc.sites},m=run({[file]:probes})) {
    let count=0
    for(const c of cases) {
      const {issues,effects}=sites(m,c.id,file)
      observe(name,c,m,file,effects,issues)
      count+=issues.length
    }
    assert.equal(count,m.diagnostics.filter(d=>d.file===file).length,'Unattributed '+name+' diagnostics')
  }
  for(const c of orm.cases)individual('sqlalchemy',c,'src/orders/checkout.py',orm.session(c.code,c.id))
  shared('async-sqlalchemy',{cases:asyncORM.asyncCases,file:asyncORM.file,probes:asyncORM.asyncSource})
  for(const c of kysely.cases)individual('kysely',c,kysely.clientFile,input.sources[kysely.clientFile]+kysely.specimen(c))
  shared('tag',tags)
  shared('builder',builder)
  shared('knex',knex)
  shared('drizzle',drizzle)
  shared('aiosqlite',aio)
  const mixed=reader(fixture('jdbc').input)({...injected,...nativeSources,
    [jdbc.file]:jdbc.probes,[go.file]:go.probes,[rust.file]:rust.probes})
  shared('jdbc',jdbc,mixed)
  shared('gosql',go,mixed)
  shared('rusqlite',rust,mixed)
  for(const s of nativeSQL)shared(s.ext+'-sql',s,mixed)
}
