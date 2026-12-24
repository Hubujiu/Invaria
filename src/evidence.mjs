import { ensure } from './util.mjs'

// Keep line citations aligned with the JS parser, including Unicode separators.
const jsLines = entry => entry.lang === 'js' || entry.lang === 'ts'
export const lineBreaks = entry => jsLines(entry) ? /\r\n?|[\n\u2028\u2029]/g : /\r\n?|\n/g

// A sparse index avoids allocating a string or an offset for every line of a dense file.
function lines(entry) {
  if (entry.lines) return entry.lines
  const {text} = entry
  const breaks = lineBreaks(entry)
  const checkpoints = [0]
  let count = text ? 1 : 0
  while (breaks.test(text) && breaks.lastIndex < text.length) {
    if (count++ % 128 === 0) checkpoints.push(breaks.lastIndex)
  }
  function offset(line) {
    if (line > count) return text.length
    breaks.lastIndex = checkpoints[Math.floor((line - 1) / 128)]
    for (let i = (line - 1) % 128; i > 0; i--) breaks.test(text)
    return breaks.lastIndex
  }
  entry.lines = {count, slice: (first, last) =>
    text.slice(offset(first), offset(last + 1)).replace(jsLines(entry) ? /(?:\r\n?|[\n\u2028\u2029])$/ : /(?:\r\n?|\n)$/, '')}
  return entry.lines
}

function source(view, file) {
  const entry = view.entries.get(file)
  ensure(entry, 'INVALID_CITATION', 'File outside snapshot: ' + file)
  ensure(entry.text !== null, 'INVALID_CITATION', 'Not UTF-8 text: ' + file)
  return lines(entry)
}

const cite = (file, line, end) => file + ':' + line + (end === line ? '' : '-' + end)

// Column ranges are one-based, inclusive UTF-16 offsets, like search results.
// Do not split a surrogate pair at either end of a reproducible excerpt.
const splitPair = (text, at) => /[\uDC00-\uDFFF]/.test(text[at])
function columns(row, file, line, column) {
  ensure(column <= row.length && !splitPair(row, column - 1), 'INVALID_CITATION', 'Invalid starting column')
  let end = Math.min(row.length, column - 1 + 512)
  if (splitPair(row, end)) end++
  return {cite: file + ':' + line + ':' + column + '-' + end, source: row.slice(column - 1, end),
    ...(end < row.length && {nextColumn: end + 1})}
}

export function read(view, {file, line = 1, lines: length, column}) {
  const index = source(view, file)
  ensure(line <= index.count, 'INVALID_CITATION', 'Line outside file: ' + file + ':' + line)
  if (column) {
    ensure(!length || length === 1, 'INVALID_INPUT', '--column selects a single line')
    return columns(index.slice(line, line), file, line, column)
  }
  const end = Math.min(index.count, line + (length ?? 30) - 1)
  const text = index.slice(line, end)
  ensure(Buffer.byteLength(text) <= 32768, 'CONTEXT_LIMIT', 'Over 32 KiB. Request fewer lines or use --column.')
  return {cite: cite(file, line, end), source: text, ...(end < index.count && {nextLine: end + 1})}
}

export function context(view, {ranges}) {
  let remaining = 240, bytes = 0
  const items = ranges.map(range => {
    const match = /^([^:]+):([1-9]\d*)(?:-([1-9]\d*)|:([1-9]\d*)-([1-9]\d*))?$/.exec(range)
    ensure(match, 'INVALID_CITATION', 'Expected a file and line or column range: ' + range)
    const [, file, first, last = first, from, to] = match
    const line = Number(first), end = Number(last)
    const index = source(view, file)
    ensure(line <= end && end <= index.count, 'INVALID_CITATION', 'Invalid line range: ' + range + ' (lines: ' + index.count + ')')
    remaining -= end - line + 1
    ensure(remaining >= 0, 'CONTEXT_LIMIT', 'Select at most 240 lines in one request.')
    let text = index.slice(line, end)
    if (from) {
      const left = Number(from) - 1, right = Number(to)
      ensure(left < right && right <= text.length && !splitPair(text, left) && !splitPair(text, right),
        'INVALID_CITATION', 'Invalid columns: ' + range)
      text = text.slice(left, right)
    }
    bytes += Buffer.byteLength(text)
    ensure(bytes <= 32768, 'CONTEXT_LIMIT', 'Select at most 32 KiB of source in one request.')
    return {cite: range, source: text}
  })
  return {items}
}

export function verify(view, {question, claims, unknowns, show}) {
  ensure(claims.length || unknowns.length, 'INVALID_INPUT', 'Include a claim or an explicit unknown.')
  const counts = {L1: 0, L2: 0, L3: 0}
  const ranges = new Set()
  for (const {layer, evidence} of claims) {
    counts[layer]++
    for (const range of evidence) ranges.add(range)
  }
  const {items} = context(view, {ranges: [...ranges]})
  for (const item of items) ensure(item.source.trim(), 'INVALID_CITATION', 'Blank evidence: ' + item.cite)
  return {claims: counts, unknowns: unknowns.length, citations: items.length, semantics: 'unchecked',
    ...(show && {report: {question, claims, unknowns}, items})}
}

function page(rows, {offset = 0, limit = 10}, display = row => row) {
  const items = []
  let total = 0
  for (const row of rows) {
    if (total++ >= offset && items.length < limit) items.push(display(row))
  }
  const nextOffset = offset + items.length
  return {items, offset, total, ...(nextOffset < total && {nextOffset})}
}

const selected = (file, path) => !path || file === path || file.startsWith(path + '/')

export function files(view, args) {
  function *list() {
    for (const file of view.files) {
      if (!selected(file, args.path)) continue
      const {bytes, text, sha, issue, mode, lang} = view.describe?.(file) ?? view.entries.get(file)
      yield {file, bytes, ...(mode ? {mode,lang,state:issue ?? 'parsed'} : text === null && {binary:true}),
        ...(args.hashes && {sha256: sha})}
    }
  }
  return {roots: view.roots, bytes: view.total, ...page(list(), args)}
}

export function search(view, args) {
  const {query, path, locations, context = 0} = args
  ensure(!/[\r\n]/.test(query), 'INVALID_INPUT', 'Search for one literal on one line.')
  const pattern = new RegExp(RegExp.escape(query), args.sensitive ? 'u' : 'iu')
  function *matches() {
    for (const file of view.files) {
      if (!selected(file, path)) continue
      const entry = view.entries.get(file)
      const {text} = entry
      if (!text || !pattern.test(text)) continue
      const breaks = lineBreaks(entry)
      for (let start = 0, line = 1; start < text.length; line++) {
        const end = breaks.exec(text)?.index ?? text.length
        const row = text.slice(start, end)
        const at = row.search(pattern)
        if (at >= 0) yield {file, line, column: at + 1, row}
        start = end === text.length ? end : breaks.lastIndex
      }
    }
  }
  return page(matches(), args, ({file, line, column, row}) => {
    const item = {file, line, column}
    if (locations) return item
    const index = context && lines(view.entries.get(file))
    const first = Math.max(1, line - context)
    const last = index ? Math.min(index.count, line + context) : line
    const window = index ? index.slice(first, last) : row
    if (window.length <= 512) {
      item.source = window
      if (context) item.cite = cite(file, first, last)
    } else {
      let start = Math.max(1, column - 100)
      if (splitPair(row, start - 1)) start--
      Object.assign(item, columns(row, file, line, start))
      item.truncated = true
    }
    return item
  })
}

// Trim only identical complete lines. One window can contain several edits.
const lineStart = (s, i) => !i || s[i-1] === '\n' || (s[i-1] === '\r' && s[i] !== '\n')
function windows({file, change, a, b}) {
  const row = {file, change}
  if (a?.text === null || b?.text === null) return {...row, binary: true}
  const left = a?.text ?? '', right = b?.text ?? ''
  let prefix = 0, first = 1
  for (let k = 0; k < left.length && left[k] === right[k]; k++) {
    if (lineStart(left, k + 1) && lineStart(right, k + 1)) {
      prefix = k + 1
      first++
    }
  }
  let i = left.length, j = right.length, equal = 0
  while (i > prefix && j > prefix && left[i-1] === right[j-1]) {
    i--
    j--
    if (lineStart(left, i) && lineStart(right, j)) equal++
  }
  for (const [side, entry] of [['before',a], ['after',b]]) {
    const last = entry ? lines(entry).count - equal : 0
    if (last >= first) row[side] = cite(file, first, last)
  }
  return row
}

export function diff(before, after, args) {
  const names = [...new Set([...before.files, ...after.files])].sort()
  ensure(names.length, 'EMPTY_SCOPE', 'No files in either snapshot. Check --src.')
  function *changes() {
    for (const file of names) {
      if (!selected(file, args.path)) continue
      const a = before.entries.get(file), b = after.entries.get(file)
      if (a?.sha === b?.sha) continue
      const change = !a ? 'added' : !b ? 'removed' : 'modified'
      yield {file, change, a, b}
    }
  }
  return {base: before.meta, ...page(changes(), args, windows)}
}
