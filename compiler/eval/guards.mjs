import { digest, ensure, stable } from '../core/util.mjs'

export function equivalent(incremental,full,where) {
  // Retain the byte comparison as well as the normalized hash. A change in
  // array order or wire order can invalidate page offsets and stored proofs.
  ensure(digest(incremental)===digest(full) && JSON.stringify(incremental)===JSON.stringify(full),
    'incremental-drift',where)
}
export function pruned(stats,expected) {
  ensure(stats.linkedKeys===0 && stats.parsedFiles===1 && stats.parsed.length===1 && stats.parsed[0]===expected,
    'budget-or-perf-regression','An unchanged export surface propagated to other files')
}
export function staleIds(actual,expected) {
  ensure(stable([...actual].sort())===stable([...expected].sort()),'stale-miss','Unexpected stale decisions')
}
export function surfaces(cli,tools) {
  const names = cli.map(c=>c.tool)
  ensure(new Set(names).size===names.length && stable(cli.map(c=>[c.tool,c.description,c.inputSchema,c.outputSchema,c.mode==='read']))===
    stable(tools.map(t=>[t.name,t.description,t.inputSchema,t.outputSchema,t.annotations.readOnlyHint])),
    'surface-parity-drift','CLI and MCP command contract diverged')
}
export function isolated(before,after,origins) {
  ensure(after===before && stable(origins)===stable(['ai','static','static']),
    'provenance-leak','Decision modified static facts or lost its provenance')
}
