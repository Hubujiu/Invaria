import { json } from '../core/util.mjs'

const scrub = text => String(text).replace(/\s+/g,' ').replace(/[\\<>|*_#~\[\]!\x60]/g,'\\$&')
const reviewLabels = {
  violationsAdded:'新增违规',violationsRemoved:'消除违规',uncertaintiesAdded:'新增疑点',
  uncertaintiesResolved:'消除疑点',uncertaintiesEscalated:'升级复核',resolutionsBecameStale:'裁决过期'
}
const verdict = {pass:'通过',blocked:'阻断',review:'需复核'}
export function markdown({projections,review,snapshotSha}) {
  const lines = ['# Invaria · 静态架构检查','', '源码快照 '+snapshotSha,'']
  if (review) {
    lines.push('## 版本对照 · '+verdict[review.verdict],'',scrub(review.base.revision)+' → '+scrub(review.head.revision),'')
    if (review.policy.changed) lines.push('仓库策略有变化。提议的策略尚未生效，请独立复核。','')
    if (review.policy.analysisChanged) lines.push('分析配置有变化。两侧均使用基准配置，请独立复核提议的配置。','')
    if (review.policy.bindingsChanged) lines.push('业务绑定有变化。需独立复核，提议的绑定不会自动生效。','')
    if (review.policy.resolutionsChanged) lines.push('导出的裁决有变化。需独立复核，提议的裁决不会自动导入。','')
    for (const [key,title] of Object.entries(reviewLabels)) {
      lines.push('### '+title+' · '+review[key].length,'')
      for (const row of review[key]) {
        const site = row.site ?? row
        lines.push('- '+scrub(row.variant)+' · '+scrub(site.file)+':'+site.line+' · '+scrub(row.message ?? row.reason))
      }
      lines.push('')
    }
  }
  for (const p of projections) {
    lines.push('## '+scrub(p.variant)+' · '+verdict[p.verdict],'',
      p.files.length+' 个文件，'+p.topology.modules.length+' 个模块，'+p.capabilities.length+' 个入口，'+p.uncertainties.length+' 个不确定位置。','',
      '### 判定依据','')
    if (p.reasoning) {
      const {truth,staticTruth,summary:s,rules} = p.reasoning
      lines.push('采纳裁决后为 '+truth+'，仅凭静态证据为 '+staticTruth+'。有效裁决 '+(s.ai+s.human)+
        ' 条（AI '+s.ai+'，人工 '+s.human+'），未确定 '+s.unresolved+' 处，分析盲区 '+s.blindSpots+
        ' 处，其中条件编译未激活 '+s.inactive+' 处。','')
      for (const r of rules) lines.push('- '+scrub([r.rule,r.id ?? r.entity].filter(Boolean).join(' · '))+
        ' · '+r.truth+' · 静态 '+r.staticTruth+(r.assumptions.length?' · '+r.assumptions.map(scrub).join('、'):''))
      lines.push('')
    }
    lines.push('### 模块与职责','')
    for (const m of p.topology.modules) lines.push('- **'+scrub(m.id)+'** · '+scrub(m.summary))
    lines.push('','### 规则结果','','| 处理 | 规则 | 位置 | 来源 | 说明 |','| --- | --- | --- | --- | --- |')
    for (const d of p.diagnostics) lines.push('| '+[d.action,d.rule,d.file+':'+d.line+':'+d.column,d.provenance,d.message].map(scrub).join(' | ')+' |')
    lines.push('','### 复核记录','')
    for (const u of p.uncertainties) {
      const r = u.resolution, b = r?.business
      lines.push('- '+scrub(u.id)+' · '+scrub(u.kind)+' · '+scrub(u.scope)+' · '+scrub(u.status)+
        (r?' · '+scrub(r.provenance.actor)+' · '+scrub(r.rationale):'')+
        (r?.staleReason?' · '+scrub(r.staleReason):''))
      if (b) {
        const targets = [...(r.supplementalFacts.calls ?? []),...(r.supplementalFacts.accesses ?? [])]
        lines.push('  - 业务绑定 '+scrub(b.id)+(b.complete?'':'（仅候选）')+
          (b.condition?' · 声明条件 '+scrub(JSON.stringify(b.condition)):''),
          '  - 目标 '+targets.map(e=>scrub(e.to ?? e.binding)).join('、'),
          '  - 依据 '+b.evidence.map(scrub).join('、'))
        if (b.analysis) lines.push('  - 提议者 '+scrub(b.analysis.proposer)+' · 独立复核者 '+
          scrub(b.analysis.reviewer)+' · '+scrub(b.analysis.reviewRationale))
      }
    }
    lines.push('')
  }
  return lines.join('\n')
}

export function sarif({projections,review,prefix}) {
  return json({version:'2.1.0',$schema:'https://json.schemastore.org/sarif-2.1.0.json',
    runs:projections.map(p=>{
      const ids = [...new Set(p.diagnostics.map(d=>d.rule))]
      const uncertainties = new Map(p.uncertainties.map(u=>[u.id,u]))
      return {
        tool:{driver:{name:'Invaria',version:'0.7.0',rules:ids.map(id=>({id}))}},
        columnKind:'utf16CodeUnits',automationDetails:{id:'invaria/'+p.variant},
        properties:{variant:p.variant,verdict:p.verdict,reasoning:p.reasoning,...(review && {review})},
        results:p.diagnostics.map(d=>{
          const u = uncertainties.get(d.uncertaintyId)
          return {ruleId:d.rule,level:d.action==='block'?'error':d.action==='review'?'warning':'note',
            message:{text:d.message},partialFingerprints:{'invaria/v3':d.id,...(u?.astDigest && {'invaria/ast/v1':u.astDigest})},
            locations:[{physicalLocation:{artifactLocation:{uri:[prefix,d.file].filter(Boolean).join('/').split('/').map(encodeURIComponent).join('/')},
              region:{startLine:d.line,startColumn:d.column}}}],
            properties:{action:d.action,provenance:d.provenance,truth:d.truth,staticTruth:d.staticTruth,assumptions:d.assumptions,...(d.entity && {entity:d.entity}),
              ...(u && {uncertaintyId:u.id,status:u.status,scope:u.scope,kind:u.kind,reason:u.reason}),
              ...(u?.resolution?.business && {bindingId:u.resolution.business.id,evidence:u.resolution.business.evidence}),
              ...(u?.resolution?.business?.analysis && {analysis:u.resolution.business.analysis}),
              ...(u?.resolution?.staleReason && {staleReason:u.resolution.staleReason})}}
        })
      }
    })})
}
