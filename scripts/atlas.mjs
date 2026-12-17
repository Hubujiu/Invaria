// Extract small, reviewable ranges from a pinned local git checkout.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { atlasCatalog, atlasFiles, extractAtlas, hydrateAtlas, readDocument } from '../lib/atlas.mjs';

try {
  const args=process.argv.slice(2);
  const checkOnly = args[0]==='--check';
  if (checkOnly) args.shift();
  if (!args.length && checkOnly) {
    console.log(JSON.stringify(atlasCatalog().map(g=>({id:g.id,...g.metrics})),null,2));
  } else {
    const [id,repo]=args;
    if (args.length!==2) throw new Error('Usage: node scripts/atlas.mjs [--check] <id> <repoPath> | --check');
    const files=atlasFiles(id);
    const graph=readDocument(files.source);
    if (graph.id!==id) throw new Error('Graph id must match filename');
    const data=extractAtlas(graph,repo);
    const view=hydrateAtlas(graph,data);
    if (checkOnly) {
      if (JSON.stringify(readDocument(files.snapshot))!==JSON.stringify(data))
        throw new Error('Snapshot differs from checkout, review changes before regenerating.');
    } else {
      mkdirSync(dirname(files.snapshot),{recursive:true});
      writeFileSync(files.snapshot,JSON.stringify(data,null,2)+'\n');
    }
    console.log(checkOnly?'Checked':'Extracted',id,JSON.stringify(view.metrics));
  }
} catch(error) {
  console.error('Atlas:',error.message);
  process.exitCode=1;
}
