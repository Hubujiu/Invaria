import {insideRange,literalMatch} from '../core/branches.mjs'
import {group} from '../core/util.mjs'

// Show only a comparison that L2 has linked to a particular call. The
// outcome describes a single condition, never reachability or target choice.
// Omit literal fingerprints, synthesized slot keys and all prior decisions.
export function branchReader(branches) {
  if (!branches) return ()=>{}
  const slot = (id,index)=>JSON.stringify([id,index])
  const captured = new Map((branches.captures ?? []).map(c=>[slot(c.to,c.index),slot(c.from,c.index)]))
  const parameter = g=>captured.get(slot(g.from,g.index)) ?? slot(g.from,g.index)
  const incoming = group(branches.actuals,a=>slot(a.to,a.index))
  const candidate = group(branches.actuals.filter(a=>a.uncertaintyId),a=>a.uncertaintyId)
  const tests = group(branches.guards,g=>g.from)
  const targets = group(branches.guards,parameter)
  const region = row=>({from:row.from,line:row.line,column:row.column,end:row.end,
    ...(row.endColumn && {endColumn:row.endColumn})})
  return context=>{
    const {issue,sources} = context
    const guards = tests.get(issue.enclosing)?.filter(g=>g.target ?
      g.uncertaintyId===issue.id : insideRange(g,issue.site))
    const dispatch = candidate.get(issue.id)
    if (!guards?.length && !dispatch) return
    const visible = r=>sources.some(s=>s.file===r.file && s.symbol===r.from && s.start<=r.line && s.end>=r.end)
    const comparisons = []
    let used = 0
    function compare(guard,input) {
      if (!visible(input) || !visible(guard) || guard.target && !sources.some(s=>s.symbol===guard.target)) {
        context.truncated = true
        return
      }
      const row = {call:region(input),link:input.uncertaintyId?'candidate':input.deferred?'deferred':'static',
        ...(input.to!==guard.from && {onConsumptionOf:input.to}),
        ...(guard.target && {candidateTarget:guard.target}),
        controlledRegion:region(guard),...(typeof input.index==='number' ?
          {parameterIndex:input.index} : {selector:'message'}),
        test:guard.literals ? (guard.when?'in':'not-in') : guard.when?'equal':'not-equal',
        ...(guard.literals && {testedValues:guard.literals.length}),
        ...(input.literals && {possibleValues:input.literals.length}),
        ...(input.literal || input.literals ? {inputMatchesCondition:literalMatch(guard,input.literal ?? input.literals) ?? null} :
          {inputMatchesCondition:null,forwardedParameterIndex:input.sourceIndex})}
      used += Buffer.byteLength(JSON.stringify(row))
      if (comparisons.length>=12 || used>4096) {
        context.truncated = true
        return false
      }
      comparisons.push(row)
    }
    function collect() {
      for (const guard of guards ?? []) for (const input of incoming.get(parameter(guard)) ?? []) {
        // A recursive dispatch is also an input. Report it only once.
        if (input.uncertaintyId===issue.id) continue
        if (compare(guard,input)===false) return
      }
      for (const input of dispatch ?? []) for (const guard of targets.get(slot(input.to,input.index)) ?? [])
        if (compare(guard,input)===false) return
    }
    collect()
    if (comparisons.length) {
      issue.branchEvidence = {exhaustive:false,comparisons}
      if (Buffer.byteLength(JSON.stringify(context))>128*1024) {
        delete issue.branchEvidence
        context.truncated = true
      }
    }
  }
}
