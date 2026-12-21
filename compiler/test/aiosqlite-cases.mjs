// Direct use of aiosqlite. The harness, not the analyzer, injects the
// awaitable consumer, runtime query, database file and method name.
export const file='src/catalog/async_db.py'
const update="UPDATE warehouse_stock SET quantity=quantity-3 WHERE sku='tea'"
const read="SELECT quantity FROM warehouse_stock WHERE sku='tea'"
const query=JSON.stringify(update)
const select=JSON.stringify(read)
const write=(id,body,qty=9,operation='UPDATE')=>({id,body,qty,operation,expect:'write'})
const idle=(id,body,operation='')=>({id,body,qty:12,operation,expect:operation?'read':'none'})
const review=(id,body)=>({...write(id,body),expect:'review'})
export const cases=[
  idle('open_only','pass'),
  idle('closed',`db.execute(${query}).close()`),
  idle('alias_closed',`job = db.execute(${query})\njob.close()`),
  idle('read',`await db.execute_fetchall(${select})`,'SELECT'),
  idle('fetch',`async with db.execute(${select}) as c:\n    assert (await c.fetchone())[0] == 12`,'SELECT'),
  idle('scan',`c = await db.execute(${select})\nasync for row in c:\n    assert row[0] == 12\nawait c.close()`,'SELECT'),
  write('execute',`await db.execute(${query})`),
  write('delayed',`job = db.execute(${query})\nalias = job\nawait alias`),
  write('context',`async with db.execute(${query}) as cur:\n    assert cur.rowcount == 1`),
  write('open_cursor',`async with db.cursor() as c:\n    await c.execute(${query})`),
  write('await_cursor',`c = await db.cursor()\nawait c.execute(${query})\nawait c.close()`),
  write('delete',"await db.execute('DELETE FROM warehouse_stock WHERE sku=?', ('tea',))",null,'DELETE'),
  // aiosqlite also reads last_insert_rowid() on the same connection.
  write('insert',"await db.execute_insert('INSERT OR REPLACE INTO warehouse_stock VALUES(?,?)', ('tea',7))",7,'INSERT SELECT'),
  write('fetch_update',`await db.execute_fetchall("${update} RETURNING quantity")`),
  write('many',"await db.executemany('UPDATE warehouse_stock SET quantity=? WHERE sku=?',[(9,'tea')])"),
  write('script',`await db.executescript("BEGIN; ${update}; COMMIT;")`),
  write('rollback',`await db.execute(${query})\nawait db.rollback()`,12),
  write('reflected',`await getattr(db,'exe'+'cute')(${query})`),
  write('named',"s = 'UPDATE warehouse_' + 'stock SET quantity=9'\nawait db.execute(s)"),
  write('await_connect',`await db.execute(${query})`),
  review('unknown_sql','await db.execute(statement)'),
  review('unknown_method',`await getattr(db,method)(${query})`),
  review('injected',`await forward(db.execute(${query}))`),
  review('scheduled',`job = db.execute(${query})\nawait forward(job)`),
  review('dynamic_db',`await db.execute(${query})`),
  write('escaped',`other = db\nawait other.execute(${query})`),
  idle('alias_open','other = db\nsend = other.execute'),
  idle('bound_close',`send = db.execute\njob = send(${query})\njob.close()`),
  idle('bound_read',`fetch = db.execute_fetchall\nawait fetch(sql=${select})`,'SELECT'),
  idle('bound_cursor',`send = db.execute\nasync with send(${select}) as c:\n    assert (await c.fetchone())[0] == 12`,'SELECT'),
  write('local_alias',`link = db\nother = link\nawait other.execute(${query})`),
  write('bound_write',`send = db.execute\nalias = send\njob = alias(${query})\nawait job`),
  write('bound_context',`send = db.execute\nasync with send(${query}) as c:\n    assert c.rowcount == 1`),
  write('bound_cursor_write',`async with db.cursor() as c:\n    alias = c\n    send = alias.execute\n    await send(${query})`),
  write('bound_reflect',`send = getattr(db,"exe"+"cute")\nawait send(${query})`),
  write('bound_fetch',`send = db.execute_fetchall\nawait send("${update} RETURNING quantity")`),
  write('named_sql',`await db.execute(sql=${query})`),
  write('named_many',`send = db.executemany\nawait send(parameters=[(9,"tea")],sql="UPDATE warehouse_stock SET quantity=? WHERE sku=?")`),
  write('named_script',`script = db.executescript\nawait script(sql_script="${update}")`),
  review('bound_dynamic','send = db.execute\nawait send(sql=statement)'),
  review('bound_transport',`send = db.execute\nawait forward(send(${query}))`),
  review('bound_reassigned',`send = db.execute\nif method:\n    send = db.execute_fetchall\nawait send(${query})`),
  review('opaque_keywords',`await db.execute(**{"sql":${query}})`)
]
export const probes=`import aiosqlite as driver
from aiosqlite import connect as open_db
`+cases.map(c=>`
async def ${c.id}(forward,statement,method,filename):
    ${c.id==='await_connect'?"db = await open_db('warehouse.db')\n    try:":
      `async with driver.connect(${c.id==='dynamic_db'?'filename':"'warehouse.db'"}) as db:`}
        ${c.body.replaceAll('\n','\n        ')}
        await db.commit()
${c.id==='await_connect'?'    finally:\n        await db.close()\n':''}`).join('')
export const actual={update,filename:'warehouse.db',method:'execute'}
