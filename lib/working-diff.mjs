import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { root,sha } from './repository.mjs';

export function readSaleorPatch(pin,repo=join(root,'output/sources/saleor')){
  if(!/^[0-9a-f]{40}$/.test(pin))throw new Error('需要固定快照的提交编号。');
  // Keep trailing spaces intact. A last context line may contain a single space.
  function output(...args){
    return execFileSync('git',['--no-replace-objects','-c','core.quotePath=false',...args],
      {cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true,
       maxBuffer:4*1024*1024,timeout:15000}).replaceAll('\r\n','\n');
  }
  const base=output('rev-parse','--verify',pin+'^{commit}').trim();
  if(base!==pin)throw new Error('找不到所需的 Saleor 基准提交。');
  const patch=output('diff','--no-ext-diff','--no-textconv','--no-color','--no-renames','--src-prefix=a/','--dst-prefix=b/','-U3',pin,'--');
  const untracked=output('ls-files','--others','--exclude-standard','-z').split('\0').filter(Boolean);
  return {base,patch,untracked,fingerprint:sha(untracked.length?JSON.stringify([base,patch,untracked]):patch)};
}
