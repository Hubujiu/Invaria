import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atlasRoot, atlasCatalog, expandReading, readDocument } from '../lib/atlas.mjs';
export const readReader = file => readFileSync(join(atlasRoot,file),'utf8').replaceAll('\r\n','\n');

// Bundled questions may point to discontinuous lines in several files. Only
// hydrate reviewed references, never derive recommendations from a score.
export function questionFor(graph, q) {
  if (Object.hasOwn(graph,'reading')) return expandReading(graph,graph.reading);
  if (!q) return null;
  if (q.pin!==graph.pin || !Array.isArray(q.required)) throw new Error('Invalid key excerpt in '+graph.id);
  const required=q.required.map(({ref,lines})=>lines==null?{ref}:{ref,lines});
  const view=expandReading(graph,{question:q.question,answer:q.answer,required,...(q.note?{note:q.note}:{})});
  if(Object.hasOwn(q,'first')) {
    const remaining=new Map(view.required.map(item=>[item.ref,item]));
    if(!Array.isArray(q.first) || !q.first.length || q.first.length!==new Set(q.first).size ||
       !q.first.every(id=>remaining.has(id))) throw new Error('Invalid key excerpt priority in '+graph.id);
    const initial=q.first.map(id=>remaining.get(id));
    for(const id of q.first) remaining.delete(id);
    view.required=[...initial,...remaining.values()];
    view.startCount=initial.length;
  }
  return view;
}

// Optional companion model. The reader and custom reports need no TLC output.
export async function readerAssets({graphs, withFormal=true, standalone=false}={}) {
  const data={atlas:graphs??atlasCatalog(),standalone};
  const file=join(atlasRoot,'docs/atlas/questions.json');
  const questions=!graphs&&existsSync(file)?readDocument(file):{};
  for(const graph of data.atlas) {
    graph.question=questionFor(graph, Object.hasOwn(questions,graph.id)?questions[graph.id]:null);
  }
  const js=[readReader('ui/atlas.js')], css=[readReader('ui/atlas.css')];
  if (withFormal && ['model.mjs','view.js','view.css'].every(name=>existsSync(join(atlasRoot,'formal',name)))) {
    const { buildFormal }=await import('../formal/model.mjs');
    data.formal=buildFormal();
    js.push(readReader('formal/view.js'));
    css.push(readReader('formal/view.css'));
  }
  return {data,js:js.join('\n'),css:css.join('\n')};
}
