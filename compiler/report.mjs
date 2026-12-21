// Reports never recompute policy. The public SARIF and Markdown views contain
// location metadata and a fixed vocabulary only. Full evidence stays private.
import { verdict } from './verdict.mjs'
import { config, safePart } from './snapshot.mjs'

const rules = {
  DEPENDENCY: '模块之间存在未获授权的直接依赖。请使用允许的接口。',
  LAYER: '下层模块依赖了上层模块。请调整依赖方向。',
  CYCLE: '模块形成了循环依赖。请检查依赖路径。',
  SIGNATURE: '公开入口的签名已偏离受信契约。请核对调用方和接口版本。',
  SIGNATURE_UNKNOWN: '无法确认公开入口签名。请检查声明和解析覆盖。',
  TEST_REQUIRED: '缺少匹配的受信业务验证记录。请在隔离环境重新运行受保护测试。',
  TEST_FAILED: '受信测试记录含有失败的业务断言。请修复行为。',
  OWNER_WRITE: '库存写入必须经过所有者。请调用实体声明的公开入口。',
  UNCERTAIN: '无法判定受保护访问。请使用能被静态确认的调用或读写操作。',
  PRIVATE_ENTRY: '外部模块访问了所有者的私有接口。请改用公开入口。',
  ENTRY_SCOPE: '当前入口会写入未对它授权的实体。请核查下方调用链。',
  LOST_WRITE_PATH: '原先可确认的入口到写入点的路径已消失。请核对实现和绑定。',
  UNRESOLVED: '源码无法完整解析。请在受信任环境查看诊断详情。',
  UNOWNED: '源码没有归属模块。请核对路径或单独提交规则变更。',
  EMPTY: '架构声明的模块已没有源码。',
  BINDING: '状态绑定未指向唯一的导出声明。',
  ENTRY: '公开入口未指向唯一的所有者函数。',
  POLICY_INVALID: '候选架构规则无效，不能合并。',
  POLICY_REVIEW: '规则已变更，须由独立审核人确认。'
}
export const ruleIds=Object.keys(rules)
const statusLabel = { pass:'通过', blocked:'已拦截', review:'待独立审批' }
const location = (site,prefix)=>({physicalLocation:{
  artifactLocation:{uri:prefix+site.file.split('/').map(encodeURIComponent).join('/')},
  region:{startLine:site.line,startColumn:site.column}
}})
function findings(model) {
  const policy=model.pr?.policy
  const rows=model.diagnostics.map(d=>({d,baseline:true}))
  if (!policy?.changed) return rows
  const known=new Set(rows.map(({d})=>d.id))
  for (const d of policy.candidate ?? []) if (!known.has(d.id)) rows.push({d,baseline:false})
  const rule=policy.error?'POLICY_INVALID':'POLICY_REVIEW'
  const changed=[]
  if(policy.proposedHash!==policy.baseHash) changed.push(config)
  if(policy.analysis) changed.push(policy.analysis.file)
  for(const test of policy.tests??[])changed.push(test.file)
  if(policy.error && !changed.includes(policy.errorFile))changed.push(policy.errorFile)
  for(const file of changed) {
    const id=policy.error && policy.errorFile!==file ? 'POLICY_REVIEW' : rule
    rows.push({d:{file,line:1,column:1,rule:id,id:id+'-'+file},baseline:false})
  }
  return rows
}
function uriPrefix(dir) {
  if (!dir || dir==='.') return ''
  const parts=dir.split('/')
  if (!parts.every(safePart)) throw Error('Invalid report path prefix')
  return parts.map(encodeURIComponent).join('/')+'/'
}

export function sarif(model, dir) {
  const prefix=uriPrefix(dir)
  const v=verdict(model)
  const retained = new Set(v.pr?.retained)
  const results=findings(model).map(({d,baseline})=>{
    const message=rules[d.rule] ?? '架构检查未通过。'
    const row={
      ruleId:d.rule, level:d.rule==='POLICY_REVIEW'?'warning':'error',
      message:{text:(baseline?'':'候选规则 · ')+message},
      locations:[location(d,prefix)],
      partialFingerprints:{'invaria/v1':d.id},
      properties:{scope:baseline?'trusted':'proposal',entity:d.entity,...(d.variant?{variant:d.variant}:{})}
    }
    const related=[d.proof?.origin,d.proof?.spelling,d.proof?.contract,...(d.proof?.candidates??[])].filter(Boolean)
    if(related.length)row.relatedLocations=related.map((site,i)=>({id:i+1,...location(site,prefix)}))
    if (model.pr) row.baselineState=retained.has(d.id)?'unchanged':'new'
    const path=d.trace??d.dependency?.path
    if (path?.length) row.codeFlows=[{threadFlows:[{
      locations:path.map((site,i)=>({location:location(site,prefix),executionOrder:i+1}))
    }]}]
    return row
  })
  return {
    $schema:'https://json.schemastore.org/sarif-2.1.0.json',version:'2.1.0',
    runs:[{
      tool:{driver:{name:'Invaria',semanticVersion:model.compiler, rules:Object.entries(rules).map(([id,text])=>({
        id, shortDescription:{text},defaultConfiguration:{level:id==='POLICY_REVIEW'?'warning':'error'}
      }))}},
      columnKind:'utf16CodeUnits', results,
      properties:{exitCode:v.exit,status:v.status,policyHash:v.policyHash,analysisHash:v.analysisHash,snapshot:v.digest,
        fixed:v.pr?.fixed.length,requiresApproval:!!v.pr?.policy.requiresApproval,
        ...(v.pr?.policy.effects&&{policyChanges:v.pr.policy.effects.counts,baselineOnly:v.pr.policy.effects.baselineOnly})}
    }]
  }
}

export function summary(model, dir) {
  const v=verdict(model), scope=decodeURIComponent(uriPrefix(dir))||'.'
  const rows=['### Invaria · '+statusLabel[v.status]+' · \x60'+scope+'\x60','',
    v.counts.files+' 个文件 · '+v.counts.calls+' 处调用 · '+v.counts.edges+' 条跨模块关系']
  if(v.checks)rows.push('','各构建诊断数（上方为默认图） '+v.checks.map(c=>'\x60'+c.id+'\x60 '+c.findings).join(' · '))
  if(v.skipped)rows.push('','默认图中预处理器跳过 '+v.skipped+' 个区间，详见地图。')
  if(v.pr) {
    rows.push('','新增 '+v.pr.added.length+' · 保留 '+v.pr.retained.length+' · 修复 '+v.pr.fixed.length)
    if(v.pr.policy.requiresApproval) rows.push('','**规则变更须独立审批，本次判定使用基线规则。**')
    const diff=v.pr.policy.effects
    if(diff){
      const c=diff.counts
      rows.push('','权限或检查范围变化 · 放宽 '+c.widened+' · 收紧 '+c.narrowed+' · 其他 '+c.changed+
        (diff.baselineOnly===undefined?' · 候选无效':' · 仅基线判定命中 '+diff.baselineOnly+' 条诊断'))
      if(diff.pairsOmitted||diff.omitted)rows.push('','对照结果过长，请逐项审阅原始规则差异。')
    }
  }
  const issues=findings(model)
  if(issues.length) {
    rows.push('','| 检查项 | 位置 | 处理建议 |','| --- | --- | --- |')
    for(const {d,baseline} of issues.slice(0,20)) {
      rows.push('| '+(baseline?'':'候选 · ')+(d.variant?'\x60'+d.variant+'\x60 · ':'')+'\x60'+d.rule+'\x60 | \x60'+
        (scope==='.'?'':scope)+d.file+':'+d.line+':'+d.column+'\x60 | '+rules[d.rule]+' |')
    }
    if(issues.length>20) rows.push('','其余 '+(issues.length-20)+' 项见 SARIF 报告。')
  }
  return rows.join('\n')+'\n\n'
}

export function plain(model) {
  const v=verdict(model)
  const lines=['Invaria · '+statusLabel[v.status]+' · '+v.counts.files+' 个文件 · '+v.counts.edges+' 条跨模块关系']
  for(const {d,baseline} of findings(model)){
    lines.push(d.file+':'+d.line+':'+d.column+' '+(baseline?'':'[候选] ')+(d.variant?'['+d.variant+'] ':'')+d.rule+' '+(d.message??rules[d.rule]))
  }
  if(v.pr) lines.push('新增 '+v.pr.added.length+' · 保留 '+v.pr.retained.length+' · 修复 '+v.pr.fixed.length)
  return lines.map(line=>line.replace(/[\p{Cc}\p{Cf}]/gu,' ')).join('\n')+'\n'
}
