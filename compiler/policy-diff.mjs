// Explain changes to the proposed policy without granting it authority.
// Compare the same HEAD sources in both views. No inferred permission is a
// source dependency, and approvals are required even for formatting edits.
import { isDeepStrictEqual as same } from 'node:util'
import { policyOf } from './architecture.mjs'
import { analysisOptions, builds } from './analysis.mjs'
import { dependencyLimits } from './dependencies.mjs'
import { analysisFile, compare, config, hash } from './snapshot.mjs'

const keys=(a,b)=>[...new Set([...Object.keys(a??{}),...Object.keys(b??{})])].sort(compare)
const get=(v,k)=>v&&Object.hasOwn(v,k)?v[k]:undefined
const unique=(a,b)=>[...new Set([...a,...b])].sort(compare)
const labels={
  root:'模块目录',ownerScope:'所有者目录',owner:'写入所有者',binding:'保护对象',entity:'实体保护',
  entry:'公开入口',primary:'相对入口的首目录',dependency:'可直接依赖',constraint:'依赖规则',layer:'模块层级',
  cycle:'禁止循环依赖',contract:'入口契约',signature:'签名约束',verification:'行为验证',
  assertion:'必需断言',order:'断言次序',authority:'验证公钥指纹',intent:'验证意图',test:'受保护测试',
  build:'受检构建',analysis:'构建参数',format:'文件内容变化',invalid:'候选无效'
}
const cap=256
function compact(value){
  if(value===undefined)return null
  if(typeof value!=='string')return value
  const s=String(value)
  return s.length<=144?s:Array.from(s.slice(0,128)).slice(0,112).join('')+'… #'+hash(s).slice(0,12)
}
function members(a=[],b=[],change){
  const before=new Set(a),after=new Set(b)
  for(const id of unique(a,b))if(before.has(id)!==after.has(id))change(id,after.has(id))
}

function ownership(a,b,add){
  const roots=p=>new Map(Object.entries(p.modules).flatMap(([id,dirs])=>[dirs].flat().map(d=>[d,id])))
  const before=roots(a),after=roots(b)
  const sharedOwners=new Set(Object.keys(a.entities).filter(id=>a.entities[id].owner===get(b.entities,id)?.owner)
    .map(id=>a.entities[id].owner))
  for(const root of unique(before.keys(),after.keys())) {
    const old=before.get(root),now=after.get(root)
    if(old===now)continue
    const was=sharedOwners.has(old),is=sharedOwners.has(now)
    add(was||is?'ownerScope':'root',root,old,now,is===was?'changed':is?'widened':'narrowed')
  }
  for(const id of [...sharedOwners].sort(compare)){
    const first=p=>[p.modules[id]].flat()[0]
    if(first(a)!==first(b))add('primary',id,first(a),first(b))
  }
  for(const id of keys(a.entities,b.entities)){
    const x=get(a.entities,id),y=get(b.entities,id)
    if(!x||!y) {
      add('entity',id,x?.binding,y?.binding,y?'narrowed':'widened')
      continue
    }
    for(const key of ['owner','binding'])if(x[key]!==y[key])add(key,id,x[key],y[key])
    members(x.public,y.public,(entry,on)=>add('entry',id,on?undefined:entry,on?entry:undefined,on?'widened':'narrowed'))
  }
}

function boundaries(a,b,add){
  if(a.acyclic!==b.acyclic)add('cycle',config,!!a.acyclic,!!b.acyclic,b.acyclic?'narrowed':'widened')
  if(same(a.dependencies,b.dependencies)&&same(a.layers,b.layers))return
  const x=dependencyLimits(a),y=dependencyLimits(b)
  const ids=Object.keys(a.modules).filter(k=>Object.hasOwn(b.modules,k)).sort(compare)
  // Do not enumerate a large Cartesian product. The declaration-level
  // comparison still runs and consumers can see that the pair list is partial.
  const partial=ids.length*ids.length*(1+x.rules.length+y.rules.length)>1000000
  if(!partial)for(const from of ids)for(const to of ids){
    if(from===to)continue
    const old=x.allowed(from,to),now=y.allowed(from,to)
    if(old!==now)add('dependency',from+' → '+to,old,now,now?'widened':'narrowed')
  }
  const levels=p=>new Map(p.layers?.flatMap((mods,i)=>mods.map(id=>[id,i+1])))
  const left=levels(a),right=levels(b)
  for(const id of unique(left.keys(),right.keys()))
    if(left.get(id)!==right.get(id))add('layer',id,left.get(id),right.get(id))
  const named=d=>d&&[...d.from].sort(compare).join(', ')+' '+(d.only?'only':'deny')+
    ' ['+[...(d.only??d.deny)].sort(compare).join(', ')+']'
  for(const id of keys(a.dependencies,b.dependencies)) {
    const old=named(get(a.dependencies,id)),now=named(get(b.dependencies,id))
    if(old!==now)add('constraint',id,old,now)
  }
  return partial
}

function contracts(a,b,add){
  for(const id of keys(a.contracts,b.contracts)){
    const x=get(a.contracts,id),y=get(b.contracts,id)
    const subject=c=>c&&c.entity+' / '+c.entry
    if(subject(x)!==subject(y))add('contract',id,subject(x),subject(y),x&&y?'changed':y?'narrowed':'widened')
    const check=(kind,old,now)=>{
      if(old!==now)add(kind,id,old,now,old&&now?'changed':now?'narrowed':'widened')
    }
    check('signature',x?.signature,y?.signature)
    const v=x?.verify,w=y?.verify
    check('verification',v?.test,w?.test)
    if(!v||!w)continue
    if(v.key!==w.key)add('authority',id,hash(v.key).slice(0,16),hash(w.key).slice(0,16))
    if(v.intent!==w.intent)add('intent',id,v.intent,w.intent)
    members(v.assertions,w.assertions,(name,on)=>add('assertion',id,on?undefined:name,on?name:undefined,
      on?'narrowed':'widened'))
    if(!same(v.assertions,w.assertions)&&same([...v.assertions].sort(compare),[...w.assertions].sort(compare)))
      add('order',id,v.assertions.join(', '),w.assertions.join(', '))
  }
}

function configurations(base,head,add) {
  const variants=input=>new Map(builds(analysisOptions(input.analysis,input.sourceRoots)).map(({id,options})=>[id??'default',options]))
  const a=variants(base),b=variants(head)
  for(const id of unique(a.keys(),b.keys())){
    const x=a.get(id),y=b.get(id)
    if(!x||!y){
      add('build',id,!!x,!!y,y?'narrowed':'widened')
      continue
    }
    for(const adapter of keys(x,y))for(const key of keys(x[adapter],y[adapter])) {
      const old=x[adapter]?.[key],now=y[adapter]?.[key]
      if(!same(old,now))add('analysis',[id,adapter,key].join(' / '),JSON.stringify(old),JSON.stringify(now))
    }
  }
}

export function policyDiff(base,head,trusted,proposal,policy){
  const counts={widened:0,narrowed:0,changed:0}
  const groups={widened:[],narrowed:[],changed:[]}
  let size=0,partial=false
  function add(kind,subject,before,after,effect='changed'){
    counts[effect]++
    size++
    if(groups[effect].length<cap)
      groups[effect].push({effect,kind,label:labels[kind],subject:compact(subject),before:compact(before),after:compact(after)})
  }
  if(!proposal)add('invalid',policy.errorFile)
  else {
    if(base.policy!==head.policy){
      const a=policyOf(base.policy,base.sourceRoots),b=policyOf(head.policy,head.sourceRoots)
      ownership(a,b,add)
      partial=boundaries(a,b,add)
      contracts(a,b,add)
      if(!size)add('format',config)
    }
    if(policy.analysis){
      const previous=size
      configurations(base,head,add)
      if(size===previous)add('format',analysisFile)
    }
  }
  for(const {file} of policy.tests??[]){
    const old=base.tests?.[file],now=head.tests?.[file]
    const pin=s=>s===undefined?undefined:hash(s).slice(0,16)
    add('test',file,pin(old),pin(now),now===undefined?'widened':'changed')
  }
  const rows=Object.values(groups).flat().slice(0,cap)
  const effects={counts,rows,...(size>rows.length&&{omitted:size-rows.length}),...(partial&&{pairsOmitted:true})}
  if(proposal){
    const ids=new Set(proposal.diagnostics.map(d=>d.id))
    const absent=trusted.diagnostics.filter(d=>!ids.has(d.id))
    effects.baselineOnly=absent.length
    effects.examples=absent.slice(0,8).map(d=>d.id)
  }
  return effects
}
