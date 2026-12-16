import { noteTypes,supportTypes } from './impact.mjs';
import { fieldTitles } from './chains.mjs';
import { projectPatch } from './projection.mjs';

// Keep imported paths and user-entered notes as literal text in Markdown.
function literal(value){
  return String(value??'').replace(/\s+/g,' ').replace(/([\\\x60*{}\[\]()#+.!_|~<>-])/g,'\\$1');
}
export function summarizePatch(project,session){
  const review=projectPatch(project,session);
  return {snapshot:project.pin,sourceHash:session.fingerprint,verification:'unverified',
    total:session.result.items.length,described:Object.keys(session.notes).length-review.auxiliary.length,
    supporting:review.auxiliary.length,unresolved:review.pending.length,
    chains:review.impacts.map(p=>({chain:p.chain,steps:p.affected.map(id=>{
      const d=p.changes.find(v=>v.id===id);
      const edit=p.edits[id];
      return {id,kind:d.kind,from:d.from,to:d.to,label:(d.after||d.before).label,
        descriptions:edit.notes.map(n=>n.item+1),candidates:edit.patches.filter(t=>!session.notes[t.item]).map(t=>t.item+1)};
    })}))};
}
// Accept only the record supplied by the local build. Review notes do not carry evidence.
export function matchesExperiment(project,session,record){
  return !!record&&!!session&&project.pin===record.pin&&record.pin===session.result?.pin&&
    /^[\da-f]{64}$/.test(record.patchHash)&&record.patchHash===session.fingerprint;
}
export function nameObservation(project,session,record){
  if(!matchesExperiment(project,session,record))return null;
  const {pin,patchHash,at,before,after}=record;
  const outcome=row=>row.saved?'已写入':row.errors.map(e=>e.code).join('、');
  const candidates=new Map(after.cases.map(row=>[row.key,row]));
  if(!before.cases.length||candidates.size!==before.cases.length||candidates.size!==after.cases.length||
     !before.cases.every(row=>candidates.get(row.key)?.label===row.label))return null;
  return {pin,patchHash,at,scope:'productCreate · Product.name',postgres:before.postgres,
    tableLimit:[before.tableLimit,after.tableLimit],modelLimit:[before.modelLimit,after.modelLimit],
    cases:before.cases.map(row=>({input:row.label,before:outcome(row),after:outcome(candidates.get(row.key))})),
    limits:'实验模拟了商品创建通知，未覆盖已有长名称、更新商品或外部订阅方。'};
}
export function patchHandoff(project,session,record){
  const seen=nameObservation(project,session,record);
  const summary=summarizePatch(project,session);
  const lines=['# Saleor 变更交接单','',
    '快照 `'+project.pin+'`','', '补丁 SHA-256 `'+session.fingerprint+'`','',
    '共 '+summary.total+' 个片段。业务说明 '+summary.described+' 个，辅助改动 '+summary.supporting+' 个，待确认 '+summary.unresolved+' 个。','',
    seen?'**名称边界已实测。** 其他行为和人工说明仍需复核。':'**尚未验证。** 此交接单记录源码位置和人工判断。请复核具体分支与运行证据。',''];
  if(seen){
    lines.push('## 已有实验 · '+seen.scope,'',
      '在 PostgreSQL '+seen.postgres+' 上对照 GraphQL 响应和实际写入结果，记录时间为 '+seen.at+'。',
      '模型上限 '+seen.modelLimit.join(' → ')+'，数据库列上限 '+seen.tableLimit.join(' → ')+'。'+seen.limits,'',
      '| 输入 | 修改前 | 修改后 |','| --- | --- | --- |',
      ...seen.cases.map(row=>'| '+[row.input,row.before,row.after].map(literal).join(' | ')+' |'),'',
      '完整记录见项目包中的 `vendor/saleor-name-proof.json`。只对上述快照与补丁有效。','');
  }
  const entry=i=>{
    const t=session.result.items[i];
    return '片段 '+(i+1)+' · '+literal(t.path)+(t.from===undefined?'':' · 旧 L'+t.from+' → 新 L'+t.to);
  };
  for(const p of summary.chains){
    const c=project.chains.find(c=>c.id===p.chain);
    lines.push('## '+c.title,'',c.summary,'');
    const written=new Set();
    for(const d of p.steps){
      const position=d.from&&d.to&&d.from!==d.to?'第 '+d.from+' → '+d.to+' 步':'第 '+(d.to||d.from)+' 步';
      if(d.kind==='replace'&&!d.to&&d.descriptions.every(i=>written.has(i)))continue;
      lines.push('### '+position+' · '+literal(d.label),'');
      for(const index of d.descriptions){
        const note=session.notes[index-1];
        const type=noteTypes[note.kind||'modify']+(note.field?' · '+fieldTitles[note.field]:'');
        lines.push('- '+entry(index-1)+' · '+type,
          '- 修改前 ' +literal(note.before),'- 修改后 '+literal(note.after),'');
        written.add(index);
      }
      for(const index of d.candidates)lines.push('- 待确认的源码位置 · '+entry(index-1),'');
    }
  }
  const linked=session.result.items.filter(t=>t.links?.length);
  if(linked.length){
    lines.push('## 关联定义与复核建议','','下列检查来自固定版本。请在变更后的代码中重新执行。','');
    const commands=new Set();
    for(const t of linked){
      for(const link of t.links){
        const at=link.steps.map(z=>project.chains.find(c=>c.id===z.chain).title+' / '+project.steps[z.id].label);
        lines.push('- '+literal(t.path)+' L'+link.line+' · '+literal(link.title)+(at.length?' → '+at.map(literal).join('、'):''));
        for(const edge of link.incoming||[])lines.push('  - 触发条件 '+literal(edge.when)+' · '+literal(edge.signal));
        for(const d of link.deltas||[])lines.push('  - '+literal(d.key)+' · '+d.before+' → '+d.after);
      }
      for(const k of t.checks||[])commands.add(k.command);
    }
    if(commands.size)lines.push('','建议复跑的原仓库用例','','```sh',...[...commands],'```','');
    if(linked.some(t=>t.links.some(z=>z.kind==='field'||z.kind==='meta')))lines.push('- [ ] 核对迁移、已有数据与新旧接口兼容性。','');
  }
  if(summary.supporting)lines.push('## 辅助改动','');
  for(const [i,n] of Object.entries(session.notes))if(n.kind==='support')
    lines.push('- '+entry(+i)+' · '+supportTypes[n.category]+' · '+literal(n.reason));
  if(summary.unresolved)lines.push('','## 待确认片段','');
  for(const [i,t] of session.result.items.entries()){
    if(session.notes[i])continue;
    lines.push('- '+entry(i)+' · '+(seen?'核对存量数据、迁移方案和其他调用方。':t.reason));
    for(const hint of (session.suggestions?.[i]||[]).slice(0,3)){
      const chain=project.chains.find(c=>c.id===hint.chain);
      const attribution=hint.kind==='remembered'?'已保存关联':hint.kind==='file'?'同文件':
        hint.via.map(v=>literal(v.path)+' L'+v.line).join(' → ');
      lines.push('  - 排查线索 · '+chain.title+' 第 '+hint.step+' 步 · '+project.steps[hint.id].label+' · '+attribution);
    }
  }
  lines.push('','## 交接时复核','','- [ ] 核对补丁和快照指纹。','- [ ] 检查共享调用、失败分支与未定位片段。','- [ ] 在目标版本重跑对应检查并记录结果。','');
  return lines.join('\n');
}
