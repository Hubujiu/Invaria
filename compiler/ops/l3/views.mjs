import { defineOp } from '../../core/op.mjs'
import { ensure } from '../../core/util.mjs'
import { object,record,string,integer,list } from '../../core/schema.mjs'

export const views = ['facts','model','projection'].map(kind => defineOp({
  id:'l3.query.' + kind,mode:'read',inputSchema:object({variant:string,generationId:integer}),outputSchema:object({[kind]:record},[kind]),
  execute({variant,generationId},{store}) {
    ensure(!generationId || generationId===store.latest().generationId,'GENERATION_CHANGED','The generation changed')
    return {[kind]:store.view(kind,variant)}
  }
}))
export const status = defineOp({ id:'l3.query.status',mode:'read',inputSchema:object(),outputSchema:object({variants:list(string)},['variants'],true),
  execute(_, {store}) { return { ...store.latest(),variants:store.variants() } }
})
