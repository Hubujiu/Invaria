import assert from 'node:assert/strict'
import {group,stable} from '../../core/util.mjs'

// Absence is not a negative answer. In particular a candidate for an
// excluded target is a review burden, not a confirmed false positive.
export function outcome(metric,site,truth,confirmed,possible,extra={}) {
  assert(['yes','no','unknown','disputed','initial'].includes(truth))
  const result = confirmed ? 'confirmed' : possible ? 'candidate' : 'absent'
  return {metric,site,truth,result,...extra}
}

export function counts(items) {
  const rows = {}
  for (const [name,list] of group(items,r=>r.metric)) {
    const value = {total:list.length,yes:0,confirmed:0,candidate:0,missed:0,falseNegative:0,
      no:0,falsePositive:0,extra:0,unknown:0,disputed:0,initial:0,unscoredPredictions:0}
    for (const item of list) {
      const {truth,result} = item
      value[truth]++
      if (truth==='yes') {
        if (result==='absent') {
          value.missed++
          if (item.complete) value.falseNegative++
        } else value[result]++
      } else if (truth==='no') {
        if (result==='confirmed') value.falsePositive++
        else if (result==='candidate') value.extra++
      } else if (result!=='absent') value.unscoredPredictions++
    }
    assert.equal(value.yes,value.confirmed+value.candidate+value.missed)
    rows[name] = value
  }
  return rows
}

export const position = s=>[s.file,s.line,s.column,s.end,s.endColumn]
export const at = (address,s)=>!!address && !!s && address[0]===s.file &&
  address[1]===s.line && (s.column===undefined || address[2]===s.column)
export const same = (s,t)=>s && t ? s.file===t.file && s.line===t.line &&
  (s.column===undefined || t.column===undefined || s.column===t.column) : !s && !t
export const includes = (list,s)=>list.some(a=>at(a,s))
export const uniqueRows = rows=>[...new Map(rows.map(row=>[stable(row),row])).values()]
export const agreed = (a,b)=>a===b?a:'disputed'
export const yes = value=>value?'yes':'no'
export const target = ({file,line,column,name})=>[file,line,column ?? null,name]
export const within = (a,s)=>a[0]===s.file && a[1]>=s.line && a[1]<=(s.end ?? s.line)

export function compareEffects(row,review) {
  if (row.doubtful || review.doubtful) return 'disputed'
  if (row.positive && review.positive) return 'yes'
  if (row.positive || review.positive) return 'disputed'
  return row.open || review.open ? 'unknown' : 'no'
}
