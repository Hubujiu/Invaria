import { isObject, stable } from '../core/util.mjs'

// A passing neighbour must never cancel a regression. Metrics can change
// between runs without changing any of the correctness assertions.
export function observations(result) {
  return result.cases.filter(c=>c.overBudget).map(({id,metrics})=>({id,metrics}))
}

function valid(result) {
  return result?.schema===3 && Number.isInteger(result.phase) && result.phase>=0 && result.phase<=5 &&
    /^[0-9a-f]{64}$/.test(result.inputs) &&
    isObject(result.capabilities) && ['commands','operations','rules','plugins'].every(k=>{
      const a = result.capabilities[k]
      return Array.isArray(a) && a.length && a.every(s=>typeof s==='string' && s) && new Set(a).size===a.length
    }) &&
    Array.isArray(result.cases) && result.cases.length && result.cases.every(c=>
      typeof c?.suite==='string' && c.suite && typeof c.id==='string' && c.id.startsWith(c.suite+'/') &&
      typeof c.ok==='boolean' && Number.isInteger(c.phase) && c.phase>=0 && c.phase<=result.phase)
}

export function compare(base, candidate, { enforceBudgets = false, phase } = {}) {
  const errors = []
  const add = (code, id, detail) => errors.push({ code, id, detail })
  if (!valid(base)) add('invalid-evidence','base')
  if (!valid(candidate)) add('invalid-evidence','candidate')
  if (errors.length) return errors
  if (phase!==undefined && (candidate.phase!==phase || base.phase<phase) ||
      phase===undefined && candidate.phase<base.phase) add('phase-removed','candidate')
  for (const [key, prior] of Object.entries(base.capabilities)) {
    for (const item of prior) if (!candidate.capabilities[key]?.includes(item))
      add('capability-removed', key, item)
  }
  const next = new Map(candidate.cases.map(c => [c.id, c]))
  if (next.size !== candidate.cases.length) add('duplicate-case', 'candidate')
  if (new Set(base.cases.map(c=>c.id)).size !== base.cases.length) add('duplicate-case','base')
  for (const before of base.cases) {
    if (before.phase>phase) continue
    const after = next.get(before.id)
    if (!after) { add('case-removed', before.id); continue }
    if (!after.ok) continue
    if (before.phase!==after.phase || before.ok && stable(before.expected) !== stable(after.expected)) add('oracle-changed', before.id)
    if (before.ok && stable(before.actual) !== stable(after.actual)) {
      add(before.regression ?? 'static-precision-drop', before.id, { before: before.actual, after: after.actual })
    }
  }
  for (const row of candidate.cases) {
    if (!row.ok) add(row.code ?? 'case-failed', row.id, row.message)
    if (enforceBudgets && row.overBudget) add('budget-or-perf-regression', row.id, row.metrics)
  }
  return errors
}
