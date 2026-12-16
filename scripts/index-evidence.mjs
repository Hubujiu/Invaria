import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {writeFileSync} from 'node:fs';
import {gzipSync} from 'node:zlib';
import {root} from '../lib/repository.mjs';
import {visitEvidence,orm} from './domain-data.mjs';
const pin=orm.pin,paths=new Set();
visitEvidence(({file})=>paths.add(file));
const keys=[...paths].sort();
if(!keys.every(file=>/^[\w./-]+$/.test(file)))throw new Error('Invalid source path');
const chunks=execFileSync('git',['-C',join(root,'output/sources/saleor'),'cat-file','--batch'],{
  input:keys.map(file=>pin+':'+file+'\n').join(''),maxBuffer:96*1024*1024});
let offset=0;
const code={};
for(const file of keys){
  const end=chunks.indexOf(10,offset);
  const [,type,size]=chunks.toString('utf8',offset,end).trim().split(' ');
  if(type!=='blob')throw new Error('Missing source '+file);
  offset=end+1;
  code[file]=chunks.toString('utf8',offset,offset+Number(size)).replaceAll('\r\n','\n');
  offset+=Number(size)+1;
}
const archive=gzipSync(JSON.stringify({pin,code}),{level:9});
writeFileSync(join(root,'vendor/saleor-sources.json.gz'),archive);
console.log(keys.length+' source files · '+archive.length+' bytes · '+pin);
