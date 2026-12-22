import { defineOp } from './op.mjs'
import { object, list, record } from './schema.mjs'

// Internal stages carry a per-invocation value. The bus alone selects which
// stages are legal together and which ones may persist it.
export const workspace = object({ builds:list(record) }, ['builds'], true)
export function stage(id, execute, { mode = 'read', inputSchema = workspace, outputSchema = workspace } = {}) {
  return defineOp({ id, mode, inputSchema, outputSchema, execute })
}

export function eachBuild(id, run) {
  return stage(id, async (work, ctx) => {
    for (const build of work.builds) await run(build,work,ctx)
    return work
  })
}
