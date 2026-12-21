import { attempts, summarize } from './database-observations.mjs'

const labels={sqlalchemy:'SQLAlchemy','async-sqlalchemy':'SQLAlchemy 异步',kysely:'Kysely',tag:'Node SQLTagStore',
  builder:'Knex 注入',knex:'Knex 直连',drizzle:'Drizzle SQLite',aiosqlite:'aiosqlite',jdbc:'Java JDBC',gosql:'Go database/sql',
  rusqlite:'Rust rusqlite','c-sql':'C SQLite','cpp-sql':'C++ SQLite'}
const title=name=>Object.hasOwn(labels,name)?labels[name]:name
const stats=rows=>Array.from(summarize(rows).groups).sort(([a],[b])=>a<b?-1:a>b?1:0)
export function databaseTable(rows) {
  return ['| 客户端 | 样例 | 明确越权 | 写入需复核 | 未写入仍拦截 | 非写入放行 |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...stats(rows).map(([name,r])=>`| ${title(name)} | ${r.cases} | ${r.preciseWrites} | ${r.uncertainWrites} | ${r.reviewNonWrites} | ${r.nonWrites-r.reviewNonWrites} |`)]
}

export function clientOptions(rows,esc) {
  return stats(rows).map(([id,r])=>`<option value="client-${esc(id)}">${esc(title(id))} · ${r.cases}</option>`).join('')
}

export function classification(o,r) {
  if(o.classification==='review')return attempts(r.operation)?'write-review':'false-block'
  return o.classification==='write'?'precise':'clean'
}

function source(s,sites,esc) {
  const mark=s.marks.length?s.marks:sites.map(([kind,,line,col])=>[kind,line,col])
  const lines=s.code.split('\n').map((line,i)=>{
    const n=s.line+i,point=mark.find(([,row])=>row===n)
    const col=point?.[2]-1
    let text=esc(line)
    if(point){
      const tail=line.slice(col)
      // Highlight the token at the tested column, never the rest of the
      // line, which may also contain a later rollback or another statement.
      const token=tail.match(/^[\w$]+(?:(?:\.|::)[\w$]+)*!?/)?.[0]??Array.from(tail)[0]??''
      text=esc(line.slice(0,col))+'<mark>'+esc(token)+'</mark>'+esc(tail.slice(token.length))
    }
    return `<span class="src-line"><span class="lineno">${n}</span><span>${text}</span></span>`
  })
  const pos=mark.map(([kind,line,col])=>`<code>${esc(kind)} · ${line}:${col}</code>`).join(' ')
  const origin=s.origin?`<small>来源　${esc(s.origin.file)}:${esc(s.origin.line)}:${esc(s.origin.column)}</small>`:''
  return `<section><h3>源码判定</h3>
    <div class="coords">${pos||'未产生库存访问边'}</div><code class="filename">${esc(s.file)}</code>
    <pre class="source">${lines.join('')}</pre>
    ${s.detail?`<small>${esc(s.detail)}</small>`:''}${origin}</section>`
}

const quantity=n=>n===null?'无记录':n+' 件'
function trace(r,esc) {
  const parts=[]
  if(r.prepared!==undefined)parts.push(`<small>已准备 ${r.prepared.length} 条语句。下方只列实际执行的 SQL。</small>`)
  if(r.sql!==undefined){
    const commands=r.sql.map(x=>Array.isArray(x)?x[0]+'  '+JSON.stringify(x[1]):x)
    parts.push(commands.length?`<ol class="statements">${commands.map(sql=>`<li><code>${esc(sql)}</code></li>`).join('')}</ol>`:
      '<small>本次没有记录到执行的 SQL。</small>')
  }else parts.push('<small>该组未归档 SQL 原文。</small>')
  if(r.hook!==undefined)parts.push(`<small>行更新通知　${esc(r.hook||'未触发')}</small>`)
  if(r.rows)parts.push(`<small>触发器记录　${esc(r.rows.join(' → ')||'无')}</small>`)
  if(r.otherConnection)parts.push(`<small>另一连接读到　${esc(quantity(r.otherConnection.remaining))}</small>`)
  if(r.archive!==undefined)parts.push(`<small>另一张表的余额　${esc(quantity(r.archive))}</small>`)
  return `<section><h3>数据库实测</h3>
    <div class="balance">茶叶库存 <b>12 → ${esc(quantity(r.remaining))}</b></div>
    <div>${esc(r.operation || '未记录到库存写入')}</div>${parts.join('')}</section>`
}

export function databaseView({id,snippet:s,observed:o,runtime:r},esc) {
  const key=classification(o,r)
  const reverted=r.sql?.some(x=>typeof x==='string' && /^\s*ROLLBACK\b/i.test(x))
  const why={
    precise:reverted?'事务回滚恢复了库存，越权写入仍然发生过。':
      r.remaining===12?'本次余额没变，执行写入语句仍然违反库存所有权。':'该模块绕过库存所有者，直接发起了写入。',
    'write-review':'静态证据不足，门禁要求复核。这次运行确实尝试了写入。',
    'false-block':'这次运行没有尝试写入库存，门禁仍要求复核，计入保守误报。',
    clean:o.classification==='read'?'已定位到库存读取，运行记录中没有库存写入。':'未确认受保护的库存访问，本次运行没有写入库存。'
  }[key]
  return `<div class="proof-title"><b>${why}</b><a href="#case/${esc(id)}">定位此例</a></div>
  <div class="proof-grid">${source(s,o.sites,esc)}${trace(r,esc)}</div>`
}
