import { readFileSync, writeFileSync } from 'node:fs';
import { readerAssets } from './reader-assets.mjs';
import { buildLens } from '../model/lens.mjs';
import { project, enrichReviews } from '../model/saleor.mjs';
import { regressionEngine } from '../lib/regression-runner.mjs';
import { analyzeReview } from '../lib/chains.mjs';
import { extendSnapshot } from './domain-data.mjs';
import { gunzipSync,gzipSync } from 'node:zlib';
import { join, resolve } from 'node:path';
import { root, sha } from '../lib/repository.mjs';

const read = name => readFileSync(join(root,name),'utf8').replaceAll('\r\n','\n');
const stockFirst=process.argv[2]==='--stock';
if(process.argv.length>(stockFirst?4:2))throw new Error('Usage: node scripts/build.mjs [--stock [Invaria.html]]');
const destination=stockFirst?resolve(process.argv[3]||'Invaria.html'):join(root,'index.html');
if(stockFirst&&destination===join(root,'index.html'))throw new Error('Keep index.html as the project overview.');
const b64 = name => readFileSync(join(root,name)).toString('base64');
const data = JSON.parse(read('vendor/orbit-evidence.json'));
for (const model of Object.values(data.models)) {
  for (const [file,hash] of Object.entries(model.inputs)) {
    if (sha(data.revisions.base.sources['spec/'+file])!==hash) throw new Error('Model inputs differ from main: '+file);
  }
}
const reader=await readerAssets();
Object.assign(data,reader.data);
data.regressionEngine=regressionEngine;
data.defaultRecipes=JSON.parse(read('examples/quality-policy.json')).cases;
data.coverage = JSON.parse(read('vendor/coverage.json'));
data.saleorCase = JSON.parse(read('vendor/saleor-case.json'));
data.project = project;
data.fieldExample=read('examples/product-name.diff');
data.changes = enrichReviews(JSON.parse(read('vendor/saleor-changes.json')));
data.cartModel = JSON.parse(read('vendor/cart-model.json'));
const snapshot=JSON.parse(gunzipSync(readFileSync(join(root,'vendor/saleor-index.json.gz'))));
const supplement=extendSnapshot(snapshot,data);
data.lens=buildLens(data,snapshot,supplement);
if(snapshot.rev!==project.pin)throw new Error('Snapshot mismatch');
for(const step of Object.values(project.steps)) {
  if(step.historical)continue;
  const anchors=[[step.file,step.line,step.match],...(step.extraSource||[]).map(([f,l,m])=>['saleor/'+f+'.py',l,m])];
  for(const [file,line,match] of anchors){
    if(!match||!snapshot.code[file]?.split('\n')[line-1]?.includes(match))throw new Error('Stale citation '+file+'#L'+line);
  }
}
for(const branches of Object.values(project.walks))for(const walk of Object.values(branches)){
  for(const [,file,line,match] of walk)if(!snapshot.code[file]?.split('\n')[line-1]?.includes(match))
    throw new Error('Stale branch anchor '+file+'#L'+line);
}
for(const run of Object.values(data.cartModel))for(const [file,hash] of Object.entries(run.inputs)){
  if(sha(readFileSync(join(root,'model',file)))!==hash)throw new Error('Outdated TLC evidence for '+file);
}
for(const review of data.changes) {
  const {impacts}=analyzeReview(project,review,review.record.files);
  if(!impacts.find(i=>i.chain===review.primary)?.affected.includes(review.focus))throw new Error('Unmapped review '+review.id);
}
const json = value => JSON.stringify(value).replaceAll('<','\\u003c').replaceAll('>','\\u003e');
const licenses = ['LUCIDE','INTER','NOTO','SALEOR'].map(name => read('vendor/'+name+'-LICENSE')).join('\n\n');
const icons = read('vendor/icons.json');

// The offline build executes the exact same pure functions as the CLI.
// No runtime eval, CDN, package manager, or file:// fetch is needed.
function offlineSuite(rev) {
  const files = ['src/inventory/memory','src/inventory/reserve','src/inventory/index',
    'src/payments/authorize','src/orders/checkout','src/orders/cancel','src/shop','checks/scenarios'];
  const body = files.map(file => rev.sources[file+'.mjs']
    .replace(/^import .*?;$/gm,'').replace(/^export /gm,'')).join('\n');
  return `async (sources, rules, cases) => {
${body}
  if(cases)return executeRecipes(cases,createShop,memoryStock);
  return verify(initial => {
    const shared = memoryStock(initial);
    return {clients:[shared,shared],close(){}};
  },sources,rules);
}`;
}
const runners = Object.entries(data.revisions).map(([id,r]) => id + ': ' + offlineSuite(r)).join(',\n');
const styles = ['base','review','inspector','pages','dialogs','change','coverage','routes','responsive','panorama','compare','importer','adaptive','domain','business','lens','references','inventory-lanes','virtual','lens-a','lens-b','lens-c'].map(name => read('ui/'+name+'.css')).join('\n');
const js = ['chains','impact','projection','regression','associations','handoff','domain-impact','workbench','schema-compare','flow-graph'].map(k=>read('lib/'+k+'.mjs').split('// Node-only bridge')[0].replace(/^import .*?;$/gm,'').replace(/^export /gm,'')).join('\n')+'\n'+['primitives','core','shell','graph','inspector','pages','saleor','routes','change','coverage','dialogs','evidence','guide','panorama','compare','trace','associations','importer','orbit-delta','regressions','domain','entities','database','quality','linked-impact','business','branch-details','methods','explore','lens','references','inspector-nav','inventory-lanes','virtual','lens-a','lens-b','lens-c'].map(name => read('ui/'+name+'.js')).join('\n')+'\n'+reader.js+'\n'+read('ui/events.js');
const logo = read('ui/mark.svg');
const compressed=gzipSync(JSON.stringify(supplement),{level:9});
compressed[9]=255; // RFC 1952 OS unspecified, identical headers on Windows and Linux.
const app = read('ui/index.html')
  .replace('INITIAL_SCREEN',stockFirst?'stock':'overview')
  .replace('/* STYLES */',()=>(styles+'\n'+reader.css).replace('INTER_FONT',b64('vendor/inter.woff2')).replace('NOTO_FONT',b64('vendor/noto-sc.woff2')))
  .replace('MARK_ICON',()=>encodeURIComponent(logo))
  .replace('/* DATA */',()=>`const DATA=${json(data)};
const ICONS=${icons};
const MARK=${json(logo)};
const LICENSES=${json(licenses)};
const ARCHIVE="${b64('vendor/saleor-index.json.gz')}";
const SUPPLEMENT="${compressed.toString('base64')}";
const OFFLINE={${runners}};`)
  .replace('/* APP */',()=>js);
writeFileSync(destination,app);
console.log('Built',destination,'·', (Buffer.byteLength(app)/1024).toFixed(0), 'KiB');
