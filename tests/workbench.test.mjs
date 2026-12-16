import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,readFileSync,rmSync,existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { workbenchSQL,workbenchDictionary,readWorkbenchSchema,readSQLiteSchema,listSQLiteTables } from '../lib/workbench.mjs';

// An explicit integration root only provides source modules. All database
// connections in this test target a fresh, disposable fixture.
const root=process.env.INVARIA_TEST_WORKBENCH_ROOT;
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'invaria-structure-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const file=join(dir,'sample.sqlite3'),db=new DatabaseSync(file);
  try{
    db.exec(`CREATE TABLE category (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE item (
      id INTEGER PRIMARY KEY,
      sku VARCHAR(16) NOT NULL UNIQUE,
      category_id INTEGER REFERENCES category,
      alternate_id INTEGER REFERENCES category(id),
      amount NUMERIC(12,2) DEFAULT 7,
      secret TEXT NOT NULL DEFAULT 'default-text-never-imported',
      version INTEGER,
      short AS (substr(sku,1,4)),
      UNIQUE(category_id,version)
    );
    CREATE UNIQUE INDEX limited ON item(amount) WHERE amount > 100;
    CREATE VIEW hidden AS SELECT id,secret FROM item;
    INSERT INTO item(sku,secret) VALUES ('0123456789orlongerthan16','row-text-never-imported');
    CREATE TABLE joint (i INT, k INT, PRIMARY KEY (i,k)) WITHOUT ROWID;
    CREATE TABLE natural (sku TEXT PRIMARY KEY);
    CREATE TABLE ordered (k INTEGER PRIMARY KEY DESC);`);
  }finally{db.close();}
  return file;
}
function plainResult(file,table){
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const query=db.prepare(workbenchSQL('sqlite',table));
    return JSON.parse(JSON.stringify({columns:query.columns().map(c=>c.name),rows:query.all(),truncated:false,limit:1000}));
  }finally{db.close();}
}
test('SQLite metadata covers real constraints without reading data or interpreting declarations as validation',async t=>{
  const file=fixture(t),before=readFileSync(file);
  assert.deepEqual(await listSQLiteTables(file),['category','item','joint','natural','ordered']);
  const actual=await readSQLiteSchema(file,'item');
  const fields=Object.fromEntries(actual.columns.map(c=>[c.name,c]));
  assert.equal(actual.engine,'sqlite');
  assert.equal(fields.id.nullable,false);
  assert.equal(fields.id.primaryKey,true);
  assert.equal(fields.id.unique,true);
  assert.equal(fields.sku.declaredLength,16);
  assert.equal(fields.sku.maxLength,null);
  assert.equal(fields.sku.nullable,false);
  assert.equal(fields.sku.unique,true);
  assert.equal(fields.category_id.unique,false);
  assert.deepEqual(fields.category_id.references,{table:'category',column:'id'});
  assert.deepEqual(fields.alternate_id.references,{table:'category',column:'id'});
  assert.equal(fields.amount.unique,false);
  assert.ok(fields.short);
  assert.ok(!JSON.stringify(actual).includes('never-imported'));
  assert.ok((await readSQLiteSchema(file,'joint')).columns.every(f=>f.primaryKey&&!f.nullable&&!f.unique));
  assert.equal((await readSQLiteSchema(file,'natural')).columns[0].nullable,true);
  assert.equal((await readSQLiteSchema(file,'ordered')).columns[0].nullable,true);
  await assert.rejects(()=>readSQLiteSchema(file,'hidden'));
  await assert.rejects(()=>readSQLiteSchema(file,'sqlite_sequence'));
  await assert.rejects(()=>readSQLiteSchema(file,'missing'));
  await assert.rejects(()=>readSQLiteSchema(file,'item',file+'.invalid-workbench'),/Workbench/);
  await assert.rejects(()=>readSQLiteSchema(file+'.absent','item'));
  assert.equal(existsSync(file+'.absent'),false);
  assert.deepEqual(readFileSync(file),before);
});
test('generated SELECTs target one named table and imported rows must be complete, dedicated and unambiguous',t=>{
  const file=fixture(t);
  for(const provider of ['sqlite','mysql','postgres']){
    const sql=workbenchSQL(provider,'item');
    assert.match(sql,/^SELECT /);
    assert.ok(!sql.includes(';'));
    assert.doesNotMatch(sql,/FROM\s+item\b/i);
    for(const wrong of ['','item; select 1',"' OR 1=1 --",'db.tbl','__proto__','../test','tables\n'])
      assert.throws(()=>workbenchSQL(provider,wrong));
  }
  assert.throws(()=>workbenchSQL('other','item'));
  const valid=plainResult(file,'item');
  const imported=readWorkbenchSchema(JSON.stringify(valid),'item');
  assert.equal(imported.columns.length,8);
  for(const bad of ['{}','{',null,{...valid,truncated:true},{...valid,truncated:undefined},
    {...valid,rows:[]},{...valid,rows:[valid.rows[0],valid.rows[0]]},
    {...valid,rows:[{...valid.rows[0],privateData:'ignore me'}]},
    {...valid,rows:[{...valid.rows[0],is_nullable:'unknown'}]},
    {...valid,rows:[{...valid.rows[0],invaria_engine:'other'}]},
    {...valid,rows:[{...valid.rows[0],column_name:'constructor'}]},
    {...valid,rows:[{...valid.rows[0],max_length:-1}]},
    {...valid,columns:['name','value']}]){
    assert.throws(()=>readWorkbenchSchema(bad,'item'));
  }
  assert.throws(()=>readWorkbenchSchema(valid,'other'));
  for(const provider of ['mysql','postgres']){
    const rows=[{...valid.rows[1],invaria_engine:provider,max_length:'16',is_nullable:0}];
    const schema=readWorkbenchSchema({...valid,rows},'item');
    assert.equal(schema.columns[0].maxLength,16);
    assert.equal(schema.columns[0].nullable,false);
  }
});
test('Workbench parameter dictionaries separate column nullability from request requiredness',()=>{
  const dictionary=workbenchDictionary('product_product',[
    {name:'name',type:'character varying(250)',maxLength:250,nullable:false,default:'redacted'},
    {name:'weight',type:'NUMERIC(12, 3)',nullable:true},
    {name:'meta',type:'JSONB'},{name:'category_id',type:'INTEGER',references:{table:'categories',column:'id'}},
    {name:'active',type:'boolean'},{name:'labels',type:'text[]'}
  ]);
  assert.deepEqual(dictionary.map(f=>f.type),['string','number','object','integer','boolean','array']);
  assert.equal(dictionary[0].hints.maxLength,250);
  assert.equal(dictionary[1].hints.nullable,true);
  assert.ok(dictionary[3].description.includes('categories.id'));
  assert.ok(dictionary.every(f=>!('default' in f)&&!('required' in f)));
  assert.throws(()=>workbenchDictionary('bad',[{name:'name',type:'text'},{name:'name',type:'text'}]));
});
if(root)test('real Workbench bounded read and dictionary import round trip on temporary SQLite',async t=>{
  const file=fixture(t),before=readFileSync(file);
  const ref=await readSQLiteSchema(file,'item');
  const viaWorkbench=await readSQLiteSchema(file,'item',root);
  assert.match(viaWorkbench.source,/Workbench/);
  assert.deepEqual(viaWorkbench.columns,ref.columns);
  assert.deepEqual(await listSQLiteTables(file,root),await listSQLiteTables(file));
  const source=name=>import(pathToFileURL(resolve(root,'src',name+'.mjs')).href);
  const {querySQLiteBounded}=await source('database');
  const response=await querySQLiteBounded(file,workbenchSQL('sqlite','item'));
  const parsed=readWorkbenchSchema(JSON.stringify(response,null,2),'item');
  assert.deepEqual(parsed.columns,ref.columns);
  const {parseParameterImport}=await source('parameter-dictionary');
  const exported=workbenchDictionary('item',ref.columns);
  const entries=parseParameterImport(JSON.stringify(exported),'json');
  assert.deepEqual(entries.map(e=>e.key),exported.map(e=>e.key));
  assert.deepEqual(entries.map(e=>e.type),exported.map(e=>e.type));
  assert.deepEqual(entries.map(e=>e.hints),exported.map(e=>e.hints));
  assert.ok(!JSON.stringify(entries).includes('never-imported'));
  assert.deepEqual(readFileSync(file),before);
});
const pgModule=process.env.INVARIA_TEST_PGLITE_PATH;
if(pgModule)test('PostgreSQL catalog projection via an in-memory PGlite instance',async()=>{
  const {PGlite}=await import(pathToFileURL(resolve(pgModule)).href);
  const db=new PGlite('memory://');
  try{
    await db.exec('CREATE TABLE category (id bigint PRIMARY KEY);'+
      'CREATE TABLE item (id serial PRIMARY KEY, sku varchar(20) UNIQUE NOT NULL, title text,'+
      'category_id bigint REFERENCES category, parent_id int REFERENCES item(id), UNIQUE (title,category_id));'+
      'CREATE UNIQUE INDEX partial_title ON item (title) WHERE title IS NOT NULL');
    const sql='SELECT * FROM ('+workbenchSQL('postgres','item')+') AS localapi_result LIMIT 1001';
    const {rows,fields}=await db.query(sql);
    const schema=readWorkbenchSchema({columns:fields.map(c=>c.name),rows,truncated:false,limit:1000},'item');
    const f=Object.fromEntries(schema.columns.map(c=>[c.name,c]));
    assert.equal(f.id.primaryKey,true);
    assert.equal(f.id.nullable,false);
    assert.equal(f.sku.maxLength,20);
    assert.equal(f.sku.unique,true);
    assert.equal(f.title.unique,false);
    assert.equal(f.category_id.unique,false);
    assert.equal(f.category_id.references.table,'category');
    assert.equal(f.parent_id.references.table,'item');
  }finally{await db.close();}
});
