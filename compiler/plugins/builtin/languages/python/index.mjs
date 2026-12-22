import { python } from '../../python.mjs'

export const manifest = {
  id:'lang-python',kind:'language',version:'3.0.0',optionsKey:'python',
  languages:['Python'],extensions:['.py'],batch:true,
  sample:{'src/probe.py':'def probe(): pass'},configSchema:{type:'object',additionalProperties:false},
  description:'CPython AST, lexical scopes and import bindings'
}
export const parse = params => python('python',params)
