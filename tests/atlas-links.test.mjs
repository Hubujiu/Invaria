import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atlasRoot, extractAtlas, hydrateAtlas } from '../lib/atlas.mjs';
import { atlasLinks } from '../lib/atlas-links.mjs';

const sha=text=>createHash('sha256').update(text).digest('hex');
const write=(name,obj)=>writeFileSync(name,JSON.stringify(obj));

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'atlas-links-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const source='def helper(): return True\nanswer = helper()\n';
  writeFileSync(join(dir,'app.py'),source);
  const files={'app.py':sha(source)}, pin=sha(JSON.stringify(files));
  const index=join(dir,'index');
  mkdirSync(index);
  write(join(index,'manifest.json'),{format:'invaria-index/1',snapshot:pin,files});
  const graphs=[],args=[];
  for(const id of ['one','two']){
    const g={schema:'invaria-flow/1',id,title:id,repo:'example/sample',pin,start:'begin',
      nodes:[{id:'begin',kind:'result',label:'Result',terminal:true,
        refs:[{id:'call',file:'app.py',line:2,match:'answer',deps:[{to:'def',why:'Definition'}]}]}],
      edges:[],context:[{id:'def',file:'app.py',line:1,match:'def helper'}]};
    const path=join(dir,id+'.json');
    write(path,g);
    args.push('--graph',path,'--repo',dir,'--index',index);
    graphs.push(hydrateAtlas(g,extractAtlas(g,dir,index)));
  }
  const from={graph:'one',pin,ref:'call'}, to={graph:'two',pin,ref:'def'};
  const doc={schema:'invaria-links/1',links:[{from,to,why:'Compare results'}]};
  const links=join(dir,'links.json'), html=join(dir,'out.html');
  const build=['scripts/build-atlas.mjs',html,...args];
  return {graphs,doc,from,to,links,html,build};
}

test('explicit comparison resolves a context reference in distinct graphs at the same revision',t=>{
  const {graphs,doc}=fixture(t);
  const before=structuredClone(graphs);
  const [edge]=atlasLinks(graphs,doc);
  assert.equal(edge.from.owner,'begin');
  assert.equal(edge.to.owner,'begin');
  assert.equal(edge.to.ref,'def');
  assert.equal(edge.from.pin,edge.to.pin);
  assert.deepEqual(graphs,before);
  // Even an identical pin does not authorize a lookup in other graphs.
  graphs[1].repo='elsewhere/independent';
  assert.deepEqual(atlasLinks(graphs,doc),[edge]);
  assert.throws(()=>atlasLinks(graphs.slice(0,1),doc),/unknown graph two/);
});

test('wrong graph, version or reference on either end is rejected',t=>{
  const {graphs,doc}=fixture(t);
  for(const side of ['from','to']){
    for(const [field,value,error] of [
      ['graph','absent',/unknown graph/],['pin','0'.repeat(64),/pin does not match/],
      ['pin',doc.links[0][side].pin.slice(0,7),/pin does not match/],
      ['ref','notFound',/unknown or unbound ref/],['href','javascript:void(0)',/unknown field/]
    ]){
      const bad=structuredClone(doc);
      bad.links[0][side][field]=value;
      assert.throws(()=>atlasLinks(graphs,bad),error);
    }
  }
});

test('no unknown fields, empty reasons, internal links or duplicate inverse pairs',t=>{
  const {graphs,doc,from,to}=fixture(t);
  const row=doc.links[0];
  const invalid=[
    [{...doc,schema:'invaria-links/2'},/expected invaria-links/],
    [{...doc,enabled:true},/unknown field/],
    [{...doc,links:[]},/at least one/],
    [{...doc,links:[{from,to}]},/missing why/],
    [{...doc,links:[{...row,why:'   '}]},/missing reason/],
    [{...doc,links:[{...row,confirmed:true}]},/unknown field/],
    [{...doc,links:[{...row,to:{...to,graph:'one'}}]},/distinct graphs/],
    [{...doc,links:[row,row]},/duplicates comparison/],
    [{...doc,links:[row,{from:to,to:from,why:'reversed'}]},/duplicates comparison/]
  ];
  for(const [bad,error] of invalid)assert.throws(()=>atlasLinks(graphs,bad),error);
});

test('only explicit exports load comparison assets, and the reasons are inert text',t=>{
  const {doc,links,html,build}=fixture(t);
  const run=args=>execFileSync(process.execPath,args,{cwd:atlasRoot});
  run(build);
  const ordinary=readFileSync(html,'utf8');
  assert.ok(!ordinary.includes('atlasComparison')&&!ordinary.includes('.ap-links'));
  const payload='</script><script>throw new Error(1)</script><img src=x onerror=alert(1)>';
  doc.links[0].why=payload;
  write(links,doc);
  run([...build,'--links',links]);
  const result=readFileSync(html,'utf8');
  assert.ok(result.includes('atlasComparison')&&result.includes('.ap-links'));
  assert.ok(!result.includes(payload));
  assert.equal((result.match(/<\/script>/g)||[]).length,1);
  const data=JSON.parse(result.split('const DATA=')[1].split(';\nconst ICONS=')[0]);
  assert.equal(data.comparisons[0].why,payload);
  assert.equal(data.comparisons.length,1);
  run(build);
  assert.equal(readFileSync(html,'utf8'),ordinary);
});

test('failed link validation cannot replace earlier exports or relabel the built-in atlas',t=>{
  const {doc,links,html,build}=fixture(t);
  writeFileSync(html,'original');
  doc.links[0].to.pin='0'.repeat(64);
  write(links,doc);
  for(const [args,message] of [
    [[...build,'--links',links],/pin does not match/],
    [[...build,'--links',links,'--links',links],/--links links.json/],
    [[...build.slice(0,2),'--links',links],/two --graph/]
  ]){
    const result=spawnSync(process.execPath,args,{cwd:atlasRoot,encoding:'utf8'});
    assert.notEqual(result.status,0);
    assert.match(result.stderr,message);
    assert.equal(readFileSync(html,'utf8'),'original');
  }
});
