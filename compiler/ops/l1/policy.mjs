import { destination,publish } from '../../core/publish.mjs'
import { defineOp } from '../../core/op.mjs'
import { record,object,choice,string,list } from '../../core/schema.mjs'
import { readPolicy, validatePolicy } from '../../core/policy.mjs'
import { config } from '../../core/snapshot.mjs'
import { ensure, json } from '../../core/util.mjs'

export const seed = defineOp({
  id:'l1.initialize',mode:'write',inputSchema:record,outputSchema:record,
  execute(input,{args,store,root}) {
    if (args.initFromRepo) {
      if (store.policy()) return { ...input,change:{ initialized:false,existingPolicyPreserved:true } }
      store.setPolicy(readPolicy(root))
      return { ...input,change:{ initialized:true } }
    }
    return input
  }
})
function mutation(name, schema, update) {
  return defineOp({
    id:'l1.' + name,mode:'write',inputSchema:schema,outputSchema:record,
    execute(input,ctx) {
      const before = ctx.store.policy()
      const after = validatePolicy(update(structuredClone(before) ?? { modules:{},entities:{} },input,ctx))
      ctx.store.setPolicy(after)
      return { change:{ before,after } }
    }
  })
}
export const importPolicy = mutation('importPolicy',object({ file:string,policy:record }),(_,input,{root}) => {
  ensure(!input.file || !input.policy,'INVALID_INPUT','Specify a file or policy')
  return input.policy ?? readPolicy(root,input.file)
})
export const setModule = mutation('setModule',object({ id:string, path:string, paths:list(string) },['id']),
  (p,{id,path,paths}) => {
    ensure(!!path !== !!paths,'INVALID_INPUT','Specify a path or paths')
    return { ...p,modules:{ ...p.modules,[id]:paths ?? path } }
  })
export const setEntity = mutation('setEntity',object({ id:string,binding:string,bindingMode:choice('export','location'),
  owner:string,public:list(string) },
  ['id','binding','owner','public']),(p,{ id,...entity }) => ({ ...p,entities:{...p.entities,[id]:entity} }))
export const setRule = mutation('setRule',object({
  type:choice('dependencies','contracts','layers','acyclic','uncertainty','forbidImports'),id:string,value:{}
},['type','value']),(p,{type,id,value}) => {
  if (['acyclic','layers'].includes(type)) {
    ensure(!id,'INVALID_INPUT','This rule has no id')
    if (value === null) delete p[type]
    else p[type] = value
  } else {
    ensure(id,'INVALID_INPUT','Missing rule id')
    p[type] = { ...p[type],[id]:value }
    if (value === null) delete p[type][id]
  }
  return p
})
export const getPolicy = defineOp({
  id:'l1.readPolicy',mode:'read',inputSchema:object(),outputSchema:object({policy:{anyOf:[record,{type:'null'}]}},['policy']),
  execute(_, {store}) { return { policy:store.policy() } }
})

export const exportPolicy = defineOp({
  id:'l1.exportPolicy',mode:'write',inputSchema:object({file:string}),outputSchema:object({file:string,policy:record},['file','policy']),
  execute({file = config},{store,root}) {
    const policy = store.policy()
    ensure(policy,'NO_POLICY','No internal policy to export')
    const dest = destination(root,file,config)
    publish([[dest,json(policy)]])
    return { file:dest,policy }
  }
})
