// The adapters see one closed tree. A single selected directory is its package
// root. With several directories, keep their repository-relative relationships.
export function virtualPath(name, roots) {
  if(!roots) return name
  if(!roots.some(d=>name===d || name.startsWith(d+'/'))) throw Error('Path outside the selected source directories: '+name)
  return roots.length===1 ? 'src'+name.slice(roots[0].length) : 'src/'+name
}

export function analyzeGroup(front, files, options, roots) {
  if(!roots) return front.extract(Object.freeze(files),options)
  const paths = new Map(Object.keys(files).map(f=>[virtualPath(f,roots),f]))
  const virtual = Object.fromEntries([...paths].map(([v,f])=>[v,files[f]]))
  const facts = front.extract(Object.freeze(virtual),options)
  function physical(id) {
    const split=id.indexOf('#')
    const file=split<0?id:id.slice(0,split)
    if(!paths.has(file)) throw Error('Unexpected virtual source reference: '+file)
    return paths.get(file)+(split<0?'':id.slice(split))
  }
  // Only structured identity fields are rebased. Never rewrite user strings,
  // source text, foreign ABI names, comments or arbitrary diagnostic messages.
  facts.files=facts.files.map(physical)
  facts.exports=Object.fromEntries(Object.entries(facts.exports).map(([k,v])=>[physical(k),physical(v)]))
  for(const key of ['symbols','calls','imports','accesses','problems','requires','provides','references','queries','tables','skipped']){
    for(const row of facts[key]??[]) {
      for(const field of ['file','id','target','from','to','binding','unit'])
        if(typeof row[field]==='string') row[field]=physical(row[field])
      if(row.proof) {
        // Multiple sites may share a proof. Never rebase a shared object twice.
        const proof=row.proof={...row.proof}
        for(const field of ['origin','spelling','contract'])if(proof[field])
          proof[field]={...proof[field],file:physical(proof[field].file)}
        if(proof.candidates)proof.candidates=proof.candidates.map(c=>({...c,file:physical(c.file)}))
      }
    }
  }
  return facts
}
