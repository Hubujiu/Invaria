// Rebuild the trusted, portable SQLite evidence from the bundled Git history.
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { root, git, withArchive, checkout, run, inspect, verifySnapshot } from '../lib/repository.mjs';
const branches = {
  base:'main', risk:'refactor/reserve-stock', fixed:'fix/atomic-reserve',
  payment:'regression/payment', criteria:'review/criteria'
};
const revisions = {};
withArchive(dir => {
  const base = git(dir,'rev-parse','refs/remotes/origin/main');
  for (const [id, branch] of Object.entries(branches)) {
    const commit = git(dir, 'rev-parse', 'refs/remotes/origin/' + branch);
    checkout(dir, commit);
    const snapshot = inspect(dir, base);
    snapshot.branch = branch;
    const report = verifySnapshot(dir,snapshot,base);
    if (report.ok !== ['base','fixed'].includes(id)) throw new Error('Unexpected gate outcome on ' + id);
    console.log(id, commit.slice(0,7), report.fingerprint.slice(0,10), report.ok ? 'PASS' : 'BLOCK');
    if (id !== 'base') {
      const parent = id === 'payment' ? 'fixed' : id === 'risk' ? 'base' : 'risk';
      snapshot.parent = parent;
      snapshot.patch = git(dir,'diff','--no-color',revisions[parent].commit,commit);
    }
    revisions[id] = { ...snapshot, report };
  }
});
process.env.TLA2TOOLS ||= join(root,'output/sources/tla2tools.jar');
const models = withArchive(dir => {
  checkout(dir,revisions.base.commit);
  return Object.fromEntries(['Atomic','Stale'].map(which => {
    const report = run(dir,'checks/model.mjs',[which]);
    if (report.status !== (which === 'Atomic' ? 'pass' : 'fail')) throw new Error('Unexpected model result');
    return [which, report];
  }));
});
writeFileSync(join(root,'vendor/orbit-evidence.json'), JSON.stringify({revisions,models}));
