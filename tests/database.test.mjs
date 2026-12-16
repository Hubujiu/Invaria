import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createDemoDatabase } from '../scripts/demo-database.mjs';
import { readSQLiteSchema,readWorkbenchSchema,listSQLiteTables } from '../lib/workbench.mjs';
import { schemaDiff } from '../lib/schema-compare.mjs';

const vendor=name=>fileURLToPath(new URL('../vendor/'+name,import.meta.url));
const snapshot=name=>JSON.parse(gunzipSync(readFileSync(vendor(name+'.json.gz'))));
const {entities,pin}=snapshot('saleor-entities'),pg=snapshot('saleor-postgres');
const demo=vendor('saleor-demo.sqlite');
const temporary=t=>{
  const folder=mkdtempSync(join(tmpdir(),'invaria-tables-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true,maxRetries:3}));
  return join(folder,'demo.sqlite');
};
function definitions(path){
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    const tables=db.prepare("SELECT name, sql FROM sqlite_schema WHERE type='table' ORDER BY name").all();
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    for(const t of tables){
      assert.match(t.name,/^[A-Za-z_][A-Za-z0-9_]*$/);
      assert.equal(db.prepare('SELECT 1 FROM "'+t.name+'" LIMIT 1').get(),undefined);
    }
    return tables;
  }finally{db.close();}
}
test('the bundled demo can be regenerated with only the mapped empty tables and supported constraints',t=>{
  const path=temporary(t);
  const report=createDemoDatabase(path);
  assert.equal(report.pin,pin);
  assert.equal(report.tables,137);
  assert.equal(report.columns,1270);
  assert.equal(report.foreignKeys,258);
  assert.equal(report.uniqueGroups,77);
  assert.equal(report.externalKeys.length,3);
  assert.equal(report.omittedConstraints.length,6);
  assert.ok(report.omittedConstraints.some(c=>c.endsWith('.unique_for_checkout')));
  const regenerated=definitions(path);
  assert.deepEqual(regenerated,definitions(demo));
  assert.equal(regenerated.length,Object.keys(entities).length);
  assert.doesNotMatch(regenerated.find(t=>t.name===entities.CheckoutDelivery.table).sql,/unique_for_checkout/);
  assert.doesNotMatch(regenerated.find(t=>t.name===entities.CustomerType.table).sql,/unique_default_customer_type/);
  assert.deepEqual(createDemoDatabase(path),report);
  const db=new DatabaseSync(path);
  try{
    db.exec('PRAGMA foreign_keys = ON');
    assert.throws(()=>db.exec('INSERT INTO app_app_permissions (app_id,permission_id) VALUES (1,2)'),/FOREIGN KEY/);
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('INSERT INTO app_app_permissions (app_id,permission_id) VALUES (1,2)');
    assert.throws(()=>db.exec('INSERT INTO app_app_permissions (app_id,permission_id) VALUES (1,2)'),/UNIQUE/);
  }finally{db.close();}
  const modified=readFileSync(path);
  assert.throws(()=>createDemoDatabase(path),/未覆盖/);
  assert.deepEqual(readFileSync(path),modified);
});
test('an existing unrelated database is preserved',t=>{
  const path=temporary(t);
  const db=new DatabaseSync(path);
  try{db.exec('CREATE TABLE other(id INTEGER PRIMARY KEY)');}finally{db.close();}
  const bytes=readFileSync(path);
  assert.throws(()=>createDemoDatabase(path),/未覆盖/);
  assert.deepEqual(readFileSync(path),bytes);
});
test('every SQLite column maps to an actual model field, through tables do not become phantom columns',async()=>{
  const tables=await listSQLiteTables(demo);
  assert.deepEqual(tables,Object.values(entities).map(e=>e.table).sort());
  let refs=0,columns=0;
  for(const entity of Object.values(entities)){
    const schema=await readSQLiteSchema(demo,entity.table);
    const compared=schemaDiff(entity,schema);
    assert.equal(compared.different,0,entity.table);
    assert.ok(compared.rows.every(r=>r.field.relation!=='many'));
    assert.equal(compared.total,entity.fields.filter(f=>f.column).length);
    columns+=compared.total;
    refs+=schema.columns.filter(f=>f.references).length;
    if(entity.table==='product_product'){
      const name=compared.rows.find(r=>r.column==='name');
      assert.equal(name.actual.declaredLength,250);
      assert.equal(name.actual.maxLength,null);
      assert.equal(name.status,'unknown');
      assert.match(name.unknowns.join(' '),/声明长度/);
      const category=compared.rows.find(r=>r.column==='category_id');
      assert.equal(category.field.name,'category');
      assert.deepEqual(category.actual.references,{table:'product_category',column:'id'});
    }
  }
  assert.equal(columns,1270);
  assert.equal(refs,258);
});
test('migrated PostgreSQL vs Django identifies existing legacy columns and nullable drift without alias noise',()=>{
  assert.equal(pg.pin,pin);
  const all=Object.values(entities).flatMap(e=>{
    const schema=readWorkbenchSchema(pg.tables[e.table],e.table);
    const report=schemaDiff(e,schema);
    return report.rows.map(r=>({...r,table:e.table}));
  });
  assert.equal(all.length,1285);
  assert.equal(all.filter(r=>r.status==='missing').length,0);
  assert.equal(all.filter(r=>r.status==='extra').length,15);
  assert.equal(all.filter(r=>r.actual.references).length,261);
  assert.equal(all.find(r=>r.table==='checkout_checkout'&&r.column==='metadata').status,'extra');
  assert.equal(all.find(r=>r.table==='product_product'&&r.column==='name').status,'same');
  assert.deepEqual(all.filter(r=>r.status==='changed').map(r=>[r.table,r.column,r.field.null,r.actual.nullable]),
    [['discount_promotionrule','variants_dirty',false,true]]);
  assert.equal(all.find(r=>r.column==='filterable_channel_slugs').status,'unknown');
});
test('changes, missing data and unknowns remain distinct across adapters',()=>{
  const entity=entities.Product,schema=readWorkbenchSchema(pg.tables[entity.table],entity.table);
  const find=key=>schema.columns.find(c=>c.name===key);
  find('name').maxLength=30;
  find('category_id').references={table:'other',column:'id'};
  find('default_variant_id').unique=false;
  find('tax_class_id').references=null;
  find('product_type_id').type='int4';
  find('id').primaryKey=false;
  find('rating').type='varchar(9)';
  schema.columns=schema.columns.filter(c=>c.name!=='description');
  schema.columns.push({name:'legacy'});
  const report=schemaDiff(entity,schema);
  const byName=Object.fromEntries(report.rows.map(r=>[r.column,r]));
  assert.equal(byName.product_type_id.status,'same');
  assert.equal(byName.legacy.status,'extra');
  assert.equal(byName.description.status,'missing');
  assert.equal(byName.tax_class_id.status,'unknown');
  assert.match(byName.name.differences.join(' '),/长度/);
  assert.match(byName.default_variant_id.differences.join(' '),/唯一/);
  assert.match(byName.category_id.differences.join(' '),/外键/);
  assert.match(byName.id.differences.join(' '),/主键/);
  assert.match(byName.rating.differences.join(' '),/列类型/);
  assert.equal(report.counts.changed,5);
  assert.equal(report.different,7);
  assert.equal(report.uncertain,1);
  assert.throws(()=>schemaDiff(entity,{...schema,table:'other'}));
  assert.throws(()=>schemaDiff(entity,{...schema,truncated:true}));
  assert.throws(()=>schemaDiff(entity,{...schema,columns:[find('id'),find('id')]}));
});
if(process.env.INVARIA_TEST_WORKBENCH_ROOT)test('real local Workbench reads the linked product entity from the shipped demo without writes',async()=>{
  const root=process.env.INVARIA_TEST_WORKBENCH_ROOT;
  const before=readFileSync(demo);
  const tables=await listSQLiteTables(demo,root);
  assert.equal(tables.length,137);
  const schema=await readSQLiteSchema(demo,entities.Product.table,root);
  assert.equal(schemaDiff(entities.Product,schema).different,0);
  assert.match(schema.source,/Workbench/);
  assert.deepEqual(schema.columns.find(c=>c.name==='category_id').references,{table:'product_category',column:'id'});
  assert.deepEqual(readFileSync(demo),before);
});
