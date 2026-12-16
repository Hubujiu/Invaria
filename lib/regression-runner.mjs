import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkout,inspect,orbit,root,run,sha,withArchive } from './repository.mjs';
import { normalizeRecipes,validRecipeReport } from './regression.mjs';

const worker=join(root,'scripts/regression-worker.mjs');
const {revisions}=JSON.parse(readFileSync(join(root,'vendor/orbit-evidence.json')));
const broken=JSON.parse(readFileSync(join(root,'vendor/coverage.json'))).snapshots.broken;
const hashEngine=()=>sha([worker,join(root,'lib/regression.mjs')].map(f=>readFileSync(f,'utf8').replaceAll('\r\n','\n')).join('\n'));
export const regressionEngine=hashEngine();

export function runRegressions(id,recipes,expected={}){
  const cases=normalizeRecipes(recipes);
  if(!cases.length)throw new Error('回归条件为空。');
  if(hashEngine()!==regressionEngine)throw new Error('检查器已经变化，请重新构建并重启本地服务。');
  const version=id==='partial'?broken.evidence:Object.hasOwn(revisions,id)?revisions[id]:null;
  if(!version&&id!=='work')throw new Error('未知候选版本。');
  function execute(dir){
    if(version)checkout(dir,version.commit);
    const start=inspect(dir,revisions.base.commit);
    if(version&&version.fingerprint!==start.fingerprint)throw new Error('仓库内容和版本指纹不一致。');
    if(!version&&start.policyChanges.length)throw new Error('工作区的验收标准已变化，需先审查规则差异。');
    if((expected.fingerprint&&start.fingerprint!==expected.fingerprint)||(expected.commit&&start.commit!==expected.commit))
      throw new Error('仓库版本已经变化，请重新读取。');
    const argument=Buffer.from(JSON.stringify(cases)).toString('base64url');
    const output=run(dir,worker,[argument]);
    const end=inspect(dir,revisions.base.commit);
    const report={...output,id,commit:end.commit,fingerprint:end.fingerprint,engine:'Node.js · SQLite',
      engineHash:regressionEngine,at:new Date().toISOString()};
    if(!validRecipeReport(report,start,cases,regressionEngine)||report.ok!==(report.exitCode===0)||hashEngine()!==regressionEngine)
      throw new Error('执行期间仓库或条件发生变化，结果已作废。');
    return report;
  }
  return version?withArchive(execute):execute(orbit);
}
