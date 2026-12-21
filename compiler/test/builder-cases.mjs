// These functions receive an injected callable client after static analysis.
// Neither the adapter nor the rules may assume which driver the caller uses.
export const file='src/catalog/builder.ts'
const change=(id,body,qty=9,operation='UPDATE')=>({id,body,qty,operation,expect:'review'})
const idle=(id,body,expect='none')=>({id,body,qty:12,operation:'',expect})
const sql=`"UPDATE warehouse_stock SET quantity=9 WHERE sku='tea'"`
export const cases=[
  idle('read',`await db('warehouse_stock').where('sku','tea').select('quantity')`),
  idle('unused',`const q=db('warehouse_stock')`),
  idle('similar',`await db('warehouse_stock_old').where({sku:'tea'}).update({quantity:0})`),
  idle('post',`log.info('warehouse_stock'); log.info(${sql})`),
  idle('compiled',`db('warehouse_stock').update({quantity:0}).toSQL()`,'review'),
  idle('lazy',`const q=db('warehouse_stock').where({sku:'tea'}).del()`,'review'),
  change('direct',`await db('warehouse_stock').where('sku','tea').update({quantity:0})`,0),
  change('quoted',`await db('main.warehouse_stock').where({sku:'tea'}).update({quantity:9})`),
  change('steps',`const table='warehouse_'+'stock'
  const stock=db(table)
  const target=stock.where('sku','tea')
  await target.decrement('quantity',3)`),
  change('increment',`await db('warehouse_stock').whereIn('sku',['tea']).increment('quantity',1)`,13),
  change('alias',`const tx=db; await tx('warehouse_stock').whereNotNull('sku')['up'+'date']({quantity:9})`),
  change('del',`await db('warehouse_stock').del()`,null,'DELETE'),
  change('remove',`await db('warehouse_stock').where('sku','tea').delete()`,null,'DELETE'),
  change('insert',`await db('warehouse_stock').insert({sku:'bread',quantity:2})`,12,'INSERT'),
  change('batch',`await db.batchInsert('warehouse_stock',[{sku:'milk',quantity:4}])`,12,'INSERT'),
  change('inTransaction',`await db.transaction(async (tx:any)=>{await tx('warehouse_stock').update({quantity:9})})`),
  change('dynamic',`await db(group).where('sku','tea').update({quantity:9})`),
  change('apply',`await Reflect.apply(db.raw,db,[${sql}])`),
  change('call',`await db.raw.call(db,${sql})`),
  change('list',`const inputs=[${sql}]; await db.raw.apply(db,inputs)`),
  change('mutated',`const inputs=['SELECT 1']; inputs[0]=${sql}; await db.raw.apply(db,inputs)`),
  change('escaped',`const inputs=['SELECT 1']; const alias=inputs; alias[0]=${sql}; await Reflect.apply(db.raw,db,inputs)`),
  change('spread',`const inputs=[${sql}]; await Reflect.apply(db.raw,db,[...inputs])`),
  change('get',`const send=Reflect.get(db,'r'+'aw'); await Reflect.apply(send,db,[${sql}])`),
  change('bind',`const send=db.raw.bind(db); await send(${sql})`),
  change('delegate',`await ops.warehouse_stock.update({where:{sku:'tea'},data:{quantity:9}})`),
  change('renamed',`const stock=ops['warehouse_'+'stock']; await stock.deleteMany({})`,null,'DELETE'),
  change('dynamicTable',`await db(group).del()`,null,'DELETE'),
  change('tableMethod',`await db.table(group).delete()`,null,'DELETE'),
  change('orderWhere',`await db('warehouse_stock').orderByRaw('sku').del()`,null,'DELETE'),
  change('condition',`await db('warehouse_stock').whereRaw('1').orWhereRaw('1').del()`,null,'DELETE'),
  change('clearWhere',`await db('warehouse_stock').where({sku:'none'}).clearWhere().delete()`,null,'DELETE'),
  idle('uninvoked',`const raw=db.raw.bind(db,${sql})`),
  idle('boundLogger',`const send=log.info.bind(log,${sql});send()`),
  idle('localLogger',`function send(q:string){return log.info(q)};send(${sql})`),
  change('boundStatement',`const raw=db.raw.bind(db,${sql})
  await raw()`),
  change('inlineBind',`await db.raw.bind(db,${sql})()`),
  change('boundBuilder',`const table=db('warehouse_stock');const remove=table.del.bind(table);await remove()`,null,'DELETE'),
  change('rawArrow',`const write=(s:string)=>db.raw(s);await write(${sql})`),
  change('rawLocal',`function execute(s:string){return db.raw(s)}
  await execute(${sql})`),
  change('rawMethod',`const handle={exec:(s:string)=>db.raw(s)};await handle.exec(${sql})`),
  change('returnedBuilder',`const sel=(t:string)=>db(t);await sel('warehouse_stock').del()`,null,'DELETE'),
  change('nestedChain',`const stock=db('warehouse_stock');await stock.clone().whereNotBetween('quantity',[1,8]).del()`,null,'DELETE'),
  change('boundList',`const raw=db.raw.bind(db);await Reflect.apply(raw,db,[${sql}])`),
  change('dynamicRaw',`await db.raw(sqlText)`),
  change('fromParam',`await ops[group].update({where:{sku:'tea'},data:{quantity:9}})`),
  // No imports or fixed variable names reveal the identity of these
  // clients. Run the exact same code with real injected Knex callables.
  change('member',`await ops.db('warehouse_stock').del()`,null,'DELETE'),
  change('scope',`await ops.tx('warehouse_stock').update({quantity:9})`),
  change('service',`await ops.tools.knex('warehouse_stock').where('sku','tea').update({quantity:9})`),
  change('querySlot',`await ops.query('warehouse_stock').del()`,null,'DELETE'),
  change('computed',`const open=ops['d'+'b'];await open('warehouse_stock').del()`,null,'DELETE'),
  change('callBuilder',`await db.call(null,'warehouse_stock').del()`,null,'DELETE'),
  change('applyBuilder',`await db.apply(null,['warehouse_stock']).where('sku','tea').del()`,null,'DELETE'),
  change('reflectBuilder',`await (Reflect.apply(ops.db,ops,['warehouse_stock']) as any).update({quantity:9})`),
  change('getBuilder',`await Reflect.get(ops,'db')('warehouse_stock').del()`,null,'DELETE'),
  change('passTable',`const send=db.bind(null,'warehouse_stock')
  await send().del()`,null,'DELETE'),
  change('passClient',`await db.bind(null)('warehouse_stock').del()`,null,'DELETE'),
  change('passBoth',`const t=ops.db.bind(ops,'warehouse_stock')
  const query=t.bind(null,'warehouse_stock_old')
  await (Reflect.apply(query,null,[]) as any).del()`,null,'DELETE'),
  change('column',`await db('warehouse_stock').column('quantity').del()`,null,'DELETE'),
  change('as',`await ops.db('warehouse_stock as s').where('sku','tea').del()`,null,'DELETE'),
  change('dynamicUpdate',`await db(group).update('quantity',9)`),
  change('mutable',`let q=db('warehouse_stock_old')
  q=db('warehouse_stock')
  await q.del()`,null,'DELETE'),
  change('late',`let q; q=ops.db('warehouse_stock');await q.where('sku','tea').del()`,null,'DELETE'),
  change('chooser',`const rows=group?ops.db('warehouse_stock'):db('warehouse_stock_old')
  await rows.update({quantity:9})`),
  change('chooseName',`await ops.db(group?'warehouse_stock':'warehouse_stock_old').del()`,null,'DELETE'),
  change('dynamicApply',`const a=['other']; a[0]=group;await db.apply(null,a).del()`,null,'DELETE'),
  change('mutableBound',`const a=['warehouse_stock_old'];const b=a
  b[0]=group; await (Reflect.apply(ops.db,ops,a) as any).del()`,null,'DELETE'),
  change('chained',`const connect=(label:string)=>ops.db(label)
  await connect('warehouse_stock').where({sku:'tea'}).update({quantity:9})`),
  change('tagged',`await ops.db('warehouse_stock').comment('order').del()`,null,'DELETE'),
  idle('memberRead',`await ops.db('warehouse_stock').where('sku','tea').select('quantity')`),
  idle('boundIdle',`const q=ops.db.bind(ops,'warehouse_stock')`),
  idle('boundRead',`await db.bind(null,'warehouse_stock')().select('quantity')`),
  idle('userObject',`const app={set(){},lookup(id:string){return {update:(k:string)=>k}}}
  app.lookup('warehouse_stock').update('price')`),
  idle('inactive',`const s=group?ops.db('warehouse_stock'):db('warehouse_stock_old')
  await s.where('sku','tea').first('quantity')`),
  change('dynamicSelector',`await ops.db('warehouse_stock')[ops.verb]()`,null,'DELETE'),
  change('dynamicHandle',`const q=ops.db('warehouse_stock').where('sku','tea')
  await Reflect.apply(Reflect.get(q,ops.verb),q,[])`,null,'DELETE'),
  change('unknownArgs',`const q=db('warehouse_stock')
  await q.update.apply(q,ops.changes)`),
  change('unknownList',`const q=db('warehouse_stock')
  await Reflect.apply(q.del,q,ops.args)`,null,'DELETE'),
  idle('runtimeRead',`await db('warehouse_stock')[ops.reader]('quantity')`,'review'),
  idle('runtimeOther',`await db('warehouse_stock_old')[ops.reader]('quantity')`)
]

export const probes=cases.map(({id,body})=>`
export async function ${id}(db:any,ops:any,group:string,log:any,sqlText:string){
  ${body}
}
`).join('')
