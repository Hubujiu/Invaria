// The PostgreSQL baseline is immutable. Overrides live only in this tab and
// only for the table selected at read/import time.
const dbBaseline=new Map(),dbComparisons=new Map();
function tableSchema(key){
  if(lens.db.has(key))return lens.db.get(key);
  if(!dbBaseline.has(key)){
    const pg=S.saleor.pg,table=schemaOf(key).table;
    const snapshot=readWorkbenchSchema(pg.tables[table],table);
    dbBaseline.set(key,{...snapshot,source:pg.engine+' · '+format(pg.migrations)+' 次迁移后快照'});
  }
  return dbBaseline.get(key);
}
function compareTable(key){
  const schema=tableSchema(key),cached=dbComparisons.get(key);
  if(cached?.schema===schema)return cached.value;
  const value=schemaDiff(schemaOf(key),schema);
  dbComparisons.set(key,{schema,value});
  return value;
}
function dbCaption(key){
  const schema=tableSchema(key);
  const suffix=schema.demo?' · 随附空库':'';
  return schema.source+suffix;
}
function dbSignature(col){
  const params=[col.type,col.nullable===false?'NOT NULL':col.nullable===true?'NULL':'可空性待查',col.primaryKey?'主键':col.unique?'单列唯一':'',
    col.references?'→ '+col.references.table+'.'+col.references.column:''];
  return params.filter(Boolean).join(' · ');
}
function statusTag(row){
  return tag(...({same:['所查项一致','teal'],missing:['缺列','orange'],extra:['仅表中有','orange'],
    changed:['定义有差异','orange'],unknown:['待核实','neutral']})[row.status]);
}
function driftDetail(key,row){
  const note=!lens.db.has(key)&&domain.driftNotes[schemaOf(key).table+'.'+row.column];
  const facts=[...row.differences,...row.unknowns];
  if(!facts.length&&!note)return '';
  return `<div class="drift-note">${facts.map(t=>'<p>'+esc(t)+'</p>').join('')}
    ${note?`<strong>${esc(note.title)}</strong><p>${esc(note.text)}</p>${originRows(note.source)}`:''}</div>`;
}
function dbTransfers(key){
  if(ormDialogScope)return btn('dm-open:'+key+':db:'+lens.column,'在目录核对本机数据库'+icon('arrow-up-right',13),'text-link');
  const table=schemaOf(key).table,sql=workbenchSQL(lens.provider,table);
  return `<div class="db-actions d-flex">
    ${live?btn('dm-db-read',icon('database-zap',14)+'读取本机 SQLite','button ghost'):'<small>用 node server.mjs 启动可直接读取本地 SQLite</small>'}
    ${lens.db.has(key)?btn('dm-db-reset',icon('rotate-ccw',13)+'恢复迁移快照','text-link'):''}
    ${btn('dm-dictionary',icon('download',14)+'导出工作台参数字典','text-link')}</div>
    <details class="d-fold" id="db-bridge"><summary>${icon('arrow-right-left',15)}连接 Local API Workbench${icon('chevron-down',14)}</summary><div>
      <b>直接读取</b><p>本地服务默认连接随附的空 SQLite 示例库。启动前设置 INVARIA_DB 可指定其他 SQLite 文件，设置 INVARIA_WORKBENCH_ROOT 可调用工作台的只读查询器。</p>
      <b>从工作台导入一张表</b><p>选择数据库引擎，复制查询，在工作台的数据库查询页执行。这里只获取 ${esc(table)} 的列和键，无需复制连接信息或业务数据。</p>
      ${menuTabs([['postgres','PostgreSQL'],['mysql','MySQL'],['sqlite','SQLite']],lens.provider,'dm-sql','查询引擎')}
      <pre class="d-code sql-preview">${esc(sql)}</pre>
      ${btn('dm-sql-copy',icon('copy',14)+'复制只读查询','text-link')}
      <textarea id="db-json" spellcheck="false" autocomplete="off" placeholder="在此粘贴查询结果 JSON，包含 columns、rows、truncated" aria-label="工作台的表结构 JSON"></textarea>
      ${btn('dm-db-use',icon('database',14)+'载入并核对','button primary-button')}
      <p class="d-note">由工作台复制的结果仅在本标签页内使用。导出的参数字典可通过工作台的 Raw-Json 格式导入，列非空不会自动转成接口必传。</p>
    </div></details>`;
}
function tableView(key){
  const schema=tableSchema(key),diff=compareTable(key);
  const rows=[...diff.rows].sort((a,b)=>Number(a.status==='same')-Number(b.status==='same'));
  const filtered=lens.columnFilter==='all'?rows:rows.filter(r=>r.status!=='same'||r.unknowns.length);
  const row=filtered.find(r=>r.column===lens.column)||filtered[0];
  return `<div class="d-section">
    <div class="d-flex"><b>${esc(dbCaption(key))}</b>${tag(esc(schema.engine),'blue')}</div>
    <p class="d-note">${schema.demo?'随附空库由实体声明生成，供演示连接与映射。':lens.db.has(key)?'自选单表结构，刷新后恢复随附快照。':'使用固定提交在独立 PostgreSQL 执行完整迁移，保留列和键的查询结果。'}${schema.engine==='sqlite'?'SQLite 的 VARCHAR 长度声明不保证写入时生效。':''}</p>
    ${dbTransfers(key)}</div>
    <div class="d-section">
      <div class="d-flex"><h3>列定义核对</h3>${tag(diff.counts.same+' 一致','teal')}${tag(diff.different+' 差异',diff.different?'orange':'neutral')}${tag(diff.uncertain+' 待核实')}</div>
      <p class="d-note">核对列名、数据类型、长度、可空性、主键、单列唯一及可见外键。条件索引、复合约束、触发器和完整 CHECK 表达式需要另查。</p>
      ${row?columnDetail(key,row):''}
      ${menuTabs([['all','全部列 · '+rows.length],['changes','差异和待核实 · '+rows.filter(r=>r.status!=='same'||r.unknowns.length).length]],lens.columnFilter,'dm-dbfilter','过滤列')}
      <div class="db-list">${filtered.map(r=>btn('dm-column:'+r.column,`<span><b>${esc(r.column)}</b><small>${esc(r.actual?.type||'无此列')}</small></span>${statusTag(r)}${icon('chevron-right',14)}`,'field-item '+(row===r?'selected':''))).join('')||'<p>未发现差异或待核实项。</p>'}</div>
    </div>${constraintList(key,schemaOf(key))}`;
}
function columnDetail(key,row){
  const f=row.field;
  return `<div class="db-column"><div class="d-flex"><h3 class="mono">${esc(row.column)}</h3>${statusTag(row)}</div>
    <div class="field-layer"><span>模型</span><div>${f?btn('dm-field:'+f.name,esc(key+'.'+f.name)+icon('arrow-up-right',12),'text-link mono')+'<p>'+esc(f.db)+(f.null?' · NULL':' · NOT NULL')+'</p>':'未声明此列'}</div></div>
    <div class="field-layer"><span>数据库</span><div class="mono">${row.actual?esc(dbSignature(row.actual)):'缺少对应的列'}</div></div>
    ${driftDetail(key,row)}${f?.line&&domainClass(f.owner)?.file?sourceAnchor(domainClass(f.owner).file,f.line):''}</div>`;
}
function useNewSchema(key,schema){
  schemaDiff(schemaOf(key),schema);
  lens.db.set(key,schema);
  if(lens.entity===key&&(S.saleorMode==='entities'||S.saleorMode==='chain'&&lens.tab==='data')&&lens.view==='db'){
    lens.columnFilter='all';lens.column='';
    const scroll=$('.match-body')?.scrollTop;
    render();syncUrl('replace');
    if($('.match-body'))$('.match-body').scrollTop=scroll||0;
  }
  toast('已核对 '+schema.table+' · '+schema.columns.length+' 列');
}
function applyStructure(key){
  const schema=readWorkbenchSchema($('#db-json').value,schemaOf(key).table);
  useNewSchema(key,schema);
}
async function readLocalStructure(key){
  const button=$('[data-act="dm-db-read"]');
  if(button)button.disabled=true;
  try{
    const schema=await api('table',schemaOf(key).table);
    useNewSchema(key,schema);
  }finally{if(button)button.disabled=false;}
}
