import { fixture } from '../../test/helpers.mjs'
import { bus } from '../../commands/index.mjs'
import { ensure } from '../../core/util.mjs'

export function checkDynamic(facts,kind,line,code) {
  const at = r => (r.site ?? r).line === line
  const edges = [...facts.calls,...facts.accesses].filter(at)
  ensure(!edges.length,'false-certainty',JSON.stringify(edges))
  const errors = facts.parseErrors.filter(at)
  if (kind === 'syntax-error') {
    ensure(errors.length && !facts.uncertainties.length,'uncertainty-error-confusion',code)
    return
  }
  ensure(!errors.length,'uncertainty-error-confusion',code)
  const hit = facts.uncertainties.find(u => at(u) && u.kind === kind)
  ensure(hit && !hit.evidence.candidateSetClosed,'missed-uncertainty',kind + ' ' + code)
  return {actual:[hit.kind,hit.site.line,hit.site.column,hit.evidence.candidateSetClosed],regression:'missed-uncertainty'}
}
const scenarios = {
  'dynamic-key':['ts','export function f(x:any,key:string){ x[key]() }',1],
  reflection:['py','def call(target, name):\n    return getattr(target, name)()',2],
  'dynamic-query':['py','import sqlite3\ndef change(q):\n    db = sqlite3.connect("a.db")\n    db.execute(q)',4],
  'callback-escape':['ts','function action(){}\nexport function f(target:any){ target.register(action) }',2],
  'dynamic-dispatch':['py','def task(cb):\n    cb()',2],
  'mutable-alias':['ts','const map=new Map()\nexport function leak(fn:any){fn(map)}',2],
  'macro-boundary':['rs','pub fn run() { unknown!(1); }',1],
  'conditional-inactive':['rs','#[cfg(feature = "fast")]\npub fn faster() {}',2],
  'unbound-client':['ts',"export function f(db:any){db.execute('DELETE FROM users');}",1],
  'framework-lifecycle':['py','@wrapper\ndef dynamic(): pass',1],
  'ambiguous-link':['ts',"import {fn} from './missing'",1],
  'unmodeled-boundary':['ts',"import { fn } from 'ext'\nexport function run(){ fn() }",2],
  'syntax-error':['py','def incomplete(:',1]
}
export const cases = Object.fromEntries(Object.entries(scenarios).map(([kind,[ext,code,line]]) => [
  kind, () => fixture({['src/subject.' + ext]:code}, async root => {
    await bus.dispatch('sync',{},{root})
    return checkDynamic((await bus.dispatch('facts',{},{root})).facts,kind,line,code)
  })
]))
