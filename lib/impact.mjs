import { fieldTitles } from './chains.mjs';
// Pure, read-only patch mapping shared by HTML and the command line.
// Diff text is never evaluated, executed, applied, or used as a file path.
const patchLimit=4*1024*1024;
function stripPatchName(raw){
  const prefix=raw.split('\t')[0];
  if(prefix==='/dev/null')return null;
  if(prefix.startsWith('"')){
    try{return JSON.parse(prefix).replace(/^[ab]\//,'');}catch{return prefix;}
  }
  return prefix.replace(/^[ab]\//,'');
}
export function parseUnifiedPatch(input){
  if(typeof input!=='string'||input.includes('\0'))throw new Error('请使用文本格式的 Git diff。');
  if(input.length>patchLimit||new TextEncoder().encode(input).length>patchLimit)throw new Error('单次可读取 4 MiB，请按目录拆分补丁。');
  const normalized=input.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n');
  const parts=normalized.split(/^diff --git /m);
  if(parts.length===1)throw new Error('未找到 Git 文件头。请保留从 diff --git 开始的完整内容。');
  return parts.slice(1).map((part,fileIndex)=>{
    const lines=part.split('\n'),head=lines.shift(),headSep=head.lastIndexOf(' b/');
    const first=lines.findIndex(t=>t.startsWith('@@ '));
    const prefix=lines.slice(0,first<0?lines.length:first);
    const path=(flag,fallback)=>stripPatchName(prefix.find(t=>t.startsWith(flag))?.slice(flag.length)??fallback);
    const old=path('--- ',headSep>0?head.slice(0,headSep):head);
    const next=path('+++ ',headSep>0?head.slice(headSep+1):head);
    const file={path:next||old||head,old,next,fileIndex,patch:'diff --git '+part,hunks:[],add:0,delLines:0};
    if(first<0)return file;
    let i=first;
    while(i<lines.length){
      const header=lines[i++];
      if(header==='')continue;
      // Accept standard format-patch signatures after the last complete hunk.
      if(header==='-- '&&!lines.slice(i).some(l=>l.startsWith('@@ ')))break;
      const m=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(header);
      if(!m)throw new Error('无法识别差异片段，请保留原始 Git 行号和上下文。');
      const oldStart=+m[1],oldCount=+(m[2]??1),newStart=+m[3],newCount=+(m[4]??1);
      const source=[],target=[],removals=[],insertions=[],raw=[header];
      while(source.length<oldCount||target.length<newCount){
        const ln=lines[i++];
        if(ln===undefined||!/^[-+ \\]/.test(ln))throw new Error('差异片段不完整，请重新复制或直接打开文件。');
        raw.push(ln);
        if(ln.startsWith('\\'))continue;
        if(ln.startsWith('-'))removals.push(oldStart+source.length);
        if(ln.startsWith('+'))insertions.push(newStart+target.length);
        if(!ln.startsWith('+'))source.push(ln.slice(1));
        if(!ln.startsWith('-'))target.push(ln.slice(1));
      }
      if(lines[i]?.startsWith('\\'))raw.push(lines[i++]);
      if(source.length!==oldCount||target.length!==newCount||(!insertions.length&&!removals.length))
        throw new Error('Git 片段行数不匹配，不能确认影响。');
      file.add+=insertions.length;file.delLines+=removals.length;
      file.hunks.push({header,oldStart,newStart,removals,insertions,source,target,text:raw.join('\n')});
    }
    return file;
  });
}
function matchSnapshot(lines,start,expected){
  return lines&&start>=1&&expected.length>0&&expected.every((text,i)=>lines[start+i-1]===text);
}
function locationKind(path){
  if(/(^|\/)(tests?\/|test_|conftest\.py)/.test(path))return '测试';
  if(/(^|\/)(\.semgrep|\.github\/workflows|\.pre-commit|\.gitlab-ci|\.circleci)/.test(path))return '规则或配置';
  if(/\.(md|rst|txt)$/i.test(path))return '文档';
  return '实现或配置';
}
export function mapPatch(project,snapshot,files){
  if(project.pin!==snapshot.rev)throw new Error('业务目录和源码快照不属于同一版。');
  const spans=snapshot.anchors||{},sources=snapshot.code||{},cache=new Map();
  const lines=key=>{
    if(!key||!Object.hasOwn(spans,key)||!Object.hasOwn(sources,key))return null;
    if(!cache.has(key))cache.set(key,sources[key].split('\n'));
    return cache.get(key);
  };
  const items=[];
  for(const file of files){
    const {path,old,next}=file;
    const scope=locationKind(path);
    if(!file.hunks.length){
      items.push({fileIndex:file.fileIndex,hunkIndex:-1,path,scope,hits:[],basis:'unknown',reason:file.reason||'无可核对的文本行，需确认重命名、权限或二进制变化。'});
      continue;
    }
    for(const [hunkIndex,h] of file.hunks.entries()){
      const before=matchSnapshot(lines(old),h.oldStart,h.source);
      const after=matchSnapshot(lines(next),h.newStart,h.target);
      const side=before?'before':after?'after':null;
      const entries=side?spans[before?old:next]:[];
      const changed=before?h.removals:h.insertions;
      // Insertions do not change lines on the old side. Use the surrounding
      // function for navigation, never infer a new step or an output.
      let cursor=before?h.oldStart:h.newStart;
      const adjacency=[];
      if(side&&!changed.length){
        for(const l of h.text.split('\n').slice(1)){
          if(l[0]==='\\')continue;
          if(l.startsWith(before?'+':'-'))adjacency.push(cursor);
          else cursor++;
        }
      }
      const isBetween=(lo,hi)=>changed.some(n=>n>=lo&&n<=hi);
      const direct=entries.filter(e=>isBetween(e.lo,e.hi));
      const nearby=entries.filter(e=>isBetween(e.start,e.end)||adjacency.some(n=>n>e.start&&n<=e.end));
      const basis=direct.length?'statement':nearby.length?'function':'unknown';
      const matches=direct.length?direct:nearby;
      const hits=matches.flatMap(e=>project.chains.filter(c=>c.steps.includes(e.id))
        .map(c=>({chain:c.id,id:e.id,step:c.steps.indexOf(e.id)+1,line:e.line,symbol:e.symbol})));
      const reason=direct.length?'变化行与标注的语句重叠，需核对实际行为。':
        nearby.length?'变化落在同一函数内，尚不能确认具体步骤。':
        !lines(old)&&!lines(next)?'该文件尚未标注业务步骤。':
        !side?'片段无法与固定快照的同位置源码核对，可能来自不同版本。':'源码片段一致，变化行不在已标注的函数内。';
      items.push({fileIndex:file.fileIndex,hunkIndex,path,scope,side,basis,hits,reason,from:h.oldStart,to:h.newStart});
    }
  }
  return {pin:project.pin,items,chains:[...new Set(items.flatMap(h=>h.hits.map(k=>k.chain)))],
    direct:items.filter(t=>t.basis==='statement').length,possible:items.filter(t=>t.basis==='function').length,
    unknown:items.filter(t=>!t.hits.length).length};
}
export function withUntracked(files,names){
  return [...files,...names.map((path,i)=>({path,fileIndex:files.length+i,old:null,next:path,patch:'',
    hunks:[],add:0,delLines:0,reason:'未跟踪文件。仅读取了路径，内容未加载。'}))];
}
// Notes are suggestions from a person, never executable evidence. Recompute
// analysis from the actual patch and import text only for exactly matching IDs.
export function noteBundle(session){
  return {
    format:'invaria-impact-v1',snapshot:session.result.pin,source:session.label,
    sourceHash:session.fingerprint,readAt:session.at,verification:'unverified',
    items:session.result.items.map((t,i)=>({...t,note:session.notes[i]||null})),
    message:'语句和函数定位只提供候选关系。补充说明为人工记录，不属于运行证据。'
  };
}
export function reattachNotes(project,session,record){
  if(record?.format!=='invaria-impact-v1'||record.snapshot!==project.pin||
    record.sourceHash!==session.fingerprint||!Array.isArray(record.items)||
    record.items.length!==session.result.items.length)
    throw new Error('快照或补丁指纹不同，无法套用旧记录。');
  const notes={...session.notes};
  for(const [i,item] of record.items.entries()){
    const original=session.result.items[i];
    if(!item||['fileIndex','hunkIndex','path','from','to'].some(k=>item[k]!==original[k]))
      throw new Error('记录片段位置不一致，导入已取消。');
    if(item.note==null)continue;
    const clean=normalizeImpactNote(project,item.note);
    if(notes[i]&&JSON.stringify(normalizeImpactNote(project,notes[i]))!==JSON.stringify(clean))
      throw new Error('存在不同的本地说明，未覆盖。请先导出当前记录。');
    notes[i]=clean;
  }
  return notes;
}

export const supportTypes=Object.freeze({
  doc:'文档与接口说明',test:'测试与样例',tool:'工具与构建配置',format:'格式整理',other:'其他辅助改动'
});
export const noteTypes=Object.freeze({
  modify:'修改内部行为',add:'新增步骤',remove:'移除步骤',replace:'替换步骤',
  move:'调整顺序',branch:'分支变化',policy:'变更约束'
});

// The absence of "kind" is valid for v1 records. Only keep data fields relevant
// to the selected operation. All identifiers are looked up in the local catalog.
export function normalizeImpactNote(project,value){
  const {chain,id,kind='modify',field='implementation',side='after',target,label}=value||{};
  if(kind==='support'){
    const {category,reason}=value;
    if(typeof category!=='string'||!Object.hasOwn(supportTypes,category)||typeof reason!=='string'||!reason.trim()||reason.length>600)
      throw new Error('请选择辅助改动类型，并注明判断依据。');
    return {kind:'support',category,reason:reason.trim()};
  }
  const current=project.chains.find(c=>c.id===chain);
  if(!current?.steps.includes(id))throw new Error('请选择快照中已有的链路和步骤。');
  const text=(v,max=600)=>{
    if(typeof v!=='string'||!v.trim()||v.length>max)throw new Error('请补全说明，步骤名限 60 字，前后行为各限 600 字。');
    return v.trim();
  };
  if(typeof kind!=='string'||!Object.hasOwn(noteTypes,kind))throw new Error('未知的业务变化类型。');
  const note={chain,id,before:text(value.before),after:text(value.after)};
  if(kind!=='modify')note.kind=kind;
  if(kind==='modify'){
    if(typeof field!=='string'||!Object.hasOwn(fieldTitles,field)||field==='rule')throw new Error('请选择有效的行为属性。');
    if(field!=='implementation')note.field=field;
  }
  if(['modify','policy','branch'].includes(kind)&&value.shared===true)note.shared=true;
  if(kind==='add'||kind==='replace')note.label=text(label,60);
  if(kind==='add'||kind==='move'){
    if(!['before','after'].includes(side))throw new Error('请选择新的执行位置。');
    note.side=side;
  }
  if(kind==='move'){
    if(!current.steps.includes(target)||target===id)throw new Error('请选择同一条链路上的另一个步骤。');
    if(current.steps.indexOf(id)===current.steps.indexOf(target)+(side==='before'?-1:1))throw new Error('执行位置没有变化，请选择其他位置。');
    note.target=target;
  }
  return note;
}
