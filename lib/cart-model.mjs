import { join,resolve } from 'node:path';
import { copyFileSync,mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { root,sha } from './repository.mjs';

const pinned = '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88';

export function checkCartModel(config) {
  if(!['Snapshot','Rematch'].includes(config))throw new Error('Unknown model setting');
  const jar=resolve(process.env.TLA2TOOLS||join(root,'output/sources/tla2tools.jar'));
  if(sha(readFileSync(jar))!==pinned)throw new Error('Expected TLC 1.7.4');
  const dir=mkdtempSync(join(tmpdir(),'invaria-cart-'));
  try{
    const inputs={},sources={};
    for(const file of ['CartLines.tla',config+'.cfg']) {
      copyFileSync(join(root,'model',file),join(dir,file));
      const bytes=readFileSync(join(dir,file));
      inputs[file]=sha(bytes);sources[file]=bytes.toString('utf8');
    }
    const r=spawnSync('java',['-Xms32m','-Xmx256m','-XX:+UseParallelGC','-cp',jar,'tlc2.TLC',
      '-workers','1','-seed','7','-config',config+'.cfg','CartLines.tla'],
      {cwd:dir,encoding:'utf8',windowsHide:true,timeout:30000});
    const log=((r.stdout||'')+(r.stderr||'')).replaceAll(dir,'<model>').replaceAll(jar,'<TLC>')
      .replaceAll(tmpdir(),'<tmp>').replaceAll(process.env.USERPROFILE||'<none>','<home>').replaceAll('\r\n','\n');
    const failed=r.status!==0&&log.includes('Invariant OneLine is violated');
    const passed=r.status===0&&log.includes('No error has been found');
    const counts=log.match(/(\d+) states generated, (\d+) distinct states found/);
    if(!counts||(!failed&&!passed))throw new Error(log.slice(-780)||r.error?.message||'TLC did not complete');
    const trace=log.split(/^State \d+: /m).slice(1).map(state=>{
      const action=state.match(/last = <<"(\w+)", "([AB])">>/);
      return {action:action?.[1]||'initial',client:action?.[2]||'',
        lines:Number(state.match(/lines = (\d+)/)?.[1]),units:Number(state.match(/units = (\d+)/)?.[1])};
    });
    if(failed&&(trace.length!==5||trace.at(-1).lines!==2||trace.at(-1).units!==4||
      trace.slice(1).some(t=>!t.client)))throw new Error('Unrecognized counterexample\n'+log.slice(-1300));
    return {config,inputs,sources,at:new Date().toISOString(),status:failed?'fail':'pass',code:r.status,
      generated:+counts[1],distinct:+counts[2],trace,jar:pinned,log};
  } finally {rmSync(dir,{force:true,recursive:true,maxRetries:3});}
}
