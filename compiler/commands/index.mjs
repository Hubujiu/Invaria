import { defineCommand, createBus } from '../core/command.mjs'
import { object, string, boolean, integer, choice, actor } from '../core/schema.mjs'
import { list, probeOp, mutations } from '../ops/plugin/lifecycle.mjs'
import { capture, diff, persist } from '../ops/l2/snapshot.mjs'
import { parse } from '../ops/l2/languages.mjs'
import { lift } from '../ops/l2/frameworks.mjs'
import { link } from '../ops/l2/linkers.mjs'
import { history, undo, exportResolutions } from '../ops/uncertainty/audit.mjs'
import { previewBindings, importBindings } from '../ops/uncertainty/bindings.mjs'
import { contexts, reviews, generate, prepareGeneration, reanalyze } from '../ops/uncertainty/generate.mjs'
import { importResolutions } from '../ops/uncertainty/import.mjs'
import { decisions, revalidate } from '../ops/uncertainty/decisions.mjs'
import { seed, importPolicy, exportPolicy, setModule, setRule, setEntity, getPolicy } from '../ops/l1/policy.mjs'
import { reload, bind } from '../ops/l1/bindings.mjs'
import { assign } from '../ops/l1/approval.mjs'
import { ownership, dependencies, contracts } from '../ops/l1/rules.mjs'
import { scope, evaluate, paths, seal } from '../ops/l1/uncertainties.mjs'
import { derive, commit, summary } from '../ops/l3/generation.mjs'
import { views, status } from '../ops/l3/views.mjs'
import { navigation } from '../ops/l3/navigation.mjs'
import { remember, compare, result } from '../ops/l3/review.mjs'
import { current,renderOptional,renderAll,exported } from '../ops/l3/render.mjs'

const compile = [assign,bind,ownership,dependencies,contracts,scope,evaluate,paths,seal,derive]
const analyze = [diff,parse,lift,link]
const refresh = [...compile,commit,summary]
const inspect = [capture(),...analyze]
const sync = [...inspect,persist,revalidate,...refresh]
const bindingsInput = {src:string,ref:string,full:boolean,generationId:{type:'integer',minimum:0},
  bindingIds:{type:'array',items:string,minItems:1,maxItems:512,uniqueItems:true}}
const syncInput = {...object({src:string,ref:string,full:boolean,initFromRepo:boolean,reanalyze:boolean}),
  not:{properties:{ref:{},reanalyze:{const:true}},required:['ref','reanalyze']}}
const output = {out:string,format:choice('all','html','json','markdown','sarif')}
const review = [capture('snapshot.base',a=>a.base),...analyze,...compile,remember,
  capture('snapshot.head',a=>a.head==='WORKTREE'?undefined:a.head ?? 'HEAD'),...analyze,...compile,compare,renderOptional,result]
const command = (name,description,steps,positionals = [],inputSchema = steps[0].inputSchema,aliases = []) =>
  defineCommand({ name,description,steps,inputSchema,positionals,aliases })
const direct = (name,description,op,positionals,aliases) => command(name,description,[op],positionals,op.inputSchema,aliases)
const policy = (name,description,op,positionals) => command('policy ' + name,description,[op,reload,...refresh],positionals)
const viewHelp = {
  facts:'查看当前变体的原始静态事实，不包含复核补充关系',
  model:'查看合并有效裁决后的架构判定和路径证据',
  projection:'查看地图、导航和报告共用的派生视图'
}
const pluginHelp = {
  install:'安装可信的 ESM、stdio 插件、声明式框架包或符号来源。插件进程拥有当前用户权限。',
  enable:'启用已注册的插件并同步受影响的文件',
  disable:'停用插件并重新标记失去支持的边界',
  config:'按插件契约更新配置并同步受影响的文件',
  remove:'移除外部插件注册并重新同步，保留插件源码'
}
const decisionHelp = {
  resolve:'补充经复核的调用或读写关系，并重新检查架构规则',
  dismiss:'记录忽略理由，保留原始静态疑点',
  'confirm-risk':'确认风险并阻断门禁',
  escalate:'提交人工复核，等待人工接手',
  reopen:'将已处理的疑点重新置为待复核，保留历史'
}

const restore = [capture('snapshot.restore'),...analyze,persist]
const synchronize = (name,description,steps,inputSchema)=>defineCommand({
  name,description,steps,inputSchema,afterCommit:reanalyze
})
export const specs = [
  direct('bindings context','按风险提取当前快照中待分析的位置、源码及候选符号',contexts),
  direct('bindings reviews','查询每个位置最近一次 AI 独立复核记录及当时世代',reviews,['id']),
  defineCommand({name:'bindings generate',description:'让两位 AI 独立分析，生成待批准的业务声明',
    steps:[generate],inputSchema:generate.inputSchema,prepare:prepareGeneration}),
  command('bindings preview','预览业务绑定、待复核依据及对应的调用或读写位置，不提交变更',
    [...inspect,previewBindings],[],object(bindingsInput)),
  command('bindings import','显式采纳 invaria.bindings.json，按本次源码和业务依据生成可重验的裁决',
    [...inspect,persist,revalidate,importBindings,...refresh],[],object({...bindingsInput,actor,actorId:string,reviewDigest:string})),
  command('resolutions import','从受信文件逐条核验并导入与已同步快照匹配的裁决',
    [importResolutions,reload,...refresh],['file']),
  direct('history','按命令查看已提交操作、来源、世代与前后摘要',history),
  direct('resolutions export','将当前裁决导出为可审阅的 JSON 文件',exportResolutions,['file']),
  defineCommand({ name:'undo', description:'撤销最近一次可逆的策略、裁决或插件变更，保留历史',
    inputSchema:undo.inputSchema,positionals:['id'],steps:[undo,reload,...restore,revalidate,...refresh],
    select:(step,work)=>step===reload ? !work.change.rebuild : !restore.includes(step) || work.change.rebuild }),

  ...navigation.map(({name,description,op,positionals}) => direct(name,description,op,positionals)),
  synchronize('sync','增量同步源码，发布一致的静态事实、架构判定与地图',[seed,...sync],syncInput),
  synchronize('check','同步、门禁判定及可选的报告发布',[seed,...sync.slice(0,-1),renderOptional,summary],
    {...syncInput,properties:{...syncInput.properties,...output}}),
  command('pr','按同一内部策略与基准分析配置比较 Git 快照，head 默认为 HEAD，亦可指定 WORKTREE',
    review,['base','head'],object({base:string,head:string,src:string,prefix:string,...output},['base'])),
  ...['export','render'].map(name=>command(name,'将已提交快照导出到指定文件或目录',
    [current,renderAll,exported],['out'],object({variant:string,...output}))),
  synchronize('watch','首次同步后持续监听工作区，由宿主去抖并发布新世代',[seed,...sync],
    object({ src:string,initFromRepo:boolean,reanalyze:boolean,debounceMs:{...integer,maximum:10000} })),
  direct('status','当前已提交的世代和分析配置',status),
  ...views.map(op => {
    const name = op.id.split('.').at(-1)
    return direct(name,viewHelp[name],op)
  }),
  direct('plugin list','列出内置和显式安装的插件',list),
  direct('plugin probe','检查插件契约和运行环境',probeOp,['id'],['doctor']),
  ...mutations.map(op => {
    const action = op.id.split('.')[1]
    return command('plugin ' + action,pluginHelp[action],[op,...sync],[action === 'install' ? 'source':'id'])
  }),
  direct('policy show','查看内部架构声明',getPolicy),
  direct('policy export','将内部声明导出到指定文件，默认更新 invaria.json',exportPolicy,['file']),
  policy('import','显式从文件或对象导入架构声明',importPolicy,['file']),
  policy('set-module','新增或修改模块路径',setModule,['id','path']),
  policy('set-entity','修改实体、所有者和公开入口',setEntity,['id']),
  policy('set-rule','修改静态架构规则或不确定性处理方式',setRule,['type','id']),
  ...decisions.map(op => command(op.id.replace('.',' '),decisionHelp[op.id.split('.')[1]],[op,reload,...refresh],['id']))
]
export const bus = createBus(specs)
