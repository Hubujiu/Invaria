import { defineOp } from '../../core/op.mjs'
import { object, string, record, list as array } from '../../core/schema.mjs'
import { ensure } from '../../core/util.mjs'
import { configured, load, probe, resolveSource } from '../../plugins/loader.mjs'
import { describe, descriptions, registry } from '../../plugins/registry.mjs'

const idSchema = object({ id:string },['id'])
export const list = defineOp({
  id:'plugin.list', mode:'read', inputSchema:object(), outputSchema:object({plugins:array(record)},['plugins']),
  async execute(_, { store }) { return { plugins:await descriptions(store.plugins()) } }
})
export const probeOp = defineOp({
  id:'plugin.probe', mode:'read', inputSchema:object({ id:string }), outputSchema:object({results:array(record)},['results']),
  async execute({ id }, { store }) {
    const { plugins } = await registry(store.plugins(),{includeDisabled:!!id})
    const selected = plugins.filter(p => !id || p.id === id)
    ensure(selected.length || !id,'NO_PLUGIN','Unknown plugin ' + id)
    const results = []
    for (const plugin of selected) results.push({id:plugin.id,...await probe(plugin)})
    return { results }
  }
})

function mutation(action, inputSchema = idSchema) {
  return defineOp({
    id:'plugin.' + action, mode:'write', inputSchema, outputSchema:record,
    async execute(input, { root, store }) {
      const records = await descriptions(store.plugins())
      const before = records.find(p => p.id === input.id)
      let after
      if (action === 'install') {
        const plugin = configured(await load(resolveSource(root,input.source)),input)
        ensure(!records.some(p => p.id === plugin.id),'PLUGIN_CONFLICT','Plugin already installed ' + plugin.id)
        await probe(plugin)
        after = describe(plugin)
      } else {
        ensure(before, 'NO_PLUGIN','Unknown plugin ' + input.id)
        if (action === 'remove') ensure(!before.builtin,'PLUGIN_CONFLICT','Disable a built-in plugin instead')
        else {
          after = { ...before, ...(action === 'config' ? { config:input.config } : { enabled:action === 'enable' }) }
          if (action === 'enable' || action === 'config') {
            const { plugins } = await registry([after], {includeDisabled:true})
            const plugin = plugins.find(p => p.id === input.id)
            if (plugin.enabled) await probe(plugin)
            after = describe(plugin)
          }
        }
      }
      store.plugin(after?.id ?? before.id,after)
      return { change:{ before:before ?? null, after:after ?? null } }
    }
  })
}
export const mutations = [
  mutation('install',object({ source:string, config:record },['source'])),
  mutation('enable'), mutation('disable'), mutation('remove'),
  mutation('config',object({ id:string, config:record },['id','config']))
]
