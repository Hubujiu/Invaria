import { python } from '../python.mjs'
export const manifest = {
  id:'lang-sql', kind:'language', version:'3.0.0', languages:['SQL'], extensions:['.sql'],
  sample:{'src/probe.sql':'CREATE TABLE sample(id INT)'},configSchema:{type:'object',additionalProperties:false},
  description:'SQLGlot static DDL and DML table references',batch:true
}
export const parse = params => python('sql',params)
