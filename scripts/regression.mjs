import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from '../lib/repository.mjs';
import { readRecipeFile } from '../lib/regression.mjs';
import { runRegressions } from '../lib/regression-runner.mjs';

try{
  const [id='fixed',file=join(root,'examples/quality-policy.json')]=process.argv.slice(2);
  const cases=readRecipeFile(JSON.parse(readFileSync(file,'utf8')));
  const report=runRegressions(id,cases);
  console.log(JSON.stringify({...report,cases},null,2));
  process.exitCode=report.ok?0:1;
}catch(error){
  console.error(error.message);
  process.exitCode=2;
}
