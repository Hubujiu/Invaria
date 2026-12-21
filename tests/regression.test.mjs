import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { checkout,inspect,root,withArchive } from '../lib/repository.mjs';
import { regressionEngine,runRegressions } from '../lib/regression-runner.mjs';
import { readRecipeFile,normalizeRecipes,recipeOracle,executeRecipes,validRecipeReport,regressionFile } from '../lib/regression.mjs';

const cases=readRecipeFile(JSON.parse(readFileSync(join(root,'examples/quality-policy.json'))));
test('handoff accepts only bounded inputs, no imported program, pass state, duplicate or impossible cancellation',()=>{
  const file=regressionFile(cases);
  file.ok=true;file.cases[0].execute='not used';
  assert.deepEqual(readRecipeFile(file),cases);
  assert.throws(()=>readRecipeFile({...file,repository:'other'}));
  assert.throws(()=>normalizeRecipes(Array(41).fill(cases[0])));
  assert.throws(()=>normalizeRecipes([cases[0],cases[0]]));
  for(const field of [{scenario:'constructor'},{qty:0},{qty:'1'},{qty:1.5},{stock:1000},{stock:1},{stock:-1}])
    assert.throws(()=>normalizeRecipes([{...cases[0],...field}]));
});
test('regression observations check balances, payment, quantities and idempotence under a range of inputs',async()=>{
  // Load the pinned modules synchronously before withArchive removes its temporary clone.
  const {createShop,memoryStock}=withArchive(dir=>{
    const {base}=JSON.parse(readFileSync(join(root,'vendor/orbit-evidence.json'))).revisions;
    checkout(dir,base.commit);
    assert.equal(inspect(dir,base.commit).fingerprint,base.fingerprint);
    const load=createRequire(join(dir,'package.json'));
    return {createShop:load('./src/shop.mjs').createShop,memoryStock:load('./src/inventory/memory.mjs').memoryStock};
  });
  const inputs=[];
  for(const stock of [0,1,2,3,5,8,999])for(const qty of [1,2,3,5,999]){
    for(const {scenario} of cases){
      if(scenario==='cancel'&&stock<qty)continue;
      inputs.push({scenario,stock,qty});
    }
  }
  while(inputs.length){
    const report=await executeRecipes(inputs.splice(0,40),createShop,memoryStock);
    assert.ok(report.ok);
  }
  assert.deepEqual(recipeOracle(cases[0]).balances,[3,1,3,3]);
  assert.deepEqual(recipeOracle(cases[3]).outputs,['pending / ready','out_of_stock / blocked']);
});
test('the same data catches partial release, oversell and unauthorized payment on three different commits',()=>{
  const broken=runRegressions('partial',cases);
  assert.equal(broken.ok,false);
  assert.deepEqual(broken.rows[0].actual.balances,[3,1,2,2]);
  const risk=runRegressions('risk',cases);
  assert.equal(risk.rows[3].actual.held,4);
  assert.equal(risk.rows[3].ok,false);
  const payment=runRegressions('payment',cases);
  assert.equal(payment.rows[1].ok,false);
  const fixed=runRegressions('fixed',cases);
  assert.equal(fixed.ok,true);
  assert.equal(fixed.exitCode,0);
  assert.ok(validRecipeReport(fixed,fixed,cases,regressionEngine));
  assert.ok(!validRecipeReport(fixed,risk,cases,regressionEngine));
  assert.ok(!validRecipeReport(fixed,fixed,cases,'another checker'));
  assert.ok(!validRecipeReport(fixed,fixed,cases.toReversed(),regressionEngine));
  assert.ok(!validRecipeReport({...broken,ok:true},broken,cases,regressionEngine));
  fixed.rows[0].actual.balances[2]=2;
  assert.ok(!validRecipeReport(fixed,fixed,cases,regressionEngine));
  assert.throws(()=>runRegressions('fixed',cases,{fingerprint:'stale'}),/重新读取/);
  assert.throws(()=>runRegressions('unknown',cases));
});
