import { createHash } from 'node:crypto'

export const hash = value => createHash('sha256').update(value).digest('hex')
export const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
export const json = value => JSON.stringify(value, null, 2) + '\n'
export const isObject = obj => !!obj && typeof obj === 'object' && !Array.isArray(obj)
export const unique = values => [...new Set(values)].sort(compare)
export function group(rows, key) {
  const result = new Map()
  for (const row of rows) {
    const k = key(row)
    if (!result.has(k)) result.set(k, [])
    result.get(k).push(row)
  }
  return result
}

export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (!isObject(value)) return value
  return Object.fromEntries(Object.keys(value).sort(compare).map(k => [k, canonical(value[k])]))
}
export const stable = value => JSON.stringify(canonical(value))
export const digest = value => hash(stable(value))
export const siteOf = ({ file, line, column, end = line }) => ({ file, line, column, end })
export const position = (a, b) => compare(a.file, b.file) || a.line - b.line || a.column - b.column
// Multiple operands may share one call site and reason code. Assign their
// review ordinals in source order rather than the order of AST hashes.
const argument = row=>row.evidence?.argumentSite ?? row.argumentSite
const argumentOrder = (a,b)=>a && b ? position(a,b) || (a.end ?? a.line)-(b.end ?? b.line) : Number(!!a)-Number(!!b)
export const bySite = (a, b) => position(a.site ?? a, b.site ?? b) || compare(a.id, b.id) ||
  argumentOrder(argument(a),argument(b)) || compare(stable(a), stable(b))

export class InvariaError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
export function ensure(ok, code, message) {
  if (!ok) throw new InvariaError(code, message)
}
export function failure(error) {
  return { error: { code: error.code ?? 'INVARIA_ERROR', message: error.message ?? String(error) } }
}

// Reject repeated names even when JSON escapes have different spellings.
export function strictJSON(text, label = 'JSON') {
  let value
  try { value = JSON.parse(text) }
  catch (e) { throw new InvariaError('INVALID_JSON', label + ' — ' + e.message) }
  const stack = []
  for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}\[\]]/g)) {
    if (token === '{' || token === '[') stack.push(new Set())
    else if (token === '}' || token === ']') stack.pop()
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1))
      ensure(!stack.at(-1).has(key), 'INVALID_JSON', label + ' — duplicate key ' + key)
      stack.at(-1).add(key)
    }
  }
  return value
}
