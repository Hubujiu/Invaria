import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { project } from '../model/saleor.mjs';
import { mapPatch,parseUnifiedPatch,withUntracked,reattachNotes } from '../lib/impact.mjs';
import { readSaleorPatch } from '../lib/working-diff.mjs';
import { suggestAssociations,readLinks } from '../lib/associations.mjs';
import { patchHandoff,summarizePatch,nameObservation } from '../lib/handoff.mjs';
import { extendSnapshot } from './domain-data.mjs';
import { linkDomainPatch } from '../lib/domain-impact.mjs';
import { sha } from '../lib/repository.mjs';

const index=JSON.parse(gunzipSync(readFileSync(new URL('../vendor/saleor-index.json.gz',import.meta.url))));

try{
  const args=process.argv.slice(2);
  const opt={};
  let file;
  for(let i=0;i<args.length;i++){
    const arg=args[i];
    if(['--review','--links'].includes(arg)&&args[i+1]&&!args[i+1].startsWith('--'))opt[arg]=args[++i];
    else if(['--markdown','--require-reviewed'].includes(arg))opt[arg]=true;
    else if(!file&&!arg.startsWith('-'))file=arg;
    else throw new Error('用法 node scripts/impact.mjs [change.diff] [--links 关联.json] [--review 说明.json] [--markdown] [--require-reviewed]');
  }
  const readJSON=file=>JSON.parse(readFileSync(file,'utf8'));
  const input=file?{patch:readFileSync(file,'utf8').replaceAll('\r\n','\n'),untracked:[]}:readSaleorPatch(project.pin);
  const files=withUntracked(input.patch?parseUnifiedPatch(input.patch):[],input.untracked);
  const data={project},extra=extendSnapshot(index,data);
  index.orm=extra.orm;Object.assign(index.code,extra.code);
  const mapped=linkDomainPatch(project,index,data,files,mapPatch(project,index,files));
  const links=opt['--links']?readLinks(project,readJSON(opt['--links'])):[];
  const suggestions=suggestAssociations(project,index,mapped,links);
  const sourceHash=input.fingerprint||sha(input.patch);
  const session={files,result:mapped,fingerprint:sourceHash,notes:{},suggestions};
  if(opt['--review'])session.notes=reattachNotes(project,session,readJSON(opt['--review']));
  const summary=summarizePatch(project,session);
  if(opt['--markdown'])process.stdout.write(patchHandoff(project,session,data.nameProof));
  else console.log(JSON.stringify({...mapped,suggestions,sourceHash,summary,observation:nameObservation(project,session,data.nameProof),
    fileCount:files.length,verification:'unverified',message:'语句与函数只定位改动。关联建议来自文件、人工记录和静态导入。未执行代码或断言。'},null,2));
  if(opt['--require-reviewed']&&summary.unresolved>0)process.exitCode=1;
}catch(e){
  console.error(e.message);process.exitCode=2;
}
