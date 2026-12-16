// The HTML uses only these pure helpers. Neither URLs nor connection grants,
// passwords, defaults, sample values, or application records enter the schema.
const wbKeys=['invaria_engine','table_name','column_name','column_type','is_nullable',
  'max_length','is_primary','is_unique','referenced_table','referenced_column'];
const wbEngines=['sqlite','postgres','mysql'];
function wbName(value){
  if(typeof value!=='string'||!/^[\p{L}_][\p{L}\p{N}_$]{0,127}$/u.test(value)||
    /^(?:__proto__|constructor|prototype)$/i.test(value))
    throw new Error('只支持普通的单段表名与列名。');
  return value;
}
// No identifiers are interpolated into FROM. A validated table name is
// compared to a catalog value. All statements run in the current schema.
export function workbenchSQL(provider,table){
  wbName(table);
  if(provider==='sqlite')return `SELECT 'sqlite' AS invaria_engine, t.name AS table_name, c.name AS column_name,
  COALESCE(NULLIF(c.type, ''), 'untyped') AS column_type,
  CASE WHEN c."notnull" = 1 OR (c.pk > 0 AND
    (t.wr = 1 OR t.strict = 1 OR (upper(c.type) = 'INTEGER' AND
      NOT EXISTS (SELECT 1 FROM pragma_index_list('${table}', 'main') WHERE origin = 'pk'))))
    THEN 0 ELSE 1 END AS is_nullable,
  NULL AS max_length,
  c.pk > 0 AS is_primary,
  ((c.pk > 0 AND (SELECT count(*) FROM pragma_table_xinfo('${table}', 'main') WHERE pk > 0) = 1)
    OR EXISTS (
      SELECT 1 FROM pragma_index_list('${table}', 'main') ix
      WHERE ix."unique" = 1 AND ix.partial = 0
        AND (SELECT count(*) FROM pragma_index_info(ix.name, 'main')) = 1
        AND EXISTS (SELECT 1 FROM pragma_index_info(ix.name, 'main') f WHERE f.cid = c.cid)
    )) AS is_unique,
  fk.parent AS referenced_table, fk.field AS referenced_column
FROM pragma_table_list t
JOIN pragma_table_xinfo('${table}', 'main') c
LEFT JOIN (
  SELECT k."from" AS child, min(k."table") AS parent,
    min(COALESCE(k."to", (SELECT name FROM pragma_table_xinfo(k."table", 'main')
      WHERE pk = k.seq + 1))) AS field
  FROM pragma_foreign_key_list('${table}', 'main') k
  GROUP BY k."from" HAVING count(*) = 1
) fk ON fk.child = c.name
WHERE t.schema = 'main' AND t.type = 'table' AND t.name = '${table}'
  AND t.name NOT GLOB 'sqlite_*' AND c.hidden <> 1
ORDER BY c.cid`;
  if(provider==='postgres')return `SELECT 'postgres' AS invaria_engine, t.relname AS table_name, c.attname AS column_name,
  pg_catalog.format_type(c.atttypid, c.atttypmod) AS column_type,
  NOT (c.attnotnull OR ty.typnotnull) AS is_nullable,
  CASE WHEN ty.typname IN ('varchar','bpchar') AND c.atttypmod >= 4
    THEN c.atttypmod - 4 END AS max_length,
  EXISTS (SELECT 1 FROM pg_catalog.pg_constraint p
    WHERE p.conrelid = t.oid AND p.contype = 'p' AND c.attnum = ANY(p.conkey)) AS is_primary,
  EXISTS (SELECT 1 FROM pg_catalog.pg_index i
    WHERE i.indrelid = t.oid AND i.indisvalid AND i.indisunique AND i.indpred IS NULL
      AND i.indnkeyatts = 1 AND i.indkey[0] = c.attnum) AS is_unique,
  fk.parent AS referenced_table, fk.field AS referenced_column
FROM pg_catalog.pg_class t
JOIN pg_catalog.pg_namespace s ON s.oid = t.relnamespace
JOIN pg_catalog.pg_attribute c ON c.attrelid = t.oid
JOIN pg_catalog.pg_type ty ON ty.oid = c.atttypid
LEFT JOIN LATERAL (
  SELECT min(p.relname::text) AS parent, min(a.attname::text) AS field
  FROM pg_catalog.pg_constraint k
  JOIN pg_catalog.pg_class p ON p.oid = k.confrelid AND p.relnamespace = t.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid = p.oid
    AND a.attnum = k.confkey[array_position(k.conkey,c.attnum)]
  WHERE k.conrelid = t.oid AND k.contype = 'f' AND c.attnum = ANY(k.conkey)
  HAVING count(*) = 1
) fk ON TRUE
WHERE s.nspname = current_schema() AND t.relname = '${table}'
  AND t.relkind IN ('r','p') AND c.attnum > 0 AND NOT c.attisdropped
ORDER BY c.attnum`;
  if(provider==='mysql')return `SELECT 'mysql' AS invaria_engine, c.TABLE_NAME AS table_name, c.COLUMN_NAME AS column_name,
  c.DATA_TYPE AS column_type, (c.IS_NULLABLE = 'YES') AS is_nullable,
  CASE WHEN c.DATA_TYPE IN ('char','varchar') THEN c.CHARACTER_MAXIMUM_LENGTH END AS max_length,
  EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE p
    WHERE p.TABLE_SCHEMA = c.TABLE_SCHEMA AND p.TABLE_NAME = c.TABLE_NAME
      AND p.CONSTRAINT_NAME = 'PRIMARY' AND p.COLUMN_NAME = c.COLUMN_NAME) AS is_primary,
  EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS i
    WHERE i.TABLE_SCHEMA = c.TABLE_SCHEMA AND i.TABLE_NAME = c.TABLE_NAME
      AND i.NON_UNIQUE = 0 AND i.COLUMN_NAME = c.COLUMN_NAME AND i.SEQ_IN_INDEX = 1
      AND i.SUB_PART IS NULL AND NOT EXISTS (
        SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS j
        WHERE j.TABLE_SCHEMA = i.TABLE_SCHEMA AND j.TABLE_NAME = i.TABLE_NAME
          AND j.INDEX_NAME = i.INDEX_NAME AND j.SEQ_IN_INDEX > 1
      )) AS is_unique,
  fk.parent AS referenced_table, fk.field AS referenced_column
FROM INFORMATION_SCHEMA.COLUMNS c
JOIN INFORMATION_SCHEMA.TABLES t
  ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME AND t.TABLE_TYPE = 'BASE TABLE'
LEFT JOIN (
  SELECT COLUMN_NAME AS child, min(REFERENCED_TABLE_NAME) AS parent, min(REFERENCED_COLUMN_NAME) AS field
  FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${table}' AND REFERENCED_TABLE_SCHEMA = DATABASE()
  GROUP BY COLUMN_NAME HAVING count(*) = 1
) fk ON fk.child = c.COLUMN_NAME
WHERE c.TABLE_SCHEMA = DATABASE() AND c.TABLE_NAME = '${table}'
ORDER BY c.ORDINAL_POSITION`;
  throw new Error('请选择 SQLite、PostgreSQL 或 MySQL。');
}

function wbFlag(value){
  if(value===null)return null;
  if([true,1,'1'].includes(value))return true;
  if([false,0,'0'].includes(value))return false;
  throw new Error('元数据中的布尔标记无效。');
}
function wbLength(value){
  if(value==null)return null;
  if(typeof value==='string'&&/^\d{1,10}$/.test(value))value=Number(value);
  if(!Number.isSafeInteger(value)||value<0)throw new Error('字段长度无效。');
  return value;
}
function wbType(value){
  if(typeof value!=='string'||value.length>256||!value.trim()||/[\x00-\x1f]/.test(value))
    throw new Error('字段类型无效。');
  return value.trim();
}
function wbMatchKeys(keys){
  return Array.isArray(keys)&&keys.length===wbKeys.length&&wbKeys.every(k=>keys.includes(k));
}
// Accept only the dedicated, named metadata projections above. Ordinary query
// results, project backups and Workbench connection configurations are invalid.
export function readWorkbenchSchema(value,table){
  wbName(table);
  if(typeof value==='string'){
    if(value.length>2*1024*1024||new TextEncoder().encode(value).length>2*1024*1024)
      throw new Error('元数据超过 2 MiB，请只复制单表查询结果。');
    try{value=JSON.parse(value);}catch{throw new Error('请粘贴数据库工作台返回的完整 JSON。');}
  }
  if(value?.truncated===true)throw new Error('工作台结果被截断，不能用于结构核对。');
  if(!wbMatchKeys(value?.columns)||!Array.isArray(value?.rows)||value.truncated!==false||value.rows.length>1000)
    throw new Error('需要专用的单表元数据查询结果，请勿粘贴连接配置或业务数据。');
  if(!value.rows.length)throw new Error('未找到这张表的可见字段，请核对表名、当前模式与读取权限。');
  const engine=value.rows[0]?.invaria_engine;
  if(!wbEngines.includes(engine))throw new Error('元数据来源无效。');
  const names=new Set();
  const columns=value.rows.map(row=>{
    if(!row||!wbMatchKeys(Object.keys(row))||row.invaria_engine!==engine||row.table_name!==table)
      throw new Error('字段来源或表名不一致，未载入。');
    const name=wbName(row.column_name),type=wbType(row.column_type);
    if(names.has(name))throw new Error('存在重复列名，不能核对。');
    names.add(name);
    const nullable=wbFlag(row.is_nullable),primaryKey=wbFlag(row.is_primary),unique=wbFlag(row.is_unique);
    const length=wbLength(row.max_length);
    const declaredLength=engine==='sqlite'?
      wbLength(/^(?:var)?char(?:acter)?(?:\s+varying)?\s*\(\s*(\d+)\s*\)$/i.exec(type)?.[1]):length;
    const references=row.referenced_table===null&&row.referenced_column===null?null:
      {table:wbName(row.referenced_table),column:wbName(row.referenced_column)};
    return {name,type,nullable,primaryKey,unique,references,declaredLength,maxLength:engine==='sqlite'?null:length};
  });
  return {table,engine,columns,source:'Local API Workbench · 导入的结构元数据'};
}

function wbDictionaryType(sqlType){
  const type=wbType(sqlType).toLowerCase();
  if(type.endsWith('[]')||type==='array')return 'array';
  if(/^(bool|boolean|tinyint\(1\))(?=\s|$)/.test(type))return 'boolean';
  if(/^(smallint|bigint|integer|int\d*|tinyint|mediumint|bigserial|smallserial|serial|unsigned big int|smallautofield|bigautofield|autofield|(?:positive)?(?:small|big)?integerfield)\b/.test(type))return 'integer';
  if(/^(real|double|numeric|number|float\d*|decimal|decimalfield|floatfield)\b/.test(type))return 'number';
  if(/^(json|jsonb|jsonfield|object)\b/.test(type))return 'object';
  if(/^(booleanfield|nullbooleanfield)$/.test(type))return 'boolean';
  return 'string';
}
// Workbench's Raw-Json parameter dictionary import accepts an array of these
// entries. Database NOT NULL alone cannot determine required API arguments.
export function workbenchDictionary(table,columns){
  wbName(table);
  if(!Array.isArray(columns)||columns.length===0||columns.length>1000)throw new Error('需要单表字段列表。');
  const seen=new Set();
  return columns.map(c=>{
    const name=wbName(c?.name),type=wbDictionaryType(c.type);
    if(seen.has(name))throw new Error('字段名不能重复。');
    seen.add(name);
    const hints={};
    if(c.nullable===true)hints.nullable=true;
    if(type==='string'&&c.maxLength!=null)hints.maxLength=wbLength(c.maxLength);
    const note=[c.primaryKey?'主键成员':'',c.unique?'单列唯一':'',c.nullable===false?'列非空':'',
      c.references?'关联 '+wbName(c.references.table)+'.'+wbName(c.references.column):''].filter(Boolean).join('，');
    return {key:name,type,description:table+'.'+name+(note?' · '+note:''),...(Object.keys(hints).length?{hints}:{})};
  });
}

// Node-only bridge. These paths come from the local process configuration,
// never a browser request. The fallback also opens SQLite strictly read-only.
async function wbSQLiteQuery(filename,sql,workbenchRoot){
  const {resolve}=await import('node:path');
  const {lstatSync}=await import('node:fs');
  if(typeof filename!=='string'||!filename.trim()||!filename.isWellFormed()||filename.includes('\0')||
    /^file:|^:memory:$|^[\\/]{2}/i.test(filename))
    throw new Error('只支持配置好的本地 SQLite 文件。');
  const path=resolve(filename);
  if(!lstatSync(path,{throwIfNoEntry:false})?.isFile())throw new Error('未找到本地 SQLite 文件。');
  if(workbenchRoot){
    const {pathToFileURL}=await import('node:url');
    if(typeof workbenchRoot!=='string'||!workbenchRoot.trim())throw new Error('Workbench 项目目录无效。');
    const entry=pathToFileURL(resolve(workbenchRoot,'src','database.mjs')).href;
    let wb;
    try{wb=await import(entry);}
    catch{throw new Error('无法加载本地 Workbench 的 src/database.mjs，请核对项目目录。');}
    if(typeof wb.querySQLiteBounded!=='function')throw new Error('当前 Workbench 没有提供受限的 SQLite 只读查询。');
    return await wb.querySQLiteBounded(path,sql,[]);
  }
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(path,{readOnly:true,allowExtension:false});
  try{
    db.exec('PRAGMA trusted_schema = OFF');
    const stmt=db.prepare(sql);
    const columns=stmt.columns().map(c=>c.name),rows=[];
    for(const row of stmt.iterate()){
      if(rows.length>=1000)return {columns,rows,truncated:true};
      rows.push(row);
    }
    return {columns,rows,truncated:false};
  }finally{db.close();}
}

export async function listSQLiteTables(filename,workbenchRoot){
  const sql="SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name";
  const result=await wbSQLiteQuery(filename,sql,workbenchRoot);
  if(result.truncated)throw new Error('表数量超过工作台预览上限。');
  return result.rows.map(r=>r.name);
}

export async function readSQLiteSchema(filename,table,workbenchRoot){
  const sql=workbenchSQL('sqlite',table);
  const result=readWorkbenchSchema(await wbSQLiteQuery(filename,sql,workbenchRoot),table);
  return {...result,source:workbenchRoot?'Local API Workbench · 只读 SQLite':'本地 SQLite · 只读结构'};
}
