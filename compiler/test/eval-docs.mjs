// The reviewed report is verified by eval:audit before the release check.
// This reader checks documentation only. --patch writes a diff to stdout.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createTwoFilesPatch } from 'diff'
import { summarize } from '../eval/database-observations.mjs'

const begin='<!-- invaria:eval -->',end='<!-- /invaria:eval -->'
const wrap=lines=>[begin,'',...lines,'',end].join('\n')
const names={'probe-program':'多语言程序对照','probe-python':'Python 绑定与反射','probe-csharp':'C# 委托与反射',
  'probe-typescript':'TypeScript 动态调用','probe-javascript':'JavaScript 动态调用',policy:'架构规则',stock:'库存契约',navigation:'导航',cli:'CLI 命令',mcp:'MCP 工具',database:'数据库',
  jvm:'JVM 反射','go-method':'Go 接口与反射',native:'C++ 生命周期','drizzle-audit':'Drizzle 多次执行与多库'}
const clients={sqlalchemy:'SQLAlchemy','async-sqlalchemy':'SQLAlchemy 与 aiosqlite',kysely:'Kysely',tag:'Node 标签模板与注入客户端',
  drizzle:'Drizzle SQLite',aiosqlite:'直接使用 aiosqlite',knex:'直接初始化的 Knex',builder:'注入的 Knex 客户端',jdbc:'JDBC',gosql:'Go database/sql',
  rusqlite:'Rust rusqlite','c-sql':'C','cpp-sql':'C++'}
const views={program:'C 回调地址与运行时选择',python:'Python 模式匹配',csharp:'C# 委托与反射',typescript:'TypeScript 动态调用',
  javascript:'JavaScript 动态调用',eval:'测评总览',jvm:'JVM 反射',go:'Go 接口与反射',cpp:'C++ 生命周期',database:'数据库',drizzle:'Drizzle 重复执行'}
// Labels are optional. New suites and screenshots must appear automatically.
function label(labels,id){
  assert.match(id,/^[A-Za-z0-9][\w.-]*$/)
  return Object.hasOwn(labels,id)?labels[id]:id
}
function screenshots(files,required) {
  assert.equal(new Set(files).size,files.length,'Duplicated evaluation screenshot')
  if(required)for(const file of ['eval.png','eval-mobile.png'])assert(files.includes(file),'Missing '+file)
  const links=files.toSorted().map(file=>{
    if(file.startsWith('eval-')&&file.endsWith('-mobile.png'))
      assert(files.includes(file.replace('-mobile.png','.png')),'Missing desktop view paired with '+file)
    assert.match(file,/^eval(?:-[\w-]+)?\.png$/)
    const mobile=file.endsWith('-mobile.png')
    const key=file.replace(/(?:-mobile)?\.png$/,'').replace(/^eval-/,'')
    return '['+label(views,key)+(mobile?'手机版':'')+']('+file+')'
  })
  return links.length?'测评截图　'+links.join(' · '):'暂无测评截图。'
}
export function blocks({release,summary,rows,database},shots) {
  const {categories,passed,failed}=summary
  assert.match(release,/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/)
  assert.equal(failed,0)
  assert.equal(passed,rows.length,'Evaluation total differs from observations')
  const counts=new Map(Object.keys(categories).map(key=>[key,0]))
  const seen=new Set(),projects=new Set()
  for(const {id} of rows){
    const [group,sample]=id.split('/')
    assert(sample && counts.has(group) && !seen.has(id),'Unexpected or duplicate case '+id)
    seen.add(id)
    counts.set(group,counts.get(group)+1)
    if(group==='project')projects.add(sample)
  }
  assert.deepEqual(Object.fromEntries(counts),categories,'Category counts differ from observations')
  const {groups,totals:t}=summarize(rows)
  for(const [key,n] of Object.entries(t))assert.equal(database[key],n,'Database count differs for '+key)

  const overview=wrap([passed?`Invaria ${release} 的 ${passed} 项测评结果符合预期。正确拦截违规和要求复核也计入通过。`:`Invaria ${release} 暂无测评记录。`])
  const list=wrap([`${release} 共核对 ${passed} 项测评结果。`,'',
    '| 测评组 | 项数 |','| --- | ---: |',
    ...Array.from(counts,([id,n])=>`| ${id==='project'?'语言与框架（'+projects.size+' 个项目）':label(names,id)} | ${n} |`),
    `| 合计 | ${passed} |`])
  const row=(title,r)=>`| ${title} | ${r.cases} | ${r.writes} | ${r.preciseWrites} | ${r.uncertainWrites} | ${r.nonWrites-r.reviewNonWrites} | ${r.reviewNonWrites} |`
  const table=wrap(['| 数据库运行记录 | 场景 | 库存写入尝试 | 定位到写入点 | 写入且要求复核 | 无写入且通过 | 未写库存仍须复核 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...Array.from(groups,([id,r])=>row(`[${label(clients,id)}](evidence/${id}-runtime.json)`,r)),row('合计',t)])
  const evidence=wrap([`[${groups.size} 组数据库测试](boundaries.md#数据库框架实测)共 ${t.cases} 例。${t.writes} 次写入尝试中，${t.preciseWrites} 次精确定位，${t.uncertainWrites} 次要求复核。${t.nonWrites} 个未写库存的场景中，${t.nonWrites-t.reviewNonWrites} 个通过，${t.reviewNonWrites} 个要求复核。`])
  // release.py constructs the distributed README from the offline guide.
  return new Map([['README.md',overview],['docs/gate/offline.md',overview],['docs/gate/eval.md',list],
    ['docs/gate/boundaries.md',table],['docs/gate/verification.md',evidence],
    ['docs/gate/evidence/README.md',wrap([screenshots(shots,rows.length>0)])]])
}

export function replaceBlock(file,text,block) {
  const lines=text.split('\n')
  const a=lines.indexOf(begin),b=lines.indexOf(end)
  assert(a>=0 && b>a && a===lines.lastIndexOf(begin) && b===lines.lastIndexOf(end),
    file+' requires one ordered pair of invaria:eval markers')
  return [...lines.slice(0,a),block,...lines.slice(b+1)].join('\n')
}

export function check(root,patch=false) {
  const out='output/eval',archive='docs/gate/evidence'
  const read=file=>fs.readFileSync(path.join(root,file),'utf8')
  const images=dir=>fs.readdirSync(path.join(root,dir),{withFileTypes:true})
    .filter(f=>f.isFile() && /^eval(?:-.*)?\.png$/.test(f.name)).map(f=>f.name).sort()
  const bytes=read(out+'/result.json'),report=JSON.parse(bytes),shots=images(out)
  assert.equal(report.release,JSON.parse(read('package.json')).version,'Stale evaluation version')
  if(!patch) {
    assert(bytes===read(archive+'/eval.json'),'Stale evaluation archive')
    assert.deepEqual(shots,images(archive),'Stale evaluation screenshots')
  }
  const changes=[]
  for(const [file,block] of blocks(report,shots)){
    const original=read(file),next=replaceBlock(file,original,block)
    if(original!==next)changes.push({file,original,next})
  }
  if(!patch && changes.length)throw Error('Stale evaluation docs in '+changes.map(c=>c.file).join(', ')+
    '. Inspect node compiler/test/eval-docs.mjs --patch')
  return changes.map(({file,original,next})=>createTwoFilesPatch('a/'+file,'b/'+file,original,next)).join('')
}

if(import.meta.main) {
  const args=process.argv.slice(2)
  if(args.length && !(args.length===1 && args[0]==='--patch'))throw Error('Usage: node compiler/test/eval-docs.mjs [--patch]')
  process.stdout.write(check(path.resolve(import.meta.dirname,'../..'),args.length===1))
}
