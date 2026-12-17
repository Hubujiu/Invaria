// Shared by the standalone reader and the full project. No repository state.
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
})[c]);
const icon = (name,size = 17,extra = '') => {
  if (!ICONS[name]) console.warn('Missing icon',name);
  return `<svg aria-hidden="true" class="ic ${extra}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ''}</svg>`;
};
const btn = (a,html,cls='',title='',attrs='') => `<button type="button" class="${cls}" data-act="${esc(a)}" ${title ? 'title="'+esc(title)+'" aria-label="'+esc(title)+'"' : ''} ${attrs}>${html}</button>`;
const ib = (a,i,title,cls='',size=17) => btn(a,icon(i,size),'icon-btn '+cls,title);
const tile = (i,c='purple',size=21) => `<span class="tile ${c}">${icon(i,size)}</span>`;
const tag = (t,c='neutral',i='') => `<span class="tag ${c}">${i ? icon(i,14) : ''}${t}</span>`;
const dot = c => `<span class="dot ${c}"></span>`;
const kbd = t => `<kbd>${t}</kbd>`;
const format = n => Number(n).toLocaleString('en-US');
const when = time => new Date(time).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const filename = name => name.split('/').at(-1);
const short = hash => hash?.slice(0,7) || '—';
function highlight(line) {
  const pattern=/(\/\/.*$|#.*$|--\s+.*$|'[^'\n]*'|"[^"\n]*"|\x60[^\x60\n]*\x60|\b(?:const|let|var|export|function|class|import|from|async|await|return|if|else|for|of|in|try|except|catch|def|raise|throw|new|true|false|True|False|None|void|undefined|null|with|as|not|and|or|INSERT|SELECT|WHERE|UPDATE|INTO|SET|VALUES|BEGIN|COMMIT|IF|THEN|UNCHANGED|EXTENDS|INVARIANT|ELSE)\b|\b\d+\b)/g;
  let last=0, html='';
  for(const match of line.matchAll(pattern)) {
    const word=match[0];
    const type=/^(\/\/|#|--)/.test(word)?'comment':/^["'\x60]/.test(word)?'str':/^\d/.test(word)?'num':'key';
    html+=esc(line.slice(last,match.index))+'<span class="syntax-'+type+'">'+esc(word)+'</span>';
    last=match.index+word.length;
  }
  return html+esc(line.slice(last));
}
function toast(message,i='check') {
  const node=$('#toast');
  node.innerHTML=icon(i,17)+esc(message);
  node.classList.add('visible');
  clearTimeout(toast.timer);
  toast.timer=setTimeout(()=>node.classList.remove('visible'),3000);
}
function download(name, data, type = 'application/json') {
  const blob=new Blob([typeof data==='string'?data:JSON.stringify(data,null,2)],{type});
  const a=document.createElement('a');
  a.href=URL.createObjectURL(blob); a.download=name; a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1200);
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const area=document.createElement('textarea'); area.value=text;
    document.body.append(area);area.select();
    const ok=document.execCommand('copy');area.remove();
    if(!ok) return toast('请手动选择内容复制','info');
  }
  toast('已复制到剪贴板');
}
