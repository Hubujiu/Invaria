import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync,readFileSync,lstatSync,renameSync,unlinkSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolve,dirname,join } from 'node:path';
import { fileURLToPath } from 'node:url';

const metadata=new URL('../vendor/saleor-entities.json.gz',import.meta.url);
const defaultPath=fileURLToPath(new URL('../vendor/saleor-demo.sqlite',import.meta.url));
const demoId=0x49564152;

function sqlName(value){
  if(typeof value!=='string'||!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value))throw new Error('表名或列名无效。');
  return '"'+value+'"';
}
// Only explicit translations are allowed. In particular, PostgreSQL arrays,
// full-text vectors, jsonb and network addresses have no native SQLite peer.
// Store their declaration as TEXT without adding invented CHECK expressions.
function sqlType(db){
  const type=db.trim().toLowerCase().replace(/\s+/g,' ');
  if(/^varchar(?:\(\d+\))?$|^numeric\(\d+, ?\d+\)$/.test(type))return type.toUpperCase();
  if(/^varchar\(\d+\)\[\d*\]$/.test(type)||['uuid','inet','tsvector','jsonb','text'].includes(type))return 'TEXT';
  if(['integer','smallint','bigint','date','boolean'].includes(type))return type.toUpperCase();
  if(type==='interval')return 'BIGINT';
  if(type==='double precision')return 'REAL';
  if(type==='timestamp with time zone')return 'DATETIME';
  throw new Error('缺少 SQLite 类型映射。');
}
function tableSQL(entity,all,report){
  const physical=entity.fields.filter(f=>f.column&&f.relation!=='many');
  const specs=[];
  const keys=new Set();
  if(physical.filter(f=>f.primary).length!==1)throw new Error('需先核对主键 · '+entity.table);
  for(const f of physical){
    const parts=[sqlName(f.column),sqlType(f.db)];
    if(f.null===false)parts.push('NOT NULL');
    if(f.primary)parts.push('PRIMARY KEY');
    else if(f.unique)parts.push('UNIQUE');
    if(f.primary||f.unique)keys.add(f.column);
    if(f.targetTable&&f.dbConstraint===true){
      const target=all.get(f.targetTable);
      if(!target)report.externalKeys.push(entity.table+'.'+f.column+' → '+f.targetTable);
      else{
        if(!target.fields.some(k=>k.column===f.targetColumn&&(k.primary||k.unique)))throw new Error('未找到被引用的唯一列。');
        // Django on_delete is applied by the ORM, so it does not become
        // a synthetic SQLite ON DELETE action here.
        parts.push('REFERENCES '+sqlName(f.targetTable)+' ('+sqlName(f.targetColumn)+')');
        report.foreignKeys++;
      }
    }
    specs.push(parts.join(' '));report.columns++;
  }
  for(const c of entity.constraints||[]){
    // SQLite always treats NULLs as distinct in an ordinary UNIQUE index.
    const incompatibleNulls=c.nullsDistinct===false||c.nulls_distinct===false;
    if(!['UniqueConstraint','unique_together'].includes(c.type)||c.condition||
      !c.fields?.length||incompatibleNulls||c.expressions?.length||c.deferrable){
      report.omittedConstraints.push(entity.table+'.'+(c.name||c.type));continue;
    }
    const fields=c.fields.map(k=>physical.find(f=>f.name===k)||physical.find(f=>f.column===k));
    if(fields.some(f=>!f))throw new Error('约束中有无法定位的列 · '+entity.table);
    const signature=fields.map(f=>f.column).join(',');
    if(keys.has(signature))continue;
    keys.add(signature);
    specs.push((c.name?'CONSTRAINT '+sqlName(c.name)+' ':'')+'UNIQUE ('+fields.map(f=>sqlName(f.column)).join(', ')+')');
    report.uniqueGroups++;
  }
  return 'CREATE TABLE '+sqlName(entity.table)+' (\n  '+specs.join(',\n  ')+'\n)';
}
// Rebuilding may replace only our own generated, still-empty artifact. An
// unexpected database, a changed copy or a symlink is never an output target.
function assertReplaceable(file){
  if(!lstatSync(file).isFile())throw new Error('目标文件无效，未覆盖。');
  const db=new DatabaseSync(file,{readOnly:true,allowExtension:false});
  try{
    db.exec('PRAGMA trusted_schema=OFF');
    if(db.prepare('PRAGMA application_id').get().application_id!==demoId)throw new Error('输出路径已有其他数据库，未覆盖。');
    for(const {name,type} of db.prepare("SELECT name,type FROM pragma_table_list WHERE schema='main' AND name NOT GLOB 'sqlite_*'").all()){
      if(type!=='table'||db.prepare('SELECT 1 AS present FROM '+sqlName(name)+' LIMIT 1').get())
        throw new Error('目标数据库已有数据或其他对象，未覆盖。');
    }
  }finally{db.close();}
}
export function createDemoDatabase(filename=defaultPath){
  const catalog=JSON.parse(gunzipSync(readFileSync(metadata)));
  const entities=Object.values(catalog.entities);
  const tables=new Map(entities.map(e=>[e.table,e]));
  if(!entities.length||tables.size!==entities.length)throw new Error('实体目录含重复的表名或为空。');
  const report={pin:catalog.pin,tables:tables.size,columns:0,foreignKeys:0,uniqueGroups:0,externalKeys:[],omittedConstraints:[]};
  const definitions=entities.map(e=>tableSQL(e,tables,report));
  const path=resolve(filename);
  const file=join(dirname(path),'.saleor-demo-'+randomUUID()+'.sqlite');
  try{
    const db=new DatabaseSync(file,{allowExtension:false});
    try{
      db.exec('PRAGMA page_size=2048; PRAGMA foreign_keys=ON; BEGIN; PRAGMA application_id='+demoId);
      for(const sql of definitions)db.exec(sql);
      db.exec('COMMIT');
      if(db.prepare('PRAGMA foreign_key_check').get()||db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok')
        throw new Error('演示数据库结构核对失败。');
    }finally{db.close();}
    if(existsSync(path))assertReplaceable(path);
    renameSync(file,path);
    return report;
  }finally{if(existsSync(file))unlinkSync(file);}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  console.log(JSON.stringify(createDemoDatabase(),null,2));
}
