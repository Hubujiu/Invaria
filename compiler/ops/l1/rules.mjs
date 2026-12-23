import { posix } from 'node:path'
import { eachBuild } from '../../core/stage.mjs'
import { group, unique } from '../../core/util.mjs'
import { policySite } from '../../core/policy.mjs'
import { pathEdges, writeIndex } from '../../model/paths.mjs'
import { ids } from '../../model/reasoning.mjs'
import { cycles, dependencyLimits, moduleLinks, describeLink } from '../../model/dependencies.mjs'

export const ownership = eachBuild('l1.evalOwnership',({facts,model,context}) => {
  const { home,symbols,report,byBinding } = context
  const { paths } = writeIndex(model,home,symbols,facts.branches,(entity,entry,edge)=>{
    report('CONTEXT_LIMIT',edge,'入口 '+entry+' 的调用上下文超过遍历上限，写入路径待复核',
      {entity:entity.id,entry,action:'review'})
  })
  const owners = group(model.entities,e => e.owner)
  for (const a of model.accesses) {
    const e = byBinding.get(a.binding)
    if (e && a.kind === 'write' && home.get(a.file) !== e.owner)
      report('OWNER_WRITE',a,'只有 ' + e.owner + ' 可以写入 ' + e.id,{entity:e.id})
  }
  for (const [owner,rules] of owners) {
    // Public entry names are checked against the owner independently of
    // resource binding. Keep the owner boundary even if every binding fails.
    // The optional entity anchor must be valid and independent of policy order.
    const allowed = new Set(rules.flatMap(e => e.targets).filter(Boolean))
    const [entity] = unique(rules.filter(e=>byBinding.get(e.binding)===e).map(e=>e.id))
    const scope = {owner,...(entity && {entity})}
    for (const e of rules) {
      if (byBinding.get(e.binding)!==e) {
        e.paths = e.targets.map(()=>null)
        continue
      }
      const trace = paths(e)
      e.paths = e.targets.map(trace)
      for (const entry of allowed) {
        if (e.targets.includes(entry)) continue
        const shortest = trace(entry)
        if (!shortest) continue
        // Keep a static finding anchored at its original site even when an
        // approval adds a shorter route to the very same violation.
        const {staticPath,...effective} = shortest
        const path = staticPath ?? effective
        report('ENTRY_SCOPE',model.calls[path.calls[0]] ?? model.accesses[path.write],
          '公开入口 ' + entry + ' 未获授权写入 ' + e.id,{ entity:e.id,path,
            assumptions:ids(pathEdges(model,path)),
            ...(staticPath && {shorterPath:effective,shorterPathAssumptions:ids(pathEdges(model,effective))}) })
      }
    }
    const rejected = new Set()
    for (const dep of facts.imports) {
      if (dep.typeOnly || home.get(dep.target) !== owner || home.get(dep.file) === owner) continue
      for (const name of dep.names) {
        const key = dep.target + '#' + name
        const target = facts.exports[key]
        if (name === '*' || allowed.has(target) || !target) continue
        rejected.add(dep.file + '\0' + target)
        report('PRIVATE_ENTRY',dep,'导入未公开的入口 ' + key,scope)
      }
    }
    for (const row of [...model.calls,...facts.references]) {
      if (home.get(symbols.get(row.to)?.file) !== owner || home.get(row.file) === owner ||
        allowed.has(row.to) || rejected.has(row.file + '\0' + row.to)) continue
      report('PRIVATE_ENTRY',row,'引用未公开的入口 ' + row.to,scope)
    }
  }
})

export const dependencies = eachBuild('l1.evalDependencies',({facts,model,context}) => {
  const { policy,home,symbols,report } = context
  const observed = moduleLinks({ ...facts,calls:model.calls,accesses:model.accesses },home,symbols)
  model.dependencies = observed.map(describeLink)
  const limits = dependencyLimits(policy)
  for (const pair of observed) {
    const {from,to,first} = pair
    for (const rule of limits.rules) if (limits.denied(from,to,rule))
      report('DEPENDENCY',first,'依赖规则 ' + rule.id + ' 禁止 ' + from + ' 直接依赖 ' + to,{from,to,constraint:rule.id,type:'module'})
    if (limits.upward(from,to)) report('LAYER',first,from + ' 不能反向依赖上层模块 ' + to,{from,to})
  }
  if (policy.acyclic) for (const {path,members} of cycles(observed))
    report('CYCLE',path[0].first,'循环依赖 ' + [path[0].from,...path.map(p => p.to)].join(' → '),
      { members,path:path.map(describeLink),assumptions:path.map(pair=>pair.first.uncertaintyId).filter(Boolean) })
  for (const [id,rule] of Object.entries(policy.forbidImports ?? {})) {
    for (const a of facts.anchors) {
      if (a.kind !== 'import-anchor' || rule.except?.includes(a.file)) continue
      const dest = a.target ?? a.module
      if (dest && posix.matchesGlob(a.file,rule.from) && posix.matchesGlob(dest,rule.to))
        report('DEPENDENCY',a,'导入规则 ' + id + ' 禁止 ' + a.file + ' 依赖 ' + dest,{from:a.file,to:dest,constraint:id,type:'import'})
    }
  }
})

export const contracts = eachBuild('l1.evalStaticContracts',({model,context}) => {
  const { policy,symbols,report } = context
  for (const [id,c] of Object.entries(policy.contracts ?? {})) {
    const e = model.entities.find(e => e.id === c.entity)
    const target = e.targets[e.entries.indexOf(c.entry)]
    const decl = symbols.get(target)
    const entry = { id,entity:e.id,entry:c.entry,target,expected:c.signature,signature:decl?.signature ?? null }
    if (decl?.signature !== c.signature) report(decl?.signature ? 'SIGNATURE' : 'SIGNATURE_UNKNOWN',
      decl ?? policySite,'入口签名不符合声明 ' + id,{entity:e.id,contract:id})
    model.contracts.push(entry)
  }
})
