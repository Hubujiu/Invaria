// Pure static export. Uses either checked-in excerpts or a graph paired with
// a git checkout. Does not load the commerce app, analysis engines or a DB.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, join, dirname, extname } from 'node:path';
import { atlasRoot, readDocument, extractAtlas, hydrateAtlas } from '../lib/atlas.mjs';
import { readerAssets, readReader as read } from './reader-assets.mjs';

const usage='node scripts/build-atlas.mjs [destination.html] [--no-formal] [--graph graph.flow.json --repo /checkout [--index /scan-dir]]... [--links links.json]';
const b64 = file => readFileSync(join(atlasRoot,file)).toString('base64');
// Escape every opening tag and special line terminator in data from untrusted repositories.
const json = value => JSON.stringify(value).replaceAll('<','\\u003c').replaceAll('>','\\u003e')
  .replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029');

async function build() {
  const args=process.argv.slice(2);
  if (args.includes('--help')) return console.log(usage);
  let dest=null, withFormal=true, links;
  const graphs=[];
  while (args.length) {
    const arg=args.shift();
    if (arg==='--no-formal') withFormal=false;
    else if (arg==='--links') {
      if(links || !args.length || args[0].startsWith('--'))throw new Error(usage);
      links=args.shift();
    }
    else if (arg==='--graph') {
      if (args.length<3 || args[1]!=='--repo') throw new Error(usage);
      const graph=readDocument(args.shift());
      args.shift();
      const repo=args.shift();
      let manifest;
      if(args[0]==='--index'){
        args.shift();
        if(!args.length || args[0].startsWith('--')) throw new Error(usage);
        manifest=args.shift();
      }
      const snap=extractAtlas(graph,repo,manifest);
      if(graphs.some(g=>g.id===graph.id))throw new Error('Duplicate graph key: '+graph.id);
      graphs.push(hydrateAtlas(graph,snap));
    } else if (!dest && !arg.startsWith('-')) dest=resolve(arg);
    else throw new Error(usage);
  }
  dest ??= join(atlasRoot,'output','Invaria-reader.html');
  if(links && graphs.length<2)throw new Error('--links requires at least two --graph inputs.');
  if (extname(dest)!=='.html' || [join(atlasRoot,'index.html'),join(atlasRoot,'ui/index.html')].includes(dest)) throw new Error('Choose an HTML destination other than the main index or template.');
  const reader=await readerAssets({standalone:true,graphs:graphs.length?graphs:undefined,withFormal:withFormal&&!graphs.length});
  if(links) {
    const { atlasLinks }=await import('../lib/atlas-links.mjs');
    reader.data.comparisons=atlasLinks(graphs,readDocument(links));
    reader.js+='\n'+read('ui/atlas-links.js');
    reader.css+='\n'+read('ui/atlas-links.css');
  }
  if (!reader.data.atlas.length) throw new Error('Supply at least one graph.');
  const styles=read('ui/base.css')+'\n'+reader.css;
  const js=read('ui/primitives.js')+'\n'+reader.js+'\n'+read('ui/atlas-init.js');
  const icons=JSON.parse(read('vendor/icons.json'));
  const logo=read('ui/mark.svg');
  const licenses=['LUCIDE','INTER','NOTO'].map(name=>read('vendor/'+name+'-LICENSE')).join('\n\n');
  const html=read('ui/index.html')
    .replace('INITIAL_SCREEN','atlas')
    .replace('Invaria · 项目全景','Invaria · 仓库阅读')
    .replace('/* STYLES */',()=>styles.replace('INTER_FONT',b64('vendor/inter.woff2')).replace('NOTO_FONT',b64('vendor/noto-sc.woff2')))
    .replace('MARK_ICON',()=>encodeURIComponent(logo))
    .replace('/* APP */',()=>js)
    .replace('/* DATA */',()=>`const DATA=${json(reader.data)};
const ICONS=${json(icons)};
const MARK=${json(logo)};
const LICENSES=${json(licenses)};`);
  mkdirSync(dirname(dest),{recursive:true});
  writeFileSync(dest,html);
  console.log('Built',dest,'·',reader.data.atlas.length,'graphs ·',Math.ceil(Buffer.byteLength(html)/1024),'KiB');
}
try {await build();} catch(error) {console.error('Reader:',error.message);process.exitCode=1;}
