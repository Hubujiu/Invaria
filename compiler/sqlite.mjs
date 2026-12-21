// Single SQLite database, explicit DDL and statically bound client handles.
// Resolve statements after every language group has been collected. Neither a
// source import nor a table-like identifier alone is storage evidence.
import { sqlStatements } from './adapters/native.mjs'
import channels from './adapters/extra/sql_channels.json' with {type:'json'}

const fold=s=>s.replace(/[A-Z]/g,c=>c.toLowerCase()) // SQLite default identifier folding
// An unbound client's argument can be review evidence, never a write edge.
// Require an exact table name in a builder slot or a real SQL table node.
const location=q=>q.file+'#'+q.line+'.'+q.column
function reviewArguments(queries,index,problem) {
  if(!index.size)return
  const statements=[]
  function assess(q,names) {
    const tables=[...new Set(names.map(fold).filter(name=>index.has(name)))].sort()
    if(!tables.length)return
    const detail='Unbound '+q.hint.name+' · '+tables[0]
    const proof={kind:'framework',detail}
    const spelling=q.proof?.spelling??q.proof?.origin
    if(spelling)proof.spelling=spelling
    const matches=index.get(tables[0])
    if(tables.length===1 && matches.length===1) {
      const {file,line,column,end}=matches[0]
      proof.origin={file,line,column,end}
    }
    problem({...q,proof},'Unverified database client references SQLite table '+tables[0]+' ('+q.hint.name+')')
  }
  for(const q of queries) if(q.hint) {
    const {form,value,name}=q.hint
    // Compilers without a native JSON reader can supply a verified selector
    // and constant. Apply the same operation list as all other adapters.
    const slot=form!=='member'?form:channels.relation.includes(name)?'relation':
      channels.statement.includes(name)?'statement':null
    if(slot==='relation') {
      if(q.hint.partial) {
        if([...index.keys()].some(t=>t.startsWith(fold(value.trim().replace(/^main\./i,'')))))
          problem(q,'Dynamic relation argument requires review · '+name)
      }else if(/^(main\.)?[a-z_][a-z_0-9]*$/i.test(value.trim()))
        assess(q,[value.trim().replace(/^main\./i,'')])
      else statements.push([q,'SELECT * FROM '+value])
    }else if(slot==='statement' && /^[\s;]*(?:(?:UPDATE|INSERT|DELETE|SELECT|REPLACE|WITH|ALTER|DROP|CREATE|TRUNCATE|BEGIN|SAVEPOINT|END|COMMIT|ROLLBACK|EXPLAIN|RELEASE|PRAGMA|ATTACH|DETACH)\b|--|\/\*|\()/i.test(value)){
      if(q.hint.partial)problem(q,'Dynamic SQL argument requires review · '+name)
      else statements.push([q,value])
    }
  }
  if(!statements.length)return
  const parsed=sqlStatements(statements.map(([,sql])=>({sql,referencesOnly:true})))
  if(!Array.isArray(parsed)||parsed.length!==statements.length)throw Error('Incomplete SQLite argument coverage')
  for(const [i,r] of parsed.entries()){
    const [q]=statements[i]
    if(r.problem)problem(q,'Unparsed SQL argument requires review · '+q.hint.name)
    else assess(q,r.names)
  }
}
export function linkSQLite(facts,tables,queries) {
  const index=new Map()
  function problem(loc,message){
    const {file,line,column}=loc
    facts.problems.push({file,line,column,message,...(loc.proof?{proof:loc.proof}:{})})
  }
  for(const s of facts.symbols) if(['sqlite-table','sqlalchemy-table','sqlalchemy-model'].includes(s.storage)) {
    const k=fold(s.table??s.name)
    if(!index.has(k)) index.set(k,[])
    if(index.get(k).length)problem(s,'Ambiguous SQLite table '+(s.table??s.name))
    index.get(k).push(s)
  }
  function resolve(site,use) {
    const {file,line,column,end,from,database}=site
    const {kind,method,table}=use
    if(!['read','write'].includes(kind)||!method||typeof table!=='string')throw Error('Invalid SQL fact')
    const targets=index.get(fold(table))
    if(targets?.length!==1){
      problem(site,(targets?'Ambiguous':'Unresolved')+' SQLite table '+table)
      return
    }
    if(ambiguous&&database&&databases.get(targets[0].id)!==database)return
    facts.accesses.push({file,line,column,end,from,binding:targets[0].id,kind,method,
      resolution:'sqlite',...(database?{database}:{}),...(site.proof?{proof:site.proof}:{})})
  }
  const reviewed=new Set()
  reviewArguments(queries,index,(q,message)=>{
    reviewed.add(location(q))
    problem(q,message)
  })
  for(const q of queries) if(q.unbound && !q.hint && index.size && !reviewed.has(location(q))){
    reviewed.add(location(q))
    problem(q,'Unbound database client in a SQLite source group requires review')
  }
  queries=queries.filter(q=>!q.unbound)
  const bound=facts.accesses.filter(a=>a.database)
  const clients=[...facts.symbols.filter(s=>s.storage==='sqlalchemy-engine'),...bound,...tables.filter(t=>t.database)]
  const domains=new Set([...queries,...clients].map(q=>q.database))
  const ambiguous=domains.size>1 || clients.filter(s=>s.storage==='sqlalchemy-engine' && s.database===':memory:').length>1
  if(ambiguous) {
    for(const client of clients)problem(client,'Multiple SQLite databases require review')
  }
  // A builder's table spelling cannot identify one of two physical files.
  // Keep a known write if a direct ORM binding independently establishes
  // the same database. Adding a second file must not erase that evidence.
  const databases=new Map()
  if(ambiguous)for(const {binding,database} of bound){
    if(!databases.has(binding))databases.set(binding,database)
    else if(databases.get(binding)!==database)databases.set(binding,null)
  }
  for(const t of tables)resolve(t,t)
  if(!queries.length) return
  if(domains.size!==1 || !index.size) {
    const reason=domains.size!==1?'Multiple SQLite databases require review':'Missing SQLite table declarations'
    for(const query of queries)problem(query,reason)
    return
  }
  const batch=queries.map(({sql,multi,templateParameters})=>({sql,multi,templateParameters}))
  const parsed=sqlStatements(batch)
  if(!Array.isArray(parsed)||parsed.length!==queries.length)throw Error('Incomplete SQLite statement coverage')
  for(const [i,r] of parsed.entries()) {
    if(r.problem)problem(queries[i],r.problem)
    else for(const use of r.uses) resolve(queries[i],use)
  }
}
