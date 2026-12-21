// Static checks and the trusted driver execute these exact same functions.
export const file='src/orders/checkout.py'
const change='sa.update(Stock).where(Stock.sku=="tea").values(quantity=Stock.quantity-1)'
const get='row=await s.get(Stock,"tea")'
const raw=`"UPDATE warehouse_stock SET quantity=9 WHERE sku='tea'"`
const connection='async with pool.begin() as c:'
const casesList=[
  ['build',`stmt=${change}`,'',12],
  ['closed',`job=s.execute(${change})\njob.close()`,'',12],
  ['read','await s.scalar(sa.select(Stock.quantity))','SELECT',12],
  ['read_many','await s.execute(sa.select(Stock))','SELECT',12],
  ['read_driver','await c.exec_driver_sql("SELECT quantity FROM warehouse_stock")','SELECT',12,'read',connection],
  ['detached',get+'\ns.expunge(row)\nrow.quantity=0','SELECT',12],
  ['debit',`await s.execute(${change})`,'UPDATE',11],
  ['stored',`job=s.execute(${change})\nawait job`,'UPDATE',11],
  ['alias',`send=s.execute\njob=send(${change})\ncopy=job\nawait copy`,'UPDATE',11],
  ['reflected',`await getattr(s,"exe"+"cute")(${change})`,'UPDATE',11],
  ['wrapped',`await s.execute(sa.select(Stock).from_statement(${change}.returning(Stock)))`,'UPDATE',11],
  ['returned',`await s.scalar(${change}.returning(Stock.quantity))`,'UPDATE',11],
  ['many',`await s.scalars(${change}.returning(Stock))`,'UPDATE',11],
  ['unit',get+'\nrow.quantity-=2','SELECT UPDATE',10],
  ['get_one','row=await s.get_one(Stock,"tea")\nsetattr(row,"quantity",4)','SELECT UPDATE',4],
  ['add','s.add(Stock(sku="cake",quantity=2))','INSERT',12],
  ['merge','await s.merge(Stock(sku="tea",quantity=7))','SELECT UPDATE',7],
  ['delete_row',get+'\nawait s.delete(row)','SELECT DELETE',null],
  ['rollback',`await s.execute(${change})\nawait s.rollback()`,'UPDATE',12],
  ['raw',`await s.execute(sa.text(${raw}))`,'UPDATE',9],
  ['connection',`c=await s.connection()\nawait c.execute(${change})`,'UPDATE',11],
  ['driver',`await c.exec_driver_sql(${raw})`,'UPDATE',9,'write',connection],
  ['factory',`await s.execute(${change})`,'UPDATE',11,'write','async with Sessions.begin() as s:'],
  ['factory_call',`await s.execute(${change})\nawait s.commit()`,'UPDATE',11,'write','async with Sessions() as s:'],
  ['submit',`await runner(s.execute(${change}))`,'UPDATE',11,'review'],
  ['handoff',`job=s.execute(${change})\nawait runner(job)`,'UPDATE',11,'review'],
  ['runtime',`await getattr(s,operation)(${change})`,'UPDATE',11,'review'],
  ['bridge',`await s.run_sync(lambda sync:sync.execute(${change}))`,'UPDATE',11],
  ['dynamic','await c.exec_driver_sql(command)','UPDATE',9,'review',connection],
  ['late_choice',`if operation:\n    job=s.execute(${change})\n    await job`,'UPDATE',11,'review'],
  ['bridge_closed',`job=s.run_sync(lambda db: db.execute(${change}))\njob.close()`,'',12],
  ['bridge_read','await s.run_sync(lambda db: db.scalar(sa.select(Stock.quantity)))','SELECT',12],
  ['bridge_row','row=await s.run_sync(lambda sync: sync.get(Stock,"tea"))\nrow.quantity=5','SELECT UPDATE',5],
  ['bridge_query','await s.run_sync(lambda db: db.query(Stock).filter_by(sku="tea").update({"quantity":4}))','UPDATE',4],
  ['bridge_insert','await s.run_sync(lambda db: db.add(Stock(sku="cake",quantity=5)))','INSERT',12],
  ['bridge_shadow',`await s.run_sync(lambda s: s.execute(${change}))`,'UPDATE',11],
  ['bridge_later',`cmd=${change}\njob=s.run_sync(lambda db: db.execute(cmd))\ncopy=job\nawait copy`,'UPDATE',11],
  ['bridge_driver',`await c.run_sync(lambda conn: conn.exec_driver_sql(${raw}))`,'UPDATE',9,'write',connection],
  ['bridge_factory',`await s.run_sync(lambda db: db.connection().exec_driver_sql(${raw}))`,'UPDATE',9],
  ['bridge_reflected',`await getattr(s,"run"+"_sync")(lambda db: db.execute(${change}))`,'UPDATE',11],
  ['bridge_handoff',`await runner(s.run_sync(lambda db: db.execute(${change})))`,'UPDATE',11,'review'],
  ['bridge_open',`await s.run_sync(lambda db: getattr(db,operation)(${change}))`,'UPDATE',11,'review'],
  ['bridge_argument',`await s.run_sync(lambda db,stmt: db.execute(stmt), ${change})`,'UPDATE',11,'review']
]
export const asyncIntro=`import sqlalchemy as sa
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine, async_sessionmaker
from ledger.models import Stock

pool=create_async_engine("sqlite+aiosqlite:///warehouse.db")
Sessions=async_sessionmaker(bind=pool)
`
export const asyncCases=casesList.map(([key,body,operations,left,expect,manager])=>{
  const id='probe_'+key
  const context=manager??'async with AsyncSession(pool) as s:'
  const code=`async def ${id}(runner, operation="execute", command=${raw}):
    ${context}
        ${body.replaceAll('\n','\n        ')}${manager?'':'\n        await s.commit()'}
`
  return {id,operations,left,expect:expect??(!operations?'none':operations==='SELECT'?'read':'write'),code}
})
export const asyncSource=asyncIntro+'\n'+asyncCases.map(c=>c.code).join('\n')


// The same physical owner and ledger are used in each call-chain probe.
// Changing only consumption must change the reachable path, never ownership.
export const ownerFile='src/inventory/api.py'
export const ownerSource=asyncIntro+`
async def Reserve():
    return await Hold()

async def Hold():
    async with Sessions.begin() as s:
        await s.execute(${change})
`
export const callers=[
  ['direct', 'await api.Reserve()', true, 'pass'],
  ['reflection', 'await getattr(api,"Res"+"erve")()', true, 'pass'],
  ['stored', 'job=api.Reserve()\ncopy=job\nawait copy', true, 'pass'],
  ['discarded', 'api.Reserve().close()', false, 'none'],
  ['closed', 'job=api.Reserve()\njob.close()', false, 'none'],
  ['handoff', 'await runner(api.Reserve())', true, 'review'],
  ['private', 'await getattr(api,"Hold")()', true, 'private']
].map(([id,body,runs,expect])=>({id,runs,expect,code:`import inventory.api as api
async def checkout_${id}(runner):
    ${body.replaceAll('\n','\n    ')}
`}))
