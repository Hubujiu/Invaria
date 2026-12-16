/** Restore the two ignored source checkouts after cloning Invaria. Never resets a checkout. */
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync} from 'node:fs';
import {basename, dirname, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {project} from '../model/saleor.mjs';

const root=realpathSync(fileURLToPath(new URL('../',import.meta.url)));
const args=process.argv.slice(2);
if(args.some(x=>x!=='--saleor'))throw Error('node scripts/restore-demo.mjs [--saleor]');
const git=(cwd,...argv)=>execFileSync('git',argv,{cwd,encoding:'utf8',stdio:['ignore','pipe','inherit']}).trim();
const orbitPin=JSON.parse(readFileSync(join(root,'vendor/orbit-evidence.json'),'utf8')).revisions.base.commit;

function restore(name,pin,create){
  if(!/^[0-9a-f]{40}$/.test(pin))throw Error('Invalid revision for '+name);
  const dest=resolve(root,name), parent=dirname(dest);
  for(let folder=root;folder!==parent;){
    const segment=relative(folder,parent).split(sep)[0];
    if(!segment||segment==='..')throw Error('Invalid target '+parent);
    folder=join(folder,segment);
    if(!existsSync(folder))mkdirSync(folder);
    if(realpathSync(folder)!==folder)throw Error('Refusing to follow a directory link '+folder);
  }
  if(existsSync(dest)){
    if(realpathSync(dest)!==dest||!existsSync(join(dest,'.git')))throw Error('目录已存在且无法确认来源，已保留 '+dest);
    const current=git(dest,'rev-parse','HEAD');
    console.log(name,'已有工作目录，保持原样',current);
    if(current!==pin){
      console.warn('当前版本和演示版本不同，预期为 '+pin);
      process.exitCode=1;
    }
    return;
  }
  const work=mkdtempSync(join(parent,'.invaria-restore-'));
  try{
    create(work);
    if(git(work,'rev-parse','HEAD')!==pin)throw Error('Unexpected revision for '+name);
    if(existsSync(dest)||realpathSync(work)!==work||dirname(work)!==parent)throw Error('Restore path changed');
    renameSync(work,dest);
    console.log(name,'已恢复',pin);
  }finally{
    if(existsSync(work)&&dirname(work)===parent&&realpathSync(work)===work&&basename(work).startsWith('.invaria-restore-')){
      rmSync(work,{recursive:true,force:true,maxRetries:3});
    }
  }
}

restore('orbit-shop',orbitPin,work=>{
  const bundle=join(root,'vendor/orbit-shop.bundle');
  git(work,'clone','--quiet','--config','core.autocrlf=false','--branch','main',bundle,'.');
  for(const row of git(work,'bundle','list-heads',bundle).split(/\r?\n/)){
    const [oid,ref]=row.split(' ');
    if(ref.startsWith('refs/heads/')&&ref!=='refs/heads/main')git(work,'branch','--no-track',ref.slice(11),oid);
  }
  git(work,'remote','remove','origin');
});
if(args.includes('--saleor'))restore('output/sources/saleor',project.pin,work=>{
  git(work,'init','--quiet','--initial-branch=main');
  git(work,'config','core.autocrlf','false');
  git(work,'remote','add','origin','https://github.com/saleor/saleor.git');
  git(work,'fetch','--no-tags','--quiet','--depth=81','origin',project.pin);
  git(work,'switch','--quiet','-C','main','FETCH_HEAD');
});
