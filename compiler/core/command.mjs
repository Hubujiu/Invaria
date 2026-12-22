import { transaction } from './store.mjs'
import { ensure, failure } from './util.mjs'
import { validate, object, string, record } from './schema.mjs'

const generation = {type:'integer',minimum:0}
const errorResult = object({error:object({code:string,message:{type:'string'}},['code','message'])},['error'])
function responseSchema(step,mode) {
  const meta = {generationId:generation,...(mode==='write' && {previousGenerationId:generation})}
  const success = object({...step.properties,...meta},[...new Set([...(step.required ?? []),...Object.keys(meta)])],
    step.additionalProperties ?? true)
  return {...record,anyOf:[success,errorResult]}
}

export function defineCommand({ name, description, inputSchema, steps, positionals = [], outputSchema, aliases = [], select,
  prepare, afterCommit }) {
  ensure(/^[a-z][a-z0-9.-]*( [a-z][a-z0-9.-]*)*$/.test(name) && description && inputSchema &&
    steps?.length && steps.every(step => step.run), 'INVALID_COMMAND', 'Invalid command ' + name)
  const mode = steps.some(op => op.mode === 'write') ? 'write' : 'read'
  outputSchema ??= responseSchema(steps.at(-1).outputSchema,mode)
  return Object.freeze({ name, description, inputSchema, outputSchema, steps, mode, positionals, aliases,select,prepare,afterCommit,
    tool:'invaria_' + name.replace(/[ .-]/g,'_') })
}

export function createBus(specs) {
  const commands = new Map(), tools = new Map(), operations = new Map()
  for (const spec of specs) {
    ensure(!tools.has(spec.tool), 'DUPLICATE_COMMAND', spec.tool)
    tools.set(spec.tool, spec)
    for (const name of [spec.name,...spec.aliases]) {
      ensure(!commands.has(name), 'DUPLICATE_COMMAND', name)
      commands.set(name,spec)
    }
    for (const op of spec.steps) {
      ensure(!operations.has(op.id) || operations.get(op.id) === op, 'DUPLICATE_OP', op.id)
      operations.set(op.id,op)
    }
  }
  const describe = () => specs.map(({ name, description, inputSchema, outputSchema, mode, tool, steps, positionals }) =>
    ({ name, description, inputSchema, outputSchema, mode, tool, pipeline:steps.map(s => s.id), positionals }))
  const mcpTools = () => describe().map(({ tool:name, description, inputSchema, outputSchema, mode }) =>
    ({ name, description, inputSchema, outputSchema, annotations:{ readOnlyHint:mode === 'read' } }))
  async function dispatch(name, args, { root, actor = 'human', ...services } = {}) {
    const spec = lookup(name)
    ensure(spec, 'UNKNOWN_COMMAND', 'Unknown command ' + name)
    validate(spec.inputSchema, args, spec.name)
    // Long-running model calls must never hold the SQLite writer. The write
    // op verifies both the generation and worktree again before publishing.
    const prepared = await spec.prepare?.(args,{...services,root,actor,
      read:fn=>transaction(root,'read',db=>fn(db.read,db.root))})
    const response = await transaction(root, spec.mode, async db => {
      const previous = db.read.latest().generationId
      const ctx = { ...services, root:db.root, actor, args, prepared }
      const log = db.audit?.(spec.name,actor==='ai' ? 'ai' : args.actor ?? actor,args)
      let value = args
      for (const step of spec.steps) {
        if (spec.select && !spec.select(step,value)) continue
        value = await step.run(value, { ...ctx, store:db[step.mode] })
        if (step.mode==='write') log.step(step.id,value)
      }
      const generationId = db.read.latest().generationId
      const result = { ...value, generationId, ...(spec.mode === 'write' && { previousGenerationId:previous }) }
      validate(spec.outputSchema, result, spec.name + ' output', 'INVALID_OUTPUT')
      log?.finish()
      return result
    })
    return spec.afterCommit ? spec.afterCommit(response,args,{...services,root,actor},dispatch) : response
  }
  function lookup(name) {
    if (name.startsWith('op ')) {
      const id = name.slice(3)
      const key = id.replace(/^l1\./,'policy.').replace(/^l3\.query\./,'').replaceAll('.',' ')
      // Only public entry points are addressable. A write always completes its
      // dependent stages in the same transaction.
      return commands.get(key) ?? specs.find(s=>s.steps[0].id===id && s.steps[0].id!=='l1.initialize')
    }
    return commands.get(name) ?? tools.get(name)
  }
  return Object.freeze({ describe, mcpTools, dispatch, lookup,
    async invoke(...args) { try { return await dispatch(...args) } catch (e) { return failure(e) } }
  })
}
