import { createHash } from 'node:crypto'

export const hash = (value, encoding = 'hex') => createHash('sha256').update(value).digest(encoding)
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function ensure(ok, code, message) {
  if (!ok) throw Object.assign(new Error(message), {code})
}

export function failure(error) {
  return {error: {code: error.code ?? 'INVARIA_ERROR', message: error.message}}
}

// JSON.parse silently overwrites earlier keys, including escaped aliases.
export function strictJSON(text) {
  let value
  try { value = JSON.parse(text) }
  catch { ensure(false, 'INVALID_JSON', 'Expected one JSON value') }
  const stack = []
  for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}\[\]]/g)) {
    if (token === '{' || token === '[') stack.push(new Set())
    else if (token === '}' || token === ']') stack.pop()
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1))
      ensure(!stack.at(-1).has(key), 'INVALID_JSON', 'Duplicate JSON key: ' + key)
      stack.at(-1).add(key)
    }
  }
  return value
}
