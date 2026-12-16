import {checkCartModel} from '../lib/cart-model.mjs';
import {writeFileSync} from 'node:fs';
const data={};
for(const id of ['Snapshot','Rematch']){
  const result=checkCartModel(id);
  console.log(id,result.status,result.distinct,'states',result.trace);
  if(result.status!==(id==='Snapshot'?'fail':'pass'))throw new Error('Unexpected TLC finding');
  data[id]=result;
}
if(process.argv.includes('--write'))writeFileSync(new URL('../vendor/cart-model.json',import.meta.url),JSON.stringify(data));
