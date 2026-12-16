// Compare the physical columns exposed by an entity with one metadata query.
// Unknown attributes remain visible. A partial or expression index, a model
// validator or a many-to-many relation cannot be inferred from a row of data.
function dbColumnType(source){
  if(!source||typeof source!=='string')return null;
  const raw=source.trim().toLowerCase().replace(/\s+/g,' ').replace(/\s*([(),])\s*/g,'$1')
    .replace(/^character varying\b/,'varchar').replace(/^character\b/,'char')
    .replace(/^timestamp\(\d+\)(?=with|without)/,'timestamp ');
  if(!raw)return null;
  if(/\[\d*\]$/.test(raw)){
    const item=raw.replace(/(?:\[\d*\])+$/,'');
    return {family:'array',native:'array',item:dbColumnType(item),bounded:/\[\d+\]/.test(raw)};
  }
  const parts=raw.match(/^([^()]+)(?:\((\d+)(?:,(\d+))?\))?$/);
  const kind=parts?.[1]||raw;
  const types={
    integer:['integer','int','int4','serial','serial4'],bigint:['bigint','int8','bigserial','serial8'],
    smallint:['smallint','int2','smallserial','serial2'],tinyint:['tinyint'],mediumint:['mediumint'],
    varchar:['varchar','nvarchar'],char:['char','bpchar','nchar'],text:['text','longtext','mediumtext','tinytext','clob'],
    boolean:['bool','boolean'],numeric:['decimal','numeric','dec'],real:['float4','real','float'],
    double:['double precision','float8','double'],date:['date'],datetime:['datetime','timestamp','timestamp without time zone'],
    timestamptz:['timestamptz','timestamp with time zone'],time:['time'],interval:['interval'],
    json:['json'],jsonb:['jsonb'],tsvector:['tsvector'],uuid:['uuid'],inet:['inet'],binary:['binary','blob','bytea']
  };
  const native=Object.keys(types).find(k=>types[k].includes(kind))||kind;
  const family=['smallint','bigint','tinyint','mediumint'].includes(native)?'integer':
    ['varchar','char'].includes(native)?'text':['real','double','numeric'].includes(native)?'number':native;
  return {native,family,known:Object.hasOwn(types,native),size:parts?.[2]===undefined?null:+parts[2],
    scale:parts?.[3]===undefined?null:+parts[3]};
}
function compareDBTypes(field,column,engine,changes,unknowns){
  const model=dbColumnType(field.db),stored=dbColumnType(column.type);
  if(!model||!stored){unknowns.push('没有完整的列类型信息');return;}
  const sqlite=engine==='sqlite';
  const mismatch=()=>changes.push('列类型 · 模型 '+field.db+'，表 '+column.type);
  const exact=stored.native===model.native||
    (sqlite&&stored.native==='real'&&model.native==='double');
  if(model.native==='array'&&exact){
    if(model.item?.native!==stored.item?.native||model.item?.size!==stored.item?.size)mismatch();
    if(model.bounded)unknowns.push('目录未验证数组项数上限');
    return;
  }
  if(!exact){
    const storageOnly=(engine!=='postgres'&&(
      (['uuid','jsonb','json','inet','tsvector','array'].includes(model.native)&&stored.family==='text')||
      (['date','time','timestamptz','datetime'].includes(model.native)&&['datetime','timestamptz','text'].includes(stored.family))||
      (model.native==='interval'&&['integer','text'].includes(stored.family))||
      (model.native==='boolean'&&stored.family==='integer')||
      (model.native==='jsonb'&&stored.family==='json')||
      (model.family===stored.family&&['text','integer','number'].includes(model.family))));
    if(storageOnly)unknowns.push('存储映射 · '+field.db+' → '+column.type+'，需核对实际语义');
    else if((!model.known&&model.native!=='array')||(!stored.known&&stored.native!=='array'))
      unknowns.push('需确认 '+field.db+' 和 '+column.type+' 是否等价');
    else mismatch();
  }
  if(['char','varchar'].includes(model.native)&&stored.family==='text'){
    const expected=model.size??field.max;
    const declared=column.declaredLength??stored.size;
    if(sqlite){
      if(Number.isSafeInteger(expected)&&declared!=null&&declared!==expected)
        changes.push('长度声明 · 模型 '+expected+'，表 '+declared);
      if(expected!=null||declared!=null)unknowns.push('SQLite 的声明长度不能证明已强制校验');
    }else{
      const length=column.maxLength??stored.size;
      if(length!=null&&expected!=null&&length!==expected)
        changes.push('长度上限 · 模型 '+expected+'，表 '+length);
      else if(expected!=null&&length==null){
        if(engine==='postgres'&&stored.native==='varchar')changes.push('模型限制 '+expected+' 个字符，表未声明长度上限');
        else unknowns.push('未取得表的字符长度上限');
      }else if(length!=null&&expected==null)changes.push('表限制 '+length+' 个字符，模型未声明上限');
    }
  }
  if(model.native==='numeric'&&stored.native==='numeric'){
    const precision=model.size??field.digits,scale=model.scale??field.scale;
    if(precision!=null&&stored.size!=null&&(precision!==stored.size||(scale!=null&&stored.scale!==scale)))
      changes.push('精度声明 · 模型 '+field.db+'，表 '+column.type);
    if(sqlite)unknowns.push('SQLite 的数值声明不能证明精度和小数位已受限');
    else if(precision!=null&&stored.size==null)unknowns.push('未取得表的精度与小数位限制');
  }
}
function compareDBColumn(field,column,engine,constraints){
  const differences=[],unknowns=[];
  compareDBTypes(field,column,engine,differences,unknowns);
  function flag(label,want,found,on='是',off='否'){
    if(typeof want!=='boolean'||typeof found!=='boolean')unknowns.push('未核对'+label);
    else if(want!==found)differences.push(label+' · 模型'+(want?on:off)+'，表'+(found?on:off));
  }
  flag('可空性',field.null,column.nullable,'允许 NULL','禁止 NULL');
  flag('主键成员',field.primary,column.primaryKey);
  const single=constraints.filter(c=>['unique_together','UniqueConstraint'].includes(c.type)&&
    c.fields?.length===1&&[field.name,field.column].includes(c.fields[0]));
  const expectedUnique=(field.primary||single.some(c=>!c.condition))?true:field.unique;
  flag('单列唯一',expectedUnique,column.unique);
  if(single.some(c=>c.condition))unknowns.push('条件唯一约束需另查索引定义');
  const actual=column.references;
  if(field.targetTable&&field.dbConstraint!==false){
    if(!actual||!field.targetColumn)unknowns.push('未确认外键目标 '+field.targetTable+'.'+(field.targetColumn||'主键'));
    else if(actual.table!==field.targetTable||actual.column!==field.targetColumn)
      differences.push('外键目标 · 模型 '+field.targetTable+'.'+field.targetColumn+'，表 '+actual.table+'.'+actual.column);
  }else if(actual)differences.push('表另有外键 '+actual.table+'.'+actual.column);
  return {column:field.column,field,actual:column,differences,unknowns,
    status:differences.length?'changed':unknowns.length?'unknown':'same'};
}
export function schemaDiff(entity,schema){
  if(!entity?.table||entity.table!==schema?.table)throw new Error('实体与表名不一致，无法核对。');
  if(!Array.isArray(entity.fields)||!Array.isArray(schema.columns)||!schema.columns.length)
    throw new Error('需要完整的实体与单表结构。');
  if(schema.truncated)throw new Error('查询结果被截断，无法核对。');
  const fields=entity.fields.filter(f=>f.column&&f.relation!=='many');
  const table=new Map();
  for(const c of schema.columns){
    if(typeof c?.name!=='string'||!c.name||table.has(c.name))throw new Error('字段名称缺失或重复。');
    table.set(c.name,c);
  }
  if(!fields.length||new Set(fields.map(f=>f.column)).size!==fields.length)
    throw new Error('实体列名缺失或重复。');
  const rows=fields.map(field=>{
    const name=field.column,column=table.get(name);
    if(!column)return {column:name,field,actual:null,status:'missing',
      differences:['模型已声明，当前表结构未列出此列'],unknowns:[]};
    table.delete(name);
    return compareDBColumn(field,column,schema.engine,entity.constraints||[]);
  });
  for(const [column,actual] of table)rows.push({column,field:null,actual,status:'extra',
    differences:['表中存在此列，当前实体未声明'],unknowns:[]});
  const counts={same:0,changed:0,missing:0,extra:0,unknown:0};
  for(const row of rows)counts[row.status]++;
  return {table:entity.table,engine:schema.engine,rows,counts,total:rows.length,
    different:counts.missing+counts.extra+counts.changed,uncertain:rows.filter(r=>r.unknowns.length).length};
}
