import {startPanorama,readPanorama,generatePanorama} from './lib/panorama.mjs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join,resolve } from 'node:path';
import { readSQLiteSchema } from './lib/workbench.mjs';
import { randomBytes } from 'node:crypto';
import { normalizeRecipes } from './lib/regression.mjs';
import { runRegressions } from './lib/regression-runner.mjs';
import { evaluateCoverage } from './lib/coverage.mjs';
import { readSaleorPatch } from './lib/working-diff.mjs';
import { checkCartModel } from './lib/cart-model.mjs';
import { checkout, git, inspect, orbit, root, verifySnapshot, withArchive, run, preflight } from './lib/repository.mjs';

let port = Number(process.env.PORT || 4173);
const token = randomBytes(20).toString('hex');
const { revisions } = JSON.parse(readFileSync(join(root,'vendor/orbit-evidence.json')));
const index = JSON.parse(gunzipSync(readFileSync(join(root,'vendor/saleor-index.json.gz'))));
const saleor = join(root,'output/sources/saleor');
const base = revisions.base.commit;
const dbPath=process.env.INVARIA_DB?resolve(process.env.INVARIA_DB):join(root,'vendor/saleor-demo.sqlite');
const workbench=process.env.INVARIA_WORKBENCH_ROOT?resolve(process.env.INVARIA_WORKBENCH_ROOT):undefined;
const dbMode={demo:!process.env.INVARIA_DB,workbench:!!workbench};
const orm=JSON.parse(gunzipSync(readFileSync(join(root,'vendor/saleor-entities.json.gz'))));
const allowedTables=new Set(Object.values(orm.entities).map(e=>e.table));

async function recipeRequest(req) {
  let raw='', size=0;
  for await(const chunk of req){
    size+=chunk.length;
    if(size>16384)throw new Error('回归数据过大。');
    raw+=chunk.toString('utf8');
  }
  if(!raw)return [];
  try{return normalizeRecipes(JSON.parse(raw).cases);}
  catch{throw new Error('回归条件无效。');}
}
const server = createServer(async (req,res) => {
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
  res.setHeader('Cache-Control','no-store');
  const send = (code,data,type = 'application/json; charset=utf-8') => {
    res.writeHead(code,{'Content-Type':type});
    res.end(typeof data === 'object' ? JSON.stringify(data) : data);
  };
  if (!['127.0.0.1:'+port,'localhost:'+port].includes(req.headers.host)) return send(403,{ error:'无效的本地地址' });
  try {
    const url = new URL(req.url,'http://' + req.headers.host);
    if (req.method === 'GET' && url.pathname === '/') return send(200,startPanorama(token),'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname.startsWith('/panorama/')) {
      const page=readPanorama(url.pathname.slice(10),token);
      return page?send(200,page,'text/html; charset=utf-8'):send(404,{error:'全景会话已过期'});
    }
    if (req.method === 'GET' && url.pathname === '/index.html') {
      const page = readFileSync(join(root,'index.html'),'utf8').replace('content="offline"', 'content="' + token + '"');
      return send(200,page,'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && ['/atlas.html','/examples/pocket-library/index.html'].includes(url.pathname)) {
      return send(200,readFileSync(join(root,url.pathname.slice(1)),'utf8'),'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') return send(204,'');
    if (req.method !== 'POST' || req.headers['x-invaria'] !== token ||
        req.headers.origin !== 'http://' + req.headers.host) return send(403,{ error:'请刷新本地页面再试' });
    if(url.pathname==='/api/panorama')return await generatePanorama(req,send);
    const id = url.searchParams.get('id');
    if(url.pathname==='/api/database')return send(200,dbMode);
    if(url.pathname==='/api/table'){
      if(!allowedTables.has(id))return send(400,{error:'仅能核对当前仓库已收录的实体表。'});
      if(!existsSync(dbPath))return send(424,{error:'未找到本地 SQLite 文件，请检查启动配置。'});
      try{return send(200,{...await readSQLiteSchema(dbPath,id,workbench),...dbMode});}
      catch{return send(422,{error:'无法读取这张表的结构。请检查表名、SQLite 文件及 Workbench 的读取权限。'});}
    }
    let recipes=[];
    if(['/api/regressions','/api/preflight'].includes(url.pathname)){
      try{recipes=await recipeRequest(req);}
      catch(e){return send(400,{error:e.message});}
    }
    if (url.pathname === '/api/regressions'){
      if(!recipes.length||!(Object.hasOwn(revisions,id)||['work','partial'].includes(id)))return send(400,{error:'缺少条件或版本。'});
      const fingerprint=url.searchParams.get('fingerprint'),commit=url.searchParams.get('commit');
      if(!/^[a-f0-9]{64}$/.test(fingerprint)||!/^[a-f0-9]{40}$/.test(commit))return send(409,{error:'需要当前提交和源码指纹。'});
      try{return send(200,runRegressions(id,recipes,{fingerprint,commit}));}
      catch(error){return send(409,{error:String(error.message).slice(0,180)});}
    }
    if (url.pathname === '/api/coverage' && id==='ord02') return send(200,evaluateCoverage());
    if (url.pathname === '/api/preflight' && Object.hasOwn(revisions,id)) {
      const check=preflight(base,revisions[id].commit);
      if (check.ok&&!check.log.includes(revisions[id].fingerprint)) throw new Error('预检指纹不匹配');
      if(recipes.length){
        const extra=runRegressions(id,recipes);
        check.regressions=extra;
        check.ok=check.ok&&extra.ok;
        check.code=check.ok?0:1;
        check.log+='\n'+(extra.ok?'PASS ':'BLOCKED ')+'回归条件 '+extra.rows.filter(row=>row.ok).length+'/'+extra.rows.length+' · SQLite';
        check.at=extra.at;
      }
      return send(200,check);
    }
    if (url.pathname === '/api/verify') {
      if (id === 'work') {
        const current = inspect(orbit,base);
        if (url.searchParams.get('fingerprint') !== current.fingerprint) return send(409,{ error:'工作区已变化，请先重新读取工作区' });
        // Only explicitly requested local shop code can run here. No uploaded file is executed.
        if (current.policyChanges.length) return send(409,{error:'验收标准已变更，请先审查检查器与规约差异'});
        return send(200,verifySnapshot(orbit,current,base));
      }
      if (!Object.hasOwn(revisions,id)) return send(400,{error:'未知候选版本'});
      const report = withArchive(dir => {
        const rev = revisions[id];
        checkout(dir,rev.commit);
        return verifySnapshot(dir,rev,base);
      });
      return send(200,report);
    }
    if (url.pathname === '/api/saleor-diff' && id==='tracked') {
      if(!existsSync(join(saleor,'.git')))return send(424,{error:'本地缺少 Saleor 仓库。也可以直接导入文本补丁。'});
      try{return send(200,readSaleorPatch(index.rev));}
      catch{return send(422,{error:'无法读取该版本的完整差异。请核对本地克隆，较大补丁可按目录拆分后导入。'});}
    }
    if (url.pathname === '/api/workspace') return send(200,inspect(orbit,base));
    if (url.pathname === '/api/cart-model' && ['Snapshot','Rematch'].includes(id)) {
      if(!existsSync(process.env.TLA2TOOLS||join(root,'output/sources/tla2tools.jar')))
        return send(424,{error:'需要 Java 和固定版本的 tla2tools.jar。仍可查看保存的原始记录。'});
      return send(200,checkCartModel(id));
    }
    if (url.pathname === '/api/model' && ['Atomic','Stale'].includes(id)) {
      if (!existsSync(process.env.TLA2TOOLS || join(root,'output/sources/tla2tools.jar')))
        return send(424,{error:'需要 Java 和固定版本的 tla2tools.jar，仍可查看随附的原始记录。'});
      return send(200,withArchive(dir => {
        checkout(dir,base);
        const jar = process.env.TLA2TOOLS;
        try {
          process.env.TLA2TOOLS ||= join(root,'output/sources/tla2tools.jar');
          return run(dir,'checks/model.mjs',[id]);
        } finally {
          if (jar) process.env.TLA2TOOLS=jar;
          else delete process.env.TLA2TOOLS;
        }
      }));
    }
    if (url.pathname === '/api/source' && /^\d+$/.test(id)) {
      const path = index.files[Number(id)];
      if (!path || !/\.(py|md|toml|yml|yaml|json|js|txt|graphql|html|sh|cfg|ini|css|ts)$/.test(path))
        return send(404,{error:'该文件不提供本地文本预览'});
      return send(200,{ source: git(saleor,'show',index.rev + ':' + path) });
    }
    return send(404,{error:'路径不存在'});
  } catch (error) {
    console.warn(error.message);
    return send(500,{ error: req.url.startsWith('/api/source') ? '本地未找到此快照的全文，请打开固定版本的 GitHub 源文件。' :
      '检查没有完整运行，已保留阻塞状态。' + String(error.message).slice(0,200) });
  }
});
server.on('error',error=>{
  if(error.code==='EADDRINUSE'&&!process.env.PORT&&port<4180) {
    server.listen(++port,'127.0.0.1');
    return;
  }
  console.error('Invaria · '+error.message);
  process.exitCode=1;
});
server.on('listening',()=>{
  port=server.address().port;
  const address='http://127.0.0.1:'+port;
  console.log('Invaria · '+address);
  if(process.argv.includes('--open')&&process.platform==='win32') {
    const browser=spawn('explorer.exe',[address],{windowsHide:true,stdio:'ignore'});
    browser.on('error',()=>console.log('Open '+address+' in a browser.'));
    browser.unref();
  }
});
server.listen(port,'127.0.0.1');
