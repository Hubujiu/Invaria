import { excerpt } from './route.mjs'

// ASCII folding preserves original UTF-16 offsets. All other code points
// (including Chinese, accents and astral characters) are matched literally.
export function fold(s) {
  if(!/[A-Z]/.test(s))return s
  if(!/[^\x00-\x7f]/.test(s))return s.toLowerCase()
  // replace(callback) retains one object per match. An alternating 12 MiB
  // source can contain millions. Work in one bounded UTF-16 buffer instead.
  const data=Buffer.from(s,'utf16le')
  for(let i=0;i<data.length;i+=2) {
    if(!data[i+1] && data[i]>=65 && data[i]<=90)data[i]+=32
  }
  return data.toString('utf16le')
}
export function term(q) {
  if(typeof q!=='string' || !q.trim() || q.length>256 || !q.isWellFormed() || /[\0\r\n]/.test(q))
    throw Error('Expected a single nonempty literal of at most 256 characters')
  return fold(q)
}

// A contentless FTS index can only select files. Always recheck the source.
// Stream line boundaries up to the last requested result. Avoid allocating an
// array per line or per match even on a generated file at the 12 MiB limit.
export function literal(model,files,index,{query,first,count,module,includeSource=true,onePerFile=false}) {
  const needle=term(query)
  if(module!==undefined && !model.modules.some(m=>m.id===module))throw Error('Unknown module')
  const list=index?.candidates(needle)??Object.keys(model.sources).sort()
  const rows=[]
  let total=0
  for(const file of list) {
    if(module!==undefined && files.get(file)!==module)continue
    const body=fold(model.sources[file])
    const breaks=/\r\n?|\n/g
    let line=1, start=0, hit=body.indexOf(needle)
    while(hit!==-1) {
      let end=breaks.exec(body)
      while(end && end.index<hit) {
        start=breaks.lastIndex
        line++
        end=breaks.exec(body)
      }
      if(total>=first && rows.length<count) {
        const column=hit-start+1
        const row={file,line,column,module:files.get(file)}
        if(includeSource)row.source=excerpt(model,file,line,line,column)
        rows.push(row)
      }
      total++
      if(onePerFile || !end)break
      start=breaks.lastIndex
      line++
      hit=body.indexOf(needle,start)
    }
  }
  return {total,offset:first,next:first+count<total?first+count:undefined,rows}
}
