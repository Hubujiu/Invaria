// Shared by the cheap freshness check and the executable benchmark. This
// module does not load a candidate adapter, fixture or generated baseline.
import assert from 'node:assert/strict'
import { hash } from '../snapshot.mjs'

export function sameMembers(title,a,b) {
  assert(Array.isArray(a) && Array.isArray(b),title+' must be lists')
  for(const items of [a,b])assert.equal(new Set(items).size,items.length,title+' has duplicates')
  assert.deepEqual([...a].sort(),[...b].sort(),title+' changed')
}

export function capabilityCheck(manifest,observed) {
  const {release,capabilities}=manifest
  assert.equal(manifest.schema,2,'Unknown evaluation schema')
  assert.match(release,/^\d+\.\d+\.\d+$/)
  for(const [key,value] of Object.entries(observed.versions))assert.equal(value,release,key+' release')
  for(const k of ['commands','rules','policyFields'])sameMembers(k,observed[k],capabilities[k])
  sameMembers('adapters',observed.adapters.map(a=>a.id),Object.keys(capabilities.adapters))
  for(const {id,languages,extensions} of observed.adapters) {
    const [l,e]=capabilities.adapters[id]
    sameMembers(id+' languages',languages,l)
    sameMembers(id+' extensions',extensions,e)
  }
  sameMembers('projects',observed.projects,Object.keys(manifest.projects))
  sameMembers('stock fixtures',observed.stock,Object.keys(manifest.stock))
}

function gate({fail=[],unknown=[],proposal=[],pr,files,reason,builds}) {
  const review=proposal.length>0
  const exit=fail.length || unknown.length || proposal.some(s=>!s.startsWith('POLICY_REVIEW@'))?1:review?3:0
  return {exit,fail:[...fail].sort(),unknown:[...unknown].sort(),
    ...(pr && {pr,files,review,proposal:[...proposal].sort()}),...(reason && {reason}),...(builds && {builds})}
}

function projectCases(key,spec) {
  const file=spec.file.includes('/')?spec.file:'src/orders/'+spec.file
  const entry='src/inventory/'+spec.entry
  const builds=key==='native'?['#default','#fast']:['']
  const unknown=builds.flatMap(build=>[
    (spec.unresolved?'UNRESOLVED':'UNCERTAIN')+'@'+file+':'+spec.unknown+build,
    ...(spec.escape?['UNCERTAIN@'+file+':'+spec.escape+build]:[])
  ])
  return {
    public:gate({}),
    direct:gate({fail:['OWNER_WRITE@'+file+':'+spec.direct]}),
    unknown:gate({unknown}),
    pin:{...gate({}),signature:spec.signature,kind:spec.typed?'typed':'syntax'},
    drift:gate({fail:builds.map(build=>'SIGNATURE@'+entry+build)}),
    navigate:{query:spec.query??'预留库存',entry,write:'src/inventory/'+spec.write}
  }
}

export function expectations(manifest) {
  const cases=new Map()
  function expect(id,data) {
    assert(!cases.has(id),'Duplicate expectation '+id)
    cases.set(id,data)
  }
  for(const [key,spec] of Object.entries(manifest.projects))
    for(const [name,value] of Object.entries(projectCases(key,spec)))expect('project/'+key+'/'+name,value)
  for(const [key,spec] of Object.entries(manifest.policies))expect('policy/'+key,gate(spec))
  for(const [key,spec] of Object.entries(manifest.jvm))expect('jvm/'+key,spec)
  for(const [key,spec] of Object.entries(manifest.stock))expect('stock/'+key,{
    ...gate(spec),quantities:spec.quantities??[12,9,9,12],failed:spec.failed??[]
  })
  for(const [group,ids] of Object.entries({cli:manifest.capabilities.commands,
    mcp:manifest.capabilities.mcpTools,navigation:['compact-route',...Object.keys(manifest.measurements)]}))
    for(const key of ids)expect(group+'/'+key,null)
  for(const [id,spec] of Object.entries(manifest.navigation))expect('navigation/'+id,spec)
  for(const [suite,probes] of Object.entries(manifest.languageProbes??{})) {
    assert(['native','go-method','drizzle-audit'].includes(suite),'Unknown runtime suite '+suite)
    assert(Object.keys(probes).length,'Empty runtime suite '+suite)
    for(const [key,probe] of Object.entries(probes)) {
      assert.match(key,/^[\w-]+$/)
      assert.match(probe.sourceSHA256,/^[a-f0-9]{64}$/)
      assert(Array.isArray(probe.runtime) && probe.runtime.length,'Missing independent runtime for '+key)
      expect(suite+'/'+key,probe)
    }
  }
  for(const [key,data] of Object.entries(manifest.observations))expect(key,data)
  return cases
}

const positive=n=>Number.isSafeInteger(n)&&n>0

function assertDispatch(id,{gate,sites,lookup,candidates}) {
  const at=s=>s.split('@').at(-1)
  const pending=gate.some(s=>s.startsWith('UNRESOLVED@'))
  for(const site of [...sites,...gate])assert.match(site,/^[^@]+@[1-9]\d*:[1-9]\d*$/,id)
  if(lookup!==undefined)assert(positive(lookup),id+' lookup')
  if(pending)assert.equal(sites.length,0,id+' unresolved dispatch cannot prove an edge')
  if(candidates)assert(pending && candidates.length && candidates.every(s=>typeof s==='string' && s),id+' candidates')
  for(const d of gate)if(!d.startsWith('UNRESOLVED@')) {
    const access=d.startsWith('OWNER_WRITE@')
    assert(sites.some(site=>at(site)===at(d) && (access?site.startsWith('write.'):site.includes('#'))),
      id+' dispatch diagnostic does not match its site')
  }
}

function assertRows(manifest,rows) {
  const expected=expectations(manifest)
  sameMembers('evaluation scenarios',rows.map(r=>r.id),[...expected.keys()])
  const rules=new Set(),adapters=new Set()
  for(const row of rows){
    const {id,observed}=row
    assert(observed && typeof observed==='object' && !Array.isArray(observed) && Object.keys(observed).length,id+' missing observations')
    const spec=expected.get(id)
    if(spec)assert.deepEqual(observed,spec,'Mismatched evidence for '+id)
    if(id.startsWith('native/')){
      const {fail,unknown,exit,trace,runtime}=observed
      assert.equal(exit,fail.length||unknown.length?1:0,id+' gate')
      assert.equal(runtime.length,5,id+' two requests')
      assert.equal(runtime[0],12,id+' opening stock')
      if(!exit)assert(runtime[2]<=12 && runtime[4]===runtime[2] && runtime[3]===0,id+' negative request bypassed validation')
      if(unknown.length)assert.equal(trace.length,0,id+' uncertain lifetime must not invent a writer')
      if(fail.length)assert.equal(trace.at(-1)?.[0],'write',id+' missing path to stock')
    }
    if(id.startsWith('jvm/'))assertDispatch(id,observed)
    if(id.startsWith('database/')){
      assert.deepEqual(row.runtime,manifest.runtime[id],'Mismatched execution for '+id)
      const s=row.snippet
      assert(s && typeof s.code==='string' && s.code && s.sha256===hash(JSON.stringify([s.file,s.line,s.code])),id+' source excerpt')
      assert(typeof s.file==='string' && s.file.startsWith('src/') && !s.file.includes('..') &&
        Number.isSafeInteger(s.line) && s.line>0,id+' source address')
      const lines=s.code.split('\n')
      if(s.origin)assert(typeof s.origin.file==='string' && s.origin.file.startsWith('src/') &&
        !s.origin.file.includes('..') && positive(s.origin.line) && positive(s.origin.column),id+' origin')
      if(observed.classification==='write')
        assert.deepEqual(s.marks,observed.sites.filter(a=>a[0]==='write').map(a=>['OWNER_WRITE',a[2],a[3]]),
          id+' diagnostic positions must identify the execution site')
      for(const [line,column] of [...s.marks.map(x=>x.slice(1)),...observed.sites.map(x=>x.slice(2))]){
        const text=lines[line-s.line]
        assert(typeof text==='string' && Number.isSafeInteger(column) && column>0 && column<=text.length+1,
          id+' position outside source excerpt at '+line+':'+column)
      }
      assert.deepEqual(s.marks.map((m,i)=>typeof observed.gate[i]==='string'?m[0]:m),observed.gate,id+' diagnostic positions')
    }
    for(const k of ['fail','unknown','proposal'])for(const site of observed[k]??[]){
      assert.match(site,/^[A-Z_]+@[^@]+:[1-9]\d*:[1-9]\d*(?:#[\w-]+)?$/,id+' diagnostic coordinates')
      rules.add(site.split('@')[0])
    }
    if(id.startsWith('project/') && id.endsWith('/navigate')){
      assert.match(observed.entry,/^src\/.+:[1-9]\d*:[1-9]\d*$/,id)
      assert.match(observed.write,/^src\/.+:[1-9]\d*$/,id)
    }
    if(id.startsWith('project/') && id.endsWith('/public')){
      assert(row.adapters?.length,id+' missing adapters')
      for(const a of row.adapters)adapters.add(a)
    }
    if(id.startsWith('cli/')){
      assert.equal(observed.command,id.slice(4))
      const ok=['languages','doctor','check','notes','scan','draft','contracts']
      assert.equal(observed.exit,ok.includes(observed.command)?0:observed.command==='reference'?2:1,id+' exit')
    }
    if(id.startsWith('mcp/')){
      assert.equal(observed.tool,'invaria_'+id.slice(4))
      assert.equal(observed.exit,1,id+' must preserve the blocked verdict')
    }
  }
  sameMembers('rule witnesses',[...rules],manifest.capabilities.rules)
  sameMembers('adapter witnesses',[...adapters],Object.keys(manifest.capabilities.adapters))
}

function metrics(manifest,rows) {
  const categories={},states={pass:0,violation:0,unknown:0,review:0,proposalBlocked:0}
  const projects={direct:0,pass:0,unknown:0,typed:0,syntax:0,top1:0}
  const jvm={runs:0,clear:0,private:0,writes:0,unresolved:0}
  for(const {id,observed:o} of rows) {
    const [group,,scenario]=id.split('/')
    categories[group]=(categories[group]??0)+1
    if(group==='jvm'){
      jvm.runs+=o.alternate?2:1
      const kind=o.gate[0]?.split('@')[0]
      if(!kind)jvm.clear++
      else if(kind==='PRIVATE_ENTRY')jvm.private++
      else if(kind==='OWNER_WRITE')jvm.writes++
      else {
        assert.equal(kind,'UNRESOLVED',id)
        jvm.unresolved++
      }
    }
    if(o.fail) {
      const k=o.fail.length?'violation':o.unknown.length?'unknown':
        o.exit===1?'proposalBlocked':o.exit===3?'review':'pass'
      states[k]++
    }
    if(group==='project') {
      if(scenario==='public' && o.exit===0)projects.pass++
      if(scenario==='direct' && o.fail.some(s=>s.startsWith('OWNER_WRITE@')))projects.direct++
      if(scenario==='unknown' && o.unknown.length)projects.unknown++
      if(scenario==='pin')projects[o.kind]++
      if(scenario==='navigate')projects.top1++
    }
  }
  const cost={}
  const compactRoute=rows.find(r=>r.id==='navigation/compact-route').observed
  assert.equal(compactRoute.exit,1)
  assert(['catalog','instructions','calls','responses'].every(key=>positive(compactRoute[key])),'Missing compact metrics')
  sameMembers('measured navigation cases',Object.values(manifest.measurements).map(x=>x.name),Object.keys(manifest.budget))
  for(const [id,{name,...corpus}] of Object.entries(manifest.measurements)) {
    const ratio=manifest.budget[name]
    const found=rows.find(r=>r.id==='navigation/'+id)
    const {mcp,lookup,follow,routeTokens,...actual}=found.observed
    assert.deepEqual(actual,corpus,'Mismatched navigation corpus for '+name)
    const {fullTokens,files,routeFiles}=actual
    assert([fullTokens,routeTokens,files,routeFiles,lookup,follow].every(positive),'Bad navigation measurement '+name)
    assert(routeTokens/fullTokens<=ratio && routeFiles<files,'Navigation budget exceeded for '+name)
    assert.equal(routeTokens,lookup+follow,'Inconsistent navigation cost for '+name)
    const {compact,full}=mcp
    for(const channel of [compact,full]) {
      assert.equal(channel.first,channel.tools+channel.messages)
      assert(positive(channel.messages)&&positive(channel.tools))
    }
    assert.equal(compact.tools,compactRoute.catalog+compactRoute.instructions,'Mismatched compact tool cost')
    assert(compact.first<fullTokens && compact.first<full.first,'Compact SDK budget exceeded for '+name)
    cost[name]={files,routeFiles,fullTokens,routeTokens,compactFirst:compact.first,fullFirst:full.first}
  }
  return {passed:rows.length,failed:0,categories,states,projects,jvm,cost}
}

export function receipt(manifest,inputs,rows,database) {
  assertRows(manifest,rows)
  const summary=metrics(manifest,rows)
  const body={schema:manifest.schema,release:manifest.release,inputs,summary,database,rows}
  return {...body,sha256:hash(JSON.stringify(body))}
}

export function validateReceipt(report,manifest,inputs,database) {
  assert.equal(report.release,manifest.release,'Stale eval release')
  assert.deepEqual(report.inputs,inputs,'Stale eval inputs. Re-evaluate the reviewed source and fixture set.')
  const reconstructed=receipt(manifest,inputs,report.rows,database)
  assert.deepEqual(report,reconstructed,'Corrupt evaluation receipt or summary')
  return report
}
