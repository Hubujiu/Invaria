import { tools, invoke, validate } from './tools.mjs'
import { ensure } from './util.mjs'
import { predicates } from './policy.mjs'
import { parts } from './knowledge.mjs'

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
const bundle = text('仓库外的私有知识包')
const digest = text('由受信渠道单独固定的当前知识包 SHA-256',64)
const compare = {base:text('基准 Git 版本'),head:text('受检 Git 版本，默认 HEAD'),policy,bundle,digest}
const endpoint = text('文件路径、符号 ID 或 symbol:ID')
const choice = (...values)=>({...text(),enum:values})
const predicate = choice(...predicates)
const effect = choice('read','write')
const context = text('受信问题中的条件场景标识')
const variant = text('选择受信结构变体，语义事实仅用于 default')
const graph = {variant,context,kind:choice('import','reexport',...predicates.slice(0,7)),...query,...page,limit:integer(1,1000),from:endpoint,to:endpoint,depth:integer(1,64)}
const change = {state,ref,'expect-view':expected,key:text('独立签名主体的私钥文件，仅命令行'),request:text('请求幂等键')}
const quote = object({role:text(),file:text(),sha:text(),span:array(integer(1,16777216),4,4),
  bytes:array(integer(0,16777216),2,2),digest:text()})
const intent = {condition:text('成立条件',4096),reason:text('可复核的理由',4096)}
const common = {task:id,variant:text(),subject:id,target:id,...intent,evidence:array(quote,256)}
const selection = {site:integer(0,100000),extent:choice('witness','partial','closed'),requires:array(id,16,0)}
const unknowns = array(text('未解决的边界'),16,0)
const note = object({part:choice(...Object.keys(parts)),hop:integer(1,256),text:text('业务判断及限定条件'),
  basis:choice('subject','target','operation')},['part','hop','text'])
const notes = array(note,64,Object.keys(parts).length)
const challenge = {seen:text('review 当前视图的确认码'),probe:text('复核者的边界场景'),answer:text('从拟发布知识推出的结果')}
const semantic = {schema:integer(2,2),predicate,...common,context,...selection,unknowns}
const claim = {oneOf:[
  object({schema:integer(1,1),predicate:choice('write'),...common}),
  object({...semantic,notes},Object.keys(semantic))
]}
const auth = ['expect-view','key','request']
const taskRead = {...query,...page,...selection,id}
const question = {from:text('文件#词法父链.声明'),to:text('待核对的文件#目标声明'),predicate,context,effect,
  question:text('分析问题'),via:array(text(),32),watch:array(text(),32),lookup:array(text(),32),gaps:array(text(),32)}
const requiredQuestion = ['from','to','predicate','context','question']
const cmd = (name,description,properties,required=[],positionals=[]) =>
  ({name,description,positionals,inputSchema:object(properties,required)})

export const catalog = [
  ...tools.map(t=>['guide','diff'].includes(t.name) ? t : {...t,inputSchema:object({
    ...t.inputSchema.properties,state,view,src:text('显式兼容 Core 的选区读取。默认读取全仓索引',8192)
  },t.inputSchema.required)}),
  cmd('sync','首次建立全仓索引，随后增量同步',{state,ref,full:flag,policy,impact:flag,'expect-view':expected}),
  cmd('watch','持续同步工作树，每项新视图输出一行 JSON',{state,policy,interval:integer(20,3600000),count:integer(1,2147483647)}),
  cmd('policy show','读取当前策略、主体角色和公钥指纹',query),
  cmd('policy validate','验证仓库外的受信策略文件',{policy},['policy']),
  cmd('policy diff','预览两份受信策略的差异和失效范围',{policy,against:text('另一份仓库外的策略')},['policy','against']),
  cmd('backup','保存当前受信历史，输出须独立保管的摘要',{...query,policy,out:text('仓库外未使用的文件路径')},['out']),
  cmd('restore','按可信摘要在新目录重新索引并复验签审历史',{state,policy,ref,bundle,digest},['state','policy','bundle','digest']),
  cmd('history','倒序查看任务、审核、撤销与失效记录',{...query,...page}),
  cmd('status','查看代码代、知识修订及未解析项',query),
  cmd('coverage','分语言查看结构、依赖与语义覆盖',{...query,variant}),
  cmd('changes','列出自某代起变化的依赖键',{...query,...page,since:integer(0,2147483647)},['since']),
  cmd('directories','浏览目录及后代文件的语法覆盖',{...query,...page,path}),
  cmd('anchors','取得文件中的语法锚点、内容摘要和原文',{...query,...page,variant,file:text(),role:text()},['file'],['file']),
  cmd('find','按名称批量定位定义',{...query,...page,names:array(text(),20),owner:text(),source,details:flag},['names'],['names']),
  cmd('inspect','按唯一 ID 精确取证',{...query,...page,id,part:source,anchors:flag},['id'],['id']),
  cmd('check','校验最新输入并执行受信规则',{...query,policy}),
  cmd('pr','隔离比较本地 Git 提交，用受信基线检查提议版本',compare,['base'],['base','head']),
  cmd('impact','比较两个提交的确定变更与可能影响',compare,['base'],['base','head']),
  cmd('queue','按风险、问题类型与处理状态列出任务',{...query,...page,path,predicate,
    risk:choice('ordinary','protected'),status:choice('open','blocked','leased','abstained','proposed',
      'confirmed','disputed','stale','needs-evidence')}),
  cmd('task','按 ID 查看问题、依赖与提交模板',taskRead,['id'],['id']),
  cmd('task show','展开问题及操作候选，--site 选择一处取证',taskRead,['id'],['id']),
  cmd('task history','按问题名或任务修订读取历史',{...query,...page,id},['id'],['id']),
  cmd('task open','按符号登记待核实的假设',{...change,...question},[...auth,...requiredQuestion]),
  cmd('task take','领取任务，默认 1800 秒',{...change,id,seconds:integer(1,86400)},[...auth,'id'],['id']),
  cmd('task release','释放自己的任务',{...change,id},[...auth,'id'],['id']),
  cmd('task abstain','说明缺口，保留未知',{...change,id,reason:intent.reason},[...auth,'id','reason'],['id']),
  cmd('claim propose','在固定视图按选定操作生成完整证据并签署提案',
    {...change,id,...selection,...intent,unknowns,notes},[...auth,'id','condition','reason'],['id']),
  cmd('claim submit','原子提交一批有证据的语义提案',{...change,batch:array(claim,16)},['expect-view','key','request','batch']),
  cmd('claim list','列出待审、生效和过期声明',{...query,...page,predicate,active:flag,brief:flag,context}),
  cmd('claim show','审阅一份声明及其完整历史',{...query,id},['id'],['id']),
  ...[['approve','批准'],['reject','拒绝'],['revoke','撤销'],['return','要求补证'],['dispute','标记争议并撤回']].map(([kind,action])=>
    cmd('claim '+kind,action+'一份声明',{...change,id,impact:flag,reason:text('复核理由',4096),...(kind==='approve' && challenge)},
      ['expect-view','key','request','id','reason'],['id'])),
  cmd('review','审核前预览实际发布内容，核对边界场景',{...query,id},['id'],['id']),
  cmd('knowledge','读取已审业务知识、逐跳依据与未知边界',{...query,...page,id,context,query:text('按原问题、端点或记录原文查找')},[],['id']),
  cmd('effects','按主体、对象与精确条件场景复用已审知识',
    {...query,...page,id,target:id,context,effect},['id'],['id']),
  cmd('resolve','按资源、名称、文件#声明或 ID 消歧',{...query,...page,query:text(),path,module:text(),owner:text(),
    implementation:{...flag,description:'仅显示有实现体的声明'},signatures:{...flag,description:'展示签名片段，供人工消歧'}},['query'],['query']),
  cmd('route','按资源与可选入口重放已审读写路径',{...query,...page,entity:text(),entry:text(),context,effect},['entity'],['entity','entry']),
  cmd('refs','查看已审引用或文件依赖，--candidates 增补未核对的直接调用',{...query,...page,target:endpoint,candidates:flag},['target'],['target']),
  cmd('triage','按优先级列出未闭合的规则和分析任务',{...query,...page,path,predicate,risk:choice('ordinary','protected')}),
  cmd('graph','查看已证关系或查找一条路径',graph),
  cmd('export','导出完整架构报告、关系图或 SARIF 诊断',{...graph,
    kind:choice(...graph.kind.enum,'architecture','modules','calls','data','all'),
    format:choice('md','json','mermaid','sarif')})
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
