// C17 and C++17 use the same SQLite ABI. Their Clang ASTs differ for
// NULL/nullptr, decays, macro arguments and implicit conversions.
const reset=`"UPDATE warehouse_stock SET quantity=0 WHERE sku='tea'"`
const select=`"SELECT quantity FROM warehouse_stock WHERE sku='tea'"`
const query='"UPDATE warehouse_stock SET quantity=? WHERE sku=?"'
const exec=(sql,db='db')=>`sqlite3_exec(${db},${sql},0,0,0);`
const prep=(sql,version=2,length='-1')=>`sqlite3_prepare_v${version}(db,${sql},${length},${version===3?'0,':''}&stmt,0);`
const run='sqlite3_step(stmt);'
const done='sqlite3_finalize(stmt);'
const write=(id,body,qty=0,operation='UPDATE')=>({id,body,qty,operation,expect:'write'})
const read=(id,body,expect='read')=>({id,body,qty:12,operation:'',expect})
const review=(...args)=>({...write(...args),expect:'review'})
const operations=[
  read('select',exec(select)),
  read('readColumn',prep(select)+run+'sqlite3_column_int(stmt,0);'+done),
  read('build',prep(query)+'sqlite3_bind_int(stmt,1,3);'+done,'none'),
  read('openOnly','sqlite3_changes(db);','none'),
  write('reset',exec(reset)),
  write('replace',exec(`"INSERT OR REPLACE INTO warehouse_stock VALUES ('tea',3)"`),3,'INSERT'),
  write('remove',exec(`"DELETE FROM warehouse_stock WHERE sku='tea'"`),null,'DELETE'),
  write('concatenated',exec(`"UPDATE " "warehouse_stock SET quantity=5"`),5),
  write('macro','WRITE_STOCK(db);'),
  write('miss',exec(`"UPDATE warehouse_stock SET quantity=0 WHERE sku='absent'"`),12),
  write('returning',prep(reset+' " RETURNING quantity"')+run+'sqlite3_column_int(stmt,0);'+done),
  write('bound',prep(query)+'sqlite3_bind_int(stmt,1,3);\n    sqlite3_bind_text(stmt,2,"tea",-1,SQLITE_STATIC);\n    '+run+done,3),
  write('preparedV3',prep(reset,3)+run+done),
  write('multiple',exec('"SELECT 1;" '+reset)),
  write('flags',exec(reset)),
  review('dynamic',exec('command')),
  review('database',exec(reset)),
  review('preparedInput',prep('command')+run+done),
  write('explicitSpan',prep(reset,2,'sizeof('+reset+')')+run+done),
  write('alias','sqlite3 *copy=db;'+exec(reset,'copy')),
  write('statementAlias',prep(reset)+'sqlite3_stmt *s=stmt;sqlite3_step(s);'+done),
  write('rollback',exec('"BEGIN IMMEDIATE;" '+reset+' ";ROLLBACK"'),12),
  review('reassigned','sqlite3 *copy=0; copy=db; '+exec(reset,'copy')),
  review('escaped',prep(reset)+'sqlite3_stmt *s=stmt; s=stmt; sqlite3_step(s);'+done)
]
export const nativeSQL=['c','cpp'].map(ext=>{
  const file='src/catalog/native/probes.'+ext
  const cases=operations.map(c=>({...c,id:ext+'_'+c.id,base:c.id}))
  const nil=ext==='c'?'NULL':'nullptr'
  const probes=`#include <stddef.h>
#include <sqlite3.h>
#define WRITE_STOCK(d) sqlite3_exec((d), ${reset}, ${nil}, ${nil}, ${nil})
${cases.map(c=>`void ${c.id}(const char *command,const char *filename) {
    sqlite3 *db=${nil};
    ${c.base==='flags'?'sqlite3_open_v2("warehouse.db",&db,SQLITE_OPEN_READWRITE|SQLITE_OPEN_CREATE,0);':
    'sqlite3_open('+(c.base==='database'?'filename':'"warehouse.db"')+',&db);'}
    ${c.body.includes('stmt')?'sqlite3_stmt *stmt='+nil+';\n    ':''}${c.body}
    sqlite3_close(db);
}`).join('\n')}
`
  return {file,ext,cases,probes}
})
export const nativeSources=Object.fromEntries(nativeSQL.map(({file,probes})=>[file,probes]))
