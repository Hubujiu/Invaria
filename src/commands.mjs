import { tools, invoke, validate } from './tools.mjs'
import { ensure } from './util.mjs'

const text = (description,maxLength=2048) => ({type:'string',minLength:1,maxLength,description})
const integer = (minimum,maximum) => ({type:'integer',minimum,maximum})
const flag = {type:'boolean'}
const array = (items,maxItems,minItems=1) => ({type:'array',items,minItems,maxItems})
const object = (properties,required=Object.keys(properties)) => ({type:'object',properties,required,additionalProperties:false})
const state = text('仓库外的私有目录，默认按仓库根在 XDG_STATE_HOME 下建立')
const ref = text('本地 Git 版本，工作树与提交模式使用不同的状态目录')
const view = text('固定 sync 返回的视图，过期拒绝读取')
const expected = text('写入前最新的 view')
const policy = text('仓库外受信的策略路径，建库后固定')
const page = {limit:integer(1,50),offset:integer(0,67108864)}
const source = {...text('代码切片'),enum:['full','body','signature']}
const path = text('按文件或目录筛选')
const id = text('完整标识符')
const query = {state,ref,view}
const endpoint = text('文件路径、符号 ID 或 symbol:ID')
const graph = {...query,...page,limit:integer(1,1000),from:endpoint,to:endpoint,depth:integer(1,64)}
const change = {state,ref,'expect-view':expected,key:text('独立签名主体的私钥文件，仅命令行'),request:text('请求幂等键')}
const quote = object({role:text(),file:text(),sha:text(),span:array(integer(1,16777216),4,4),
  bytes:array(integer(0,16777216),2,2),digest:text()})
const claim = object({schema:integer(1,1),task:id,variant:text(),predicate:text(),subject:id,target:id,
  condition:text('成立条件',4096),reason:text('依据和剩余边界',4096),evidence:array(quote,256)})
const cmd = (name,description,properties,required=[],positionals=[]) =>
  ({name,description,positionals,inputSchema:object(properties,required)})

export const catalog = [
  ...tools.map(t=>['guide','diff'].includes(t.name) ? t : {...t,inputSchema:object({
    ...t.inputSchema.properties,state,view,src:text('显式兼容 Core 的选区读取。默认读取全仓索引',8192)
  },t.inputSchema.required)}),
  cmd('sync','首次建立全仓索引，随后增量同步',{state,ref,full:flag,policy,'expect-view':expected}),
  cmd('status','查看代码代、知识修订及未解析项',query),
  cmd('coverage','分语言查看结构、依赖与语义覆盖',query),
  cmd('changes','列出自某代起变化的依赖键',{...query,...page,since:integer(0,2147483647)},['since']),
  cmd('directories','浏览目录及后代文件的语法覆盖',{...query,...page,path}),
  cmd('anchors','取得文件中的语法锚点、内容摘要和原文',{...query,...page,file:text(),role:text()},['file'],['file']),
  cmd('find','按名称批量定位定义',{...query,...page,names:array(text(),20),owner:text(),source,details:flag},['names'],['names']),
  cmd('inspect','按唯一 ID 精确取证',{...query,...page,id,part:source,anchors:flag},['id'],['id']),
  cmd('check','校验最新输入并执行受信规则',{...query,policy}),
  cmd('queue','查看需要 Agent 复核的直接写入问题',{...query,...page,path}),
  cmd('task','按 ID 查看问题、依赖与提交模板',{...query,id},['id'],['id']),
  cmd('claim submit','提交候选写入证据',{...change,batch:array(claim,16)},['expect-view','key','request','batch']),
  cmd('claim list','列出待审、生效和过期声明',{...query,...page}),
  cmd('claim show','审阅一份声明及其完整历史',{...query,id},['id'],['id']),
  ...[['approve','批准'],['reject','拒绝'],['revoke','撤销']].map(([kind,action])=>
    cmd('claim '+kind,action+'一份声明',{...change,id,reason:text('复核理由',4096)},
      ['expect-view','key','request','id','reason'],['id'])),
  cmd('graph','查看已证关系或查找一条路径',graph),
  cmd('export','导出同代 JSON、Markdown 和 Mermaid 图',{...graph,format:{...text(),enum:['md','json']}})
]

export async function execute(tool,args,root) {
  const {name} = tool
  validate(args,tool.inputSchema,name)
  if (name === 'guide' || name === 'diff') return invoke(name,args,root)
  if (args.src || args.include || args.exclude) {
    ensure(!args.view && !args.state,'INVALID_SCOPE','Scoped Core reads cannot be pinned to an index')
    return invoke(name,args,root)
  }
  const {command} = await import('./workspace.mjs')
  return command(tool,args,root)
}
