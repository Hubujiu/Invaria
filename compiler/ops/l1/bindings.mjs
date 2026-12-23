import { stage, eachBuild } from '../../core/stage.mjs'
import { record } from '../../core/schema.mjs'
import { group, unique } from '../../core/util.mjs'
import { targets, overlay } from '../../core/overlay.mjs'
import { businessInputs } from '../../core/business.mjs'
import { matches, inferredModules, policySite } from '../../core/policy.mjs'
import { reporter } from '../../model/diagnostics.mjs'

export const reload = stage('l1.loadFacts',(input,{store}) => {
  const prior = store.latest()
  const builds = store.variants().map(variant => ({ variant,facts:store.view('facts',variant) }))
  return { ...input,...prior, builds, reuse:true }
},{inputSchema:record})

export const assign = eachBuild('l1.assignModules',(build,work,{store}) => {
  const { facts,variant } = build
  const symbols = targets(facts)
  const policy = store.policy() ?? { modules:{},entities:{} }
  const overlayRows = new Map(store.resolutions().map(r => [r.uncertaintyId,r]))
  const files = facts.files.map(f => f.file)
  const config = Object.keys(policy.modules).length ? policy.modules : inferredModules(files,work.roots)
  const modules = Object.entries(config).map(([id,roots]) => ({ id,roots:[roots].flat(),files:[] }))
  if (policy.layers) for (const [i,level] of policy.layers.entries())
    for (const m of modules) if (level.includes(m.id)) m.layer = i+1
  const model = build.model = { schema:3,variant,modules,entities:[],contracts:[],diagnostics:[],
    dependencies:[], ...overlay(facts,overlayRows,symbols,businessInputs(work,store)) }
  const report = reporter(model), home = new Map()
  for (const file of files) {
    const module = modules.find(m => m.roots.some(root => matches(file,root)))
    if (!module) report('UNOWNED',{file,line:1,column:1},'源码未归入任何模块')
    else { module.files.push(file); home.set(file,module.id) }
  }
  for (const m of modules) if (!m.files.length) report('EMPTY',policySite,'模块没有源码 ' + m.id)
  for (const error of facts.parseErrors) report('PARSE_ERROR',error.site,error.message,{code:error.code,plugin:error.plugin})
  build.context = { policy,home,symbols,report }
})

export const bind = eachBuild('l1.bindEntities',({facts,model,context}) => {
  const { policy,home,symbols,report } = context
  const exported = group(Object.entries(facts.exports),([key]) => {
    const [file,name] = key.split('#')
    return home.get(file) + '#' + name
  })
  const logical = key => unique((exported.get(key) ?? []).map(([,id]) => id))
  // A private member or a path carrier has no public spelling. The policy
  // must opt in and name its exact declaration, never a short name, export
  // alias or a different state that happens to use the same spelling.
  const locations = new Set([...facts.symbols.filter(s=>s.kind==='state' && s.slot),
    ...facts.resources.filter(s=>s.kind==='resource' && s.location)]
    .filter(s=>s.id.startsWith(s.file+'#') && (!Object.hasOwn(facts.exports,s.id) || facts.exports[s.id]===s.id))
    .map(s=>s.id))
  const candidates = []
  for (const [id,e] of Object.entries(policy.entities)) {
    const { owner } = e
    const base = model.modules.find(m => m.id === owner).roots[0].replace(/\/\*$/,'')
    const exact = e.bindingMode==='location'
    const choices = exact ? (locations.has(e.binding) ? [e.binding] : []) :
      facts.exports[e.binding] ? [facts.exports[e.binding]] : logical(e.binding)
    const binding = choices.length === 1 ? choices[0] : e.binding
    const symbol = symbols.get(binding)
    const storage = home.get(symbol?.file)
    const targets = e.public.map(name => {
      const options = name.includes('#') ? unique([base + '/' + name,name].map(k => facts.exports[k]).filter(Boolean)) :
        logical(owner + '#' + name)
      const target = symbols.get(options[0])
      if (options.length === 1 && target?.kind === 'function' && home.get(target.file) === owner) return target.id
      report('ENTRY',policySite,'无法唯一绑定公开入口 ' + owner + '#' + name,{entity:id})
      return null
    })
    const entity = {id,owner,storage,binding,entries:e.public,targets,...(e.bindingMode && {bindingMode:e.bindingMode})}
    model.entities.push(entity)
    if (choices.length===1 && storage && ['resource','state'].includes(symbol?.kind)) candidates.push(entity)
  }
  // A miss can still spell a real symbol. Retain the requested name for
  // diagnostics, but only unique declarations can establish ownership.
  // Resolve aliases together so policy order cannot choose the winner.
  const byBinding = context.byBinding = new Map()
  for (const [binding,rows] of group(candidates,e=>e.binding)) if (rows.length===1) byBinding.set(binding,rows[0])
  for (const e of model.entities) if (byBinding.get(e.binding)!==e) {
    delete e.storage
    report('BINDING',policySite,(e.bindingMode==='location' ? '受保护位置需要唯一的成员或资源声明 ' :
      '受保护状态需要唯一的导出声明 ') + policy.entities[e.id].binding,{entity:e.id})
  }
})
