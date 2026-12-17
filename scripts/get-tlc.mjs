// Optional setup for the local finite-model checks. Never invoked by the web UI.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join,dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const dest=join(root,'output/sources/tla2tools.jar');
const digest='936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88';
if(existsSync(dest)){
  if(sha(readFileSync(dest))!==digest)throw new Error('Existing JAR differs. No changes made.');
  console.log('Verified TLA+ Tools v1.7.4 ·',digest);
}else{
  const res=await fetch('https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar',
    {signal:AbortSignal.timeout(90000)});
  if(!res.ok)throw new Error('TLC download failed: HTTP '+res.status);
  const bytes=Buffer.from(await res.arrayBuffer());
  if(sha(bytes)!==digest)throw new Error('Unexpected JAR digest. No changes made.');
  mkdirSync(dirname(dest),{recursive:true});
  writeFileSync(dest,bytes,{flag:'wx'});
  console.log('Verified and saved',dest);
}
