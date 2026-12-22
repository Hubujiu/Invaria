import { lineIndex } from '../../core/snapshot.mjs'
import { group,hash } from '../../core/util.mjs'

// SCIP occurrences can be keyed by UTF-8 bytes, Unicode scalars or UTF-16
// units. Reject ambiguous or split character offsets instead of guessing.
function column(text,offset,encoding) {
  if (!Number.isInteger(offset) || offset<0) return
  if (encoding===2) return offset<=text.length && !/[\uDC00-\uDFFF]/.test(text[offset] ?? '') ? offset+1 : undefined
  if (![1,3].includes(encoding)) return
  let units = 0, position = 1
  for (const char of text) {
    if (units>=offset) break
    units += encoding===1 ? Buffer.byteLength(char) : 1
    position += char.length
  }
  if (units===offset) return position
}

function position(row,encoding,index,text) {
  const range = row.typedRange.value
  const line = (range?.line ?? range?.startLine ?? row.range[0])+1
  const start = range?.startCharacter ?? row.range[1]
  if (!Number.isInteger(line) || line<1 || line>index.count) return
  const {begin,stop} = index.span(line)
  const col = column(text.slice(begin,stop),start,encoding)
  if (col) return {line,column:col}
}

export async function scip(bytes,digests,input) {
  const [{fromBinary},{IndexSchema,SymbolRole}] = await Promise.all([import('@bufbuild/protobuf'),import('@scip-code/scip')])
  const index = fromBinary(IndexSchema,bytes,{readUnknownFields:false})
  if (!input) return {ok:true,checked:'scip',documents:index.documents.length}
  const definitions = new Map(), references = [], skipped = [], hints = []
  const points = group(input.points,p=>p.file+':'+p.line+':'+p.column)
  for (const doc of index.documents) {
    const file = doc.relativePath
    if (!Object.hasOwn(input.files,file)) continue
    const text = input.files[file]
    // A path match alone cannot prove that a CI index refers to these bytes.
    if (!doc.positionEncoding || (doc.text ? doc.text!==text : digests?.[file]!==hash(text))) {
      skipped.push(file)
      continue
    }
    const lines = lineIndex(text)
    for (const row of doc.occurrences) {
      if (!row.symbol) continue
      const site = position(row,doc.positionEncoding,lines,text)
      if (!site) continue
      const key = row.symbol.startsWith('local ') ? file+'\0'+row.symbol : row.symbol
      if (row.symbolRoles & SymbolRole.Definition) {
        if (!definitions.has(key)) definitions.set(key,[])
        definitions.get(key).push({file,...site})
      } else if (!(row.symbolRoles & SymbolRole.Import)) {
        const id = file+':'+site.line+':'+site.column
        if (points.has(id)) references.push([id,key])
      }
    }
  }
  for (const [point,key] of references) for (const definition of definitions.get(key) ?? [])
    hints.push({site:points.get(point)[0],definition})
  return {hints,skipped}
}
