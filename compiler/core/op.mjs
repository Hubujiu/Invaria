import { validate } from './schema.mjs'
import { ensure } from './util.mjs'

export function defineOp({ id, mode, inputSchema, outputSchema, execute }) {
  ensure(/^[a-z][\w-]*\.[\w.-]+$/.test(id) && ['read','write'].includes(mode) &&
    inputSchema && outputSchema && typeof execute === 'function', 'INVALID_OP','Invalid operation ' + id)
  return Object.freeze({ id, mode, inputSchema, outputSchema,
    async run(input, ctx) {
      validate(inputSchema, input, id + ' input')
      const output = await execute(input, ctx)
      return validate(outputSchema, output, id + ' output', 'INVALID_OUTPUT')
    }
  })
}
