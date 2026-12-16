import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from '../lib/repository.mjs';
import { evaluateCoverage } from '../lib/coverage.mjs';
const data=evaluateCoverage();
if(process.argv.includes('--write'))writeFileSync(join(root,'vendor/coverage.json'),JSON.stringify(data));
if(process.argv.includes('--json'))console.log(JSON.stringify(data));
else for(const {branch,rows,evidence:r} of Object.values(data.snapshots)) {
  console.log(branch,r.commit.slice(0,7),r.ok?'PASS':'BLOCKED',r.results.filter(item=>item.status==='pass').length+'/6');
  for(const row of rows)console.log('  qty',row.qty,row.balances.join(' → '),row.correct?'OK':'WRONG BALANCE');
}
