// Included only for large single-project reports. Data segments are inert and offline.
async function atlasSegments() {
  class AtlasSegmentError extends Error {
    name='AtlasSegmentError';
  }
  class NeedPart extends Error {}
  const fail=id=>new AtlasSegmentError('无法读取数据分段 '+id+'。请核对 HTML 是否完整，或重新生成报告。');
  if (typeof DecompressionStream!=='function') {
    throw new AtlasSegmentError('当前浏览器不支持离线解压。请用支持 DecompressionStream 的浏览器打开大图。');
  }
  const ready=new Map(), pending=new Map();
  async function decode(id) {
    const tag=document.getElementById(id);
    if (tag?.type!=='application/json') throw fail(id);
    const text=tag.textContent;
    let value;
    try {
      const bytes=Uint8Array.fromBase64?Uint8Array.fromBase64(text):Uint8Array.from(atob(text),c=>c.charCodeAt(0));
      const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      value=await new Response(stream).json();
    } catch (error) {
      if (error instanceof SyntaxError||error instanceof TypeError||error instanceof DOMException) throw fail(id);
      throw error;
    }
    ready.set(id,value);
    return value;
  }
  function load(id) {
    if (ready.has(id)) return Promise.resolve(ready.get(id));
    if (!pending.has(id)) pending.set(id,decode(id).finally(()=>pending.delete(id)));
    return pending.get(id);
  }
  function read(id) {
    if (!ready.has(id)) throw new NeedPart(id);
    return ready.get(id);
  }

  const plan=await load('payload');
  if (plan?.schema!=='invaria-segments/1'||plan.root?.schema!=='invaria-analysis/1'||
      plan.index?.length!==plan.root.functions.length||plan.links?.length!==plan.index.length) throw fail('payload');
  const {root:data,columns,index,files,lines}=plan;
  const number=new WeakMap(), properties=new Map();
  // Reuse field descriptors across functions. A field absent from the analysis stays absent.
  const descriptors=columns.map(name=>({enumerable:true,get() {
    const [id,offset]=index[number.get(this)];
    const row=read(id)?.[offset];
    if (!row||!Object.hasOwn(row,name)) throw fail(id);
    return row[name];
  }}));
  data.functions.forEach((f,i)=>{
    number.set(f,i);
    const mask=index[i][2];
    if (!properties.has(mask)) {
      const fields=Object.create(null);
      columns.forEach((name,j)=>{if (mask & (1<<j)) fields[name]=descriptors[j];});
      properties.set(mask,fields);
    }
    Object.defineProperties(f,properties.get(mask));
  });
  for (const [field,paths] of Object.entries(files)) {
    for (const [file,id] of Object.entries(paths)) {
      Object.defineProperty(data[field],file,{enumerable:true,get() {
        const excerpt=read(id);
        if (!excerpt||!Object.hasOwn(excerpt,file)) throw fail(id);
        return excerpt[file];
      }});
    }
  }
  const sourceBlock=file=>files.excerpts&&Object.hasOwn(files.excerpts,file)?files.excerpts[file]:null;
  async function source(file) {
    const id=sourceBlock(file);
    if (!id) throw fail('excerpts');
    await load(id);
    return data.excerpts[file];
  }
  async function render(draw,isCurrent,{target,search}) {
    const first=[];
    if (search) first.push('searchTerms');
    if (target) {
      first.push(index[number.get(target)][0]);
      const id=sourceBlock(target.file);
      if (id) first.push(id);
    }
    if (first.length) await Promise.all(first.map(load));
    // Only synchronous drawing can discover additional dependencies, such as a
    // caller's location. Never retry unrelated errors or mount an obsolete route.
    while (isCurrent()) {
      try {
        draw();
        return true;
      } catch (error) {
        if (!(error instanceof NeedPart)) throw error;
        await load(error.message);
      }
    }
    return false;
  }
  return {
    data,render,source,
    hasLine:(file,line)=>Object.hasOwn(lines,file)&&lines[file].some(([start,end])=>start<=line&&line<=end),
    searchTerms:f=>read('searchTerms')[number.get(f)],
    dangling:f=>index[number.get(f)][3],
    links:f=>plan.links[number.get(f)].map(([to,i])=>({
      from:f,to:data.functions[to],get call(){return f.calls[i];}
    }))
  };
}
