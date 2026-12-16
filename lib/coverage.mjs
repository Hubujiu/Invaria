import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { checkout, git, withArchive, run, root, sha } from './repository.mjs';

const refs={
  control:'fix/atomic-reserve',
  broken:'lab/partial-release',
  expanded:'lab/quantity-check',
  repeated:'lab/retest-partial-release'
};
const observer=join(root,'scripts/observe-cancellation.mjs');

// Four cells: two implementations crossed with two independently versioned
// policies. The second policy is an experimental baseline, never approved here.
export function evaluateCoverage() {
  return withArchive(dir=>{
    const rev=Object.fromEntries(Object.entries(refs).map(([id,name])=>
      [id,git(dir,'rev-parse','refs/remotes/origin/'+name)]));
    for(const [a,b] of [['control','expanded'],['broken','repeated']]) {
      if(git(dir,'diff',rev[a],rev[b],'--','src'))throw new Error('The paired implementations differ');
    }
    const snapshots={};
    for(const [id,commit] of Object.entries(rev)) {
      checkout(dir,commit);
      const base=['control','broken'].includes(id)?rev.control:rev.expanded;
      const report=run(dir,'checks/gate.mjs',['--base',base]);
      if(report.dirty||report.commit!==commit||report.gaps.length||report.policyChanges.length||
        report.results.length!==6||report.results.some(r=>!r.count))throw new Error('实验检查没有完整执行');
      const {rows}=run(dir,observer,[]);
      const {runs,retry,...evidence}=report;
      snapshots[id]={branch:refs[id],tree:git(dir,'rev-parse',commit+':src'),evidence,rows};
    }
    for(const [a,b] of [['control','expanded'],['broken','repeated']]){
      if(JSON.stringify(snapshots[a].rows)!==JSON.stringify(snapshots[b].rows))throw new Error('同一实现的轨迹不一致');
    }
    const diff=(a,b)=>git(dir,'diff','--no-color','--no-ext-diff',rev[a],rev[b]);
    return {snapshots,fault:diff('control','broken'),extension:diff('control','expanded'),
      observer:sha(readFileSync(observer)),at:new Date().toISOString()};
  });
}
