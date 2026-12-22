import path from 'node:path'
import { defineOp } from '../../core/op.mjs'
import { object, record, integer, string } from '../../core/schema.mjs'
import { destination, publish } from '../../core/publish.mjs'
import { limits, resolutionsFile } from '../../core/snapshot.mjs'
import { claimDigest } from '../../core/overlay.mjs'
import { canonical, ensure, json } from '../../core/util.mjs'

export const history = defineOp({
  id:'history.list', mode:'read', inputSchema:object({
    limit:{...integer,maximum:100},offset:{type:'integer',minimum:0}
  }),outputSchema:record,
  execute:(input,{store})=>store.operations(input)
})

export const undo = defineOp({
  id:'history.undo', mode:'write', inputSchema:object({id:integer,generationId:integer}),outputSchema:record,
  execute:(input,{store,actor})=>({change:store.undo(input,actor)})
})

export const exportResolutions = defineOp({
  id:'uncertainty.exportResolutions',mode:'write',inputSchema:object({file:string}),outputSchema:record,
  execute({file=resolutionsFile},{store,root}) {
    const dest = destination(root,file,resolutionsFile)
    const resolutions = store.resolutions().filter(row=>row.status!=='pending')
      .map(row=>row.claimDigest ? row : {...row,claimDigest:claimDigest(row)})
    const relative = path.relative(root,dest).split(path.sep).join('/')
    ensure(!store.latest().roots?.some(r=>relative.startsWith(r+'/')),'INVALID_OUTPUT','Choose a separate review file')
    const body = json({schema:3,resolutions:canonical(resolutions)})
    ensure(Buffer.byteLength(body)<=limits.resolutions,'INVALID_OUTPUT','Resolution archive exceeds 12 MiB')
    publish([[dest,body]])
    return {file:dest,count:resolutions.length}
  }
})
