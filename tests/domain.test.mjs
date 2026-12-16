import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {root,sha} from '../lib/repository.mjs';
import {project} from '../model/saleor.mjs';
import {orm,pg,extensions as ext,visitEvidence} from '../scripts/domain-data.mjs';
import {readWorkbenchSchema,workbenchSQL} from '../lib/workbench.mjs';
import {schemaDiff} from '../lib/schema-compare.mjs';

const read=name=>readFileSync(join(root,name),'utf8').replaceAll('\r\n','\n');
const pack=JSON.parse(gunzipSync(readFileSync(join(root,'vendor/saleor-sources.json.gz'))));
const repo=join(root,'output/sources/saleor');
const pageSource=read('index.html').split(/<script[^>]*>/).at(-1).split('</script>')[0];
const doc={addEventListener(){},querySelector:()=>({content:'offline'})};
const boot=new Function('document','console','innerWidth',pageSource.split('// A reload must not turn')[0]+`
return {S,B,lens,setCatalog,unpackIndex,saleorPage,catalogHash,activePath,chainsOf,fieldCard,entityDetail,tableSchema,
  compareTable,fieldSummary,transactionPanel,domainMatches,testRuns,qualityMap,domain,varyingCase,runHistory,DATA,openLens,ruleResults,lintByStep};
`);
async function view(){
  const v=boot(doc,{warn:(...msg)=>assert.fail(msg.join(' '))},1366);
  await v.unpackIndex();return v;
}
function resolved(v,html,name){
  // F821, F822 and related real Ruff identifiers start with "undefined-".
  const content=html.replace(/<span>(undefined-[a-z-]+)<\/span>/g,(raw,label)=>
    Object.values(ext.lintRun.enabled).includes(label)?'':raw);
  assert.ok(!/undefined|\[object Object\]|NaN/.test(content),name+' missing or malformed value');
  for(const [,i,l] of html.matchAll(/data-act="show-sfile:(\d+):(\d+)"/g)){
    const f=v.S.saleor.files[i];
    assert.ok(v.S.saleor.code[f]&&+l>0&&+l<=v.S.saleor.sizes[i],name+' '+f+':'+l);
  }
  assert.ok(!/data-act="[^"]*undefined/.test(html));
}
test('offline supplemental sources are the real pinned blobs', {skip:!existsSync(join(repo,'.git'))},()=>{
  const keys=Object.keys(pack.code);
  const listing=execFileSync('git',['--no-replace-objects','cat-file','--batch-check=%(objectname)'],{
    cwd:repo,input:keys.map(k=>pack.pin+':'+k+'\n').join(''),encoding:'utf8'}).trim().split(/\r?\n/);
  for(const [i,k] of keys.entries()){
    const source=pack.code[k];
    assert.equal(source.includes('\r\n'),false);
    const id=createHash('sha1').update('blob '+Buffer.byteLength(source)+'\0').update(source).digest('hex');
    assert.equal(id,listing[i],k);
  }
});
test('source locations and interface links are checked before any display',()=>{
  assert.equal(orm.pin,project.pin);assert.equal(pg.pin,project.pin);assert.equal(pack.pin,project.pin);
  const split=new Map();
  visitEvidence(({file,line,match,text})=>{
    assert.ok(pack.code[file],file);
    if(!line)return;
    if(!split.has(file))split.set(file,pack.code[file].split('\n'));
    const hit=split.get(file)[line-1];
    assert.ok(typeof hit==='string',file+' '+line);
    if(match)assert.ok(hit.includes(match),file+' '+line);
    if(text)assert.ok(hit.trim().includes(text.trim()),file+' '+line);
  });
  const sdl=pack.code[ext.interfaces.file].split('\n');
  for(const [id,op] of Object.entries(ext.interfaces.ops)){
    assert.ok(sdl[op.line-1].includes(id),id);
    for(const arg of op.args)assert.ok(sdl[arg.line-1].includes(arg.name));
  }
  for(const [name,rows] of Object.entries(ext.domain.paramLinks))for(const [attr,addr] of Object.entries(rows)){
    const param=(ext.interfaces.inputs[name]?.fields||ext.interfaces.ops[name]?.args)?.find(f=>f.name===attr);
    assert.ok(param,name+'.'+attr);
    assert.ok(sdl[param.line-1].includes(attr));
    const [model,field]=addr.split('.');
    assert.ok(orm.entities[model].fields.some(f=>f.name===field),addr);
  }
  for(const c of project.chains){
    const entries=ext.domain.entryPoints[c.id];
    assert.equal(entries[0].starts,c.steps[0]);
    for(const entry of entries){
      assert.ok(c.steps.includes(entry.starts));
      assert.ok(entry.op?ext.interfaces.ops[entry.op]:entry.kind&&entry.file&&entry.call);
    }
    for(const id of c.steps){
      const links=ext.domain.fieldLinks[id];
      assert.ok(links?.length,id);
      for(const {entity,fields} of links)for(const field of fields)assert.ok(orm.entities[entity].fields.some(f=>f.name===field),id+' '+entity+'.'+field);
    }
  }
});
test('the schema mapping distinguishes retained columns, unequal constraints and unsupported checks',()=>{
  const drifts=[],unknown=[];
  for(const model of Object.values(orm.entities)){
    const raw=pg.tables[model.table],sql=workbenchSQL('postgres',model.table);
    assert.ok(sql.includes(model.table));
    const diff=schemaDiff(model,readWorkbenchSchema(raw,model.table));
    for(const row of diff.rows){
      if(row.status==='unknown')unknown.push(model.table+'.'+row.column);
      if(row.differences.length)drifts.push(model.table+'.'+row.column);
    }
  }
  assert.deepEqual(drifts.sort(),Object.keys(ext.domain.driftNotes).sort());
  assert.equal(drifts.length,16);
  assert.equal(unknown.length,3);
  assert.ok(drifts.includes('discount_promotionrule.variants_dirty'));
});
test('all supported steps have resolvable, shareable views for input, entities, transaction scope and tests',async()=>{
  const v=await view();
  assert.equal(sha(JSON.stringify(v.DATA.domain)),sha(JSON.stringify(ext.domain)));
  for(const p of ['domain','entities','database','quality'])assert.ok(pageSource.includes(read('ui/'+p+'.js')));
  for(const c of project.chains){
    for(const id of c.steps)for(const tab of ['summary','api','data','tx','tests']){
      v.setCatalog('chain',c.id,id,tab);
      const html=v.saleorPage();
      resolved(v,html,[c.id,id,tab].join(' '));
      assert.ok(!/\d+\s*分支/.test(html));
      const hash=v.catalogHash();
      v.setCatalog(...hash.split('/').slice(1));assert.equal(v.catalogHash(),hash);
    }
    for(const path of ext.transactions[c.id].paths)for(const g of path.groups){
      v.setCatalog('chain',c.id,g.steps[0]||c.steps[0],'tx');
      Object.assign(v.lens,{path:path.id,group:g.id,lock:g.locks.length?0:-1});
      const hash=v.catalogHash();
      v.setCatalog(...hash.split('/').slice(1));
      assert.equal(v.activePath(c).id,path.id);assert.equal(v.lens.group,g.id);
      const text=v.saleorPage();resolved(v,text,g.title);
      assert.ok(text.includes(g.title));
      for(const l of g.locks)assert.ok(text.includes(l.title));
    }
  }
});
test('all entities, class ancestry, adjacent references and database views work offline',async()=>{
  const v=await view();
  for(const [key,model] of Object.entries(orm.entities)){
    const cl=orm.classes[key];assert.ok(cl,key);
    for(const k of cl.parents)assert.ok(orm.classes[k],k);
    for(const mode of ['fields','tree','refs','db']){
      v.setCatalog('entities',[key,mode].join('~'));
      const html=v.entityDetail(null,'');resolved(v,html,key+' '+mode);
      assert.ok(html.includes(model.table));
    }
    for(const f of model.fields){
      const html=v.fieldCard(key,model,f);resolved(v,html,key+'.'+f.name);
      assert.ok(html.includes(key+'.'+f.name));
    }
  }
  v.setCatalog('entities','Product~tree~ModelWithMetadata');const tree=v.saleorPage();
  for(const s of ['SeoModel','ModelWithExternalReference','ModelWithMetadata','abstract','private_metadata','直接子类'])assert.ok(tree.includes(s),s);
  v.setCatalog('entities','Product~fields~name');const field=v.saleorPage();
  for(const s of ['ProductCreateInput.name','MaxLengthValidator(250)','1 至 250','一个空格','251 个字','product_product.name','full_clean()','L187'])assert.ok(field.includes(s),s);
  v.setCatalog('entities','PromotionRule~db~variants_dirty');const drift=v.saleorPage();
  assert.ok(drift.includes('数据库列定义')&&drift.includes('可空性需核对'));
});
test('product constraint demo reopens the selected step from the URL and limits evidence to the exact patch',async()=>{
  const v=await view();
  v.setCatalog('example','product-name');
  const html=v.saleorPage();
  resolved(v,html,'product name review');
  for(const label of ['输入 121 个字','已实测名称边界','product_product.name','250','120','INVALID','查看属性'])assert.ok(html.includes(label),label);
  assert.equal(v.B.chain,'publish');
  const hash=v.catalogHash();
  assert.ok(hash.startsWith('#saleor/example/product-name/'),hash);
  const other=await view();
  other.setCatalog(...hash.split('/').slice(1));
  assert.equal(other.catalogHash(),hash);
  assert.ok(other.saleorPage().includes('输入 121 个字'));
  other.DATA.nameProof.patchHash='a'.repeat(64);
  assert.ok(!other.saleorPage().includes('已实测名称边界'));
  other.setCatalog('example','invalid');
  assert.equal(other.S.saleorMode,'reviews');
});
test('Ruff lists enabled checks and intentional exclusions, scoped to the pinned implementation files',async()=>{
  const v=await view(),report=v.DATA.lintRun;
  assert.equal(report.pin,project.pin);
  assert.equal(report.version,'0.12.11');
  assert.equal(report.fileCount,4388);
  assert.equal(Object.keys(report.enabled).length,351);
  assert.equal(report.ignored.length,21);
  assert.deepEqual(report.issues,[]);
  assert.deepEqual(report.unformatted,[]);
  assert.equal(report.enabled.F821,'undefined-name');
  assert.equal(report.enabled.E501,undefined);
  assert.ok(v.ruleResults('F401').includes('unused-import'));
  assert.ok(v.ruleResults('E501').includes('Line too long'));
  assert.ok(!v.ruleResults('E501').includes('unused-import'));
  assert.ok(v.ruleResults('pytest').includes('PT'));
  assert.ok(v.ruleResults('日志').includes('LOG'));
  assert.ok(v.ruleResults('<script>').includes('没有匹配'));
  for(const id of v.DATA.lintSteps)assert.ok(v.lintByStep(id).includes(project.steps[id].file.split('/').at(-1)));
  assert.ok(v.DATA.lintSteps.includes('productInput'));
  assert.equal(v.lintByStep('unmapped'),'');
  for(const v of report.ignored)assert.ok(pack.code['pyproject.toml'].split('\n')[v.line-1].includes(v.code));
});
test('quality lenses compare each test identifier, including each parameter, across repeated runs',async()=>{
  const v=await view();
  for(const page of ['rules','runs','coverage']){
    v.setCatalog('standards',page);
    const html=v.saleorPage();resolved(v,html,page);
    if(page==='rules')for(const label of ['Ruff','mypy','Semgrep'])assert.ok(html.includes(label));
    if(page==='runs')assert.ok(html.includes('复跑有波动'));
  }
  const items=Object.values(v.testRuns.cases).flatMap(r=>r.items);
  assert.equal(items.length,v.testRuns.total);
  assert.equal(items.filter(v.varyingCase).length,5);
  assert.ok(v.domainMatches('product_product.name').some(a=>a[0]==='dm-open:Product:fields:name'));
  v.setCatalog('chain','publish','productInput','api');
  const html=v.saleorPage();
  for(const hint of ['productCreate','name','Product.name','productType','ID!','/graphql/','productChannelListingUpdate'])assert.ok(html.includes(hint),hint);
});
