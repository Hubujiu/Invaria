import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { root } from '../lib/repository.mjs';
import { project } from '../model/saleor.mjs';
import { parseUnifiedPatch,mapPatch,noteBundle,reattachNotes } from '../lib/impact.mjs';
import { linkBundle,readLinks,suggestAssociations } from '../lib/associations.mjs';
import { projectPatch } from '../lib/projection.mjs';

const snap=JSON.parse(gunzipSync(readFileSync(join(root,'vendor/saleor-index.json.gz'))));
const files=parseUnifiedPatch(readFileSync(join(root,'examples/channel-description.diff'),'utf8'));
const result=mapPatch(project,snap,files);
const path=files[0].path;
test('a real description patch has two-hop leads, no automatic business confirmation',()=>{
  const leads=suggestAssociations(project,snap,result);
  assert.deepEqual(result.chains,[]);
  assert.equal(result.unknown,2);
  assert.deepEqual(leads[0][0].via,[
    {path:'saleor/graphql/product/mutations/channels.py',line:24},
    {path:'saleor/graphql/channel/mutations/__init__.py',line:3}
  ]);
  const session={files,result,fingerprint:'z'.repeat(64),notes:{}};
  const note={kind:'support',category:'doc',reason:'注释说明清理'};
  const bundle=noteBundle({...session,notes:{0:note,1:note}});
  assert.deepEqual(reattachNotes(project,session,bundle),{0:note,1:note});
  const review=projectPatch(project,{...session,notes:{0:note,1:note}});
  assert.deepEqual(review.pending,[]);
  assert.deepEqual(review.impacts,[]);
  assert.equal(review.auxiliary.length,2);
  assert.equal(review.evidence,'尚未验证');
  bundle.items[1].note={...note,reason:''};
  assert.throws(()=>reattachNotes(project,session,bundle));
});
test('saved files are hints only and never carry old outputs, patches or approval into a new change',()=>{
  const link={path,chain:'publish',id:'productEvent'};
  const bundle=linkBundle(project,[{...link,before:'v0',after:'v1',ok:true},link]);
  assert.deepEqual(bundle.links,[link]);
  const leads=suggestAssociations(project,snap,result,readLinks(project,bundle));
  assert.equal(leads[0][0].id,'productEvent');
  assert.equal(leads[0][0].kind,'remembered');
  assert.equal(leads[0].filter(x=>x.id==='productEvent').length,1);
  assert.deepEqual(result.items[0].hits,[]);
  assert.throws(()=>readLinks({...project,pin:'stale'},bundle));
  for(const bad of [{id:'unknown'},{chain:'__proto__'},{path:'../demo.py'},{path:'D:\\other.py'}])
    assert.throws(()=>linkBundle(project,[{...link,...bad}]));
});
test('no leads via type guards, test files, cycles, or a third hop',()=>{
  const src='source.py';
  const snapshot={rev:project.pin,files:[src,'test_helper.py','a.py','b.py','c.py','d.py','e.py','f.py'],
    anchors:{[src]:[{id:'stock'}]},edges:{0:[[1,1],[2,2],[3,3]],1:[[4,6]],3:[[5,2]],5:[[6,3],[0,5]],2:[[7,1]]},typingOnly:{0:[2]}};
  const patch={pin:project.pin,items:snapshot.files.map(path=>({scope:'实现或配置',hits:[],path}))};
  const leads=suggestAssociations(project,snapshot,patch);
  assert.deepEqual(leads.map(list=>list.length),[2,0,0,2,0,2,0,0]);
  assert.deepEqual(leads[5][0].via,[{path:src,line:3},{path:'b.py',line:2}]);
});
