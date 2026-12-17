import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { root } from '../lib/repository.mjs';

const read=name=>readFileSync(join(root,name),'utf8').replaceAll('\r\n','\n');
const html=read('index.html');
const script=html.split('<script type="module">').at(-1).split('</script>')[0];
const create=new Function('document','innerWidth','console',script.split('// A reload must not turn')[0]+`
return {DATA,S,B,LC,lens,unpackIndex,setCatalog,saleorPage,lcContext,catalogHash,
  inspect:lcEntityDialog,code:lcCodeDialog,orm:lcOrmDialog,validOrmDetail,lrSourceLinks,
  fieldAcrossViews,stockTraceSchedule,stockProjections,inspectorKey};
`);
async function app(){
  const document={addEventListener(){},querySelector:()=>({content:'offline'})};
  const v=create(document,1366,{warn:(...args)=>assert.fail(args.join(' '))});
  await v.unpackIndex();
  return v;
}
function usable(markup){
  assert.doesNotMatch(markup,/\[object Object\]|data-act="[^"]*(?:undefined|NaN|null)/);
}
function validateLinks(markup,ctx){
  usable(markup);
  for(const [,action,id,field] of markup.matchAll(/data-act="lc-([a-z]+):([^:"]+)(?::([^"]+))?"/g)){
    if(action==='ref'){
      const entity=ctx.entities[id];
      assert.ok(entity,id);
      if(field)assert.ok([...entity.fields,...entity.actions].some(m=>m.id===field),id+'.'+field);
    }
    if(action==='code')assert.ok(ctx.evidence[id],id);
    if(action==='mode')assert.ok(ctx.case.modes.some(m=>m.id===id),id);
    if(action==='run')assert.ok(ctx.mode.runs.some(r=>r.id===id),id);
    if(action==='step')assert.ok(ctx.run.steps[id],id);
    if(action==='flow')assert.ok(ctx.mode.flows.some(n=>n.id===id),id);
    if(action==='proof')assert.ok(['Stale','Atomic'].includes(id));
  }
}

test('the dedicated offline file only changes the unfragmented entry, and all source modules are embedded',()=>{
  for(const name of ['lens','lens-a','lens-b','lens-c','references','virtual','inventory-lanes']){
    assert.ok(script.includes(read('ui/'+name+'.js')),name+' JS');
    assert.ok(html.includes(read('ui/'+name+'.css')),name+' CSS');
  }
  assert.ok(script.includes(read('ui/inspector-nav.js')));
  const output=join(root,'output');
  mkdirSync(output,{recursive:true});
  const dir=mkdtempSync(join(output,'test-lens-'));
  try{
    const dest=join(dir,'stock.html');
    execFileSync(process.execPath,['scripts/build.mjs','--stock',dest],{cwd:root});
    const stock=readFileSync(dest,'utf8').replaceAll('\r\n','\n');
    const entry='<meta name="invaria-start" content="stock">';
    assert.ok(stock.includes(entry));
    assert.ok(stock.replace(entry,entry.replace('stock','overview'))===html,'Rebuild index.html');
    assert.match(stock,/if\(!location\.hash&&\$\('meta\[name=invaria-start\]'/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('all projections preserve the exact event and offer only resolvable evidence and actions',async()=>{
  const v=await app();
  v.setCatalog('lens');
  assert.equal(v.LC.version,'c');
  assert.equal(v.LC.topic,'stock');
  for(const [topic,study] of Object.entries(v.DATA.lens.cases)){
    for(const m of study.modes)for(const run of m.runs)for(const [i,step] of run.steps.entries()){
      for(const view of ['a','b','c']){
        const position=[m.id,run.id,i].join('~');
        v.setCatalog('lens',topic,view,position);
        const ctx=v.lcContext();
        assert.equal(ctx.step,step);
        assert.equal(v.catalogHash(),['#saleor/lens',topic,view,position].join('/'));
        const markup=v.saleorPage();
        assert.ok(markup.includes('class="lens-'+view+'"'));
        assert.ok(markup.includes('data-act="lc-step:'+i+'"'));
        validateLinks(markup,ctx);
      }
    }
  }
  v.setCatalog('lens','__proto__','constructor','invalid~wrong~-1');
  assert.equal(v.LC.version,'c');
  assert.equal(v.LC.topic,'stock');
  assert.ok(v.lcContext().step);
});

test('entity members, sources and TLC results link back to the same example',async()=>{
  const v=await app();
  v.setCatalog('lens','stock','c','cas~ABBA~3');
  const ctx=v.lcContext();
  for(const [id,e] of Object.entries(ctx.entities)){
    for(const m of [...e.fields,...e.actions]){
      const content=v.inspect(id,m.id);
      assert.ok(content.includes('lr-hit" data-member="'+m.id+'"'),id+'.'+m.id);
      assert.ok(content.includes('data-act="lc-code:'+m.code+'"'),id+'.'+m.id);
      validateLinks(content,ctx);
      const source=v.code(m.code);
      assert.ok(source.includes('data-act="lc-ref:'+id+':'+m.id+'"'),m.code);
      assert.ok(source.includes('code-line marked"><span>'+ctx.evidence[m.code].line+'</span>'));
    }
  }
  for(const config of ['Stale','Atomic'])assert.ok(v.code('model').includes('lc-proof:'+config));
  assert.equal(v.inspectorKey({type:'lcRef',arg:'stock',line:'available',expanded:true}),'entity~stock~available~full');
  assert.equal(v.inspectorKey({type:'lcOrm',arg:'Stock~fields~quantity'}),'orm~Stock~fields~quantity');
  assert.equal(v.inspectorKey({type:'search',arg:'private input'}),'');
});

test('each Saleor business vertex offers a local entity preview without changing its selection',async()=>{
  const v=await app();
  let vertices=0;
  for(const graph of Object.values(v.DATA.businessFlows)){
    for(const node of graph.nodes){
      v.setCatalog('chain',graph.id,node.step,'branch~'+node.id);
      const page=v.saleorPage();
      usable(page);
      const mappings=node.entities||v.DATA.domain.fieldLinks[node.step];
      for(const {entity,fields} of mappings){
        const focus=entity+'~fields~'+fields[0];
        assert.ok(page.includes('lc-orm:'+focus.replaceAll('~',':')),graph.id+' · '+node.id+' · '+focus);
        const previous=v.catalogHash();
        const preview=v.orm(focus);
        assert.ok(preview.includes('data-entity="'+entity+'"'));
        assert.equal(v.catalogHash(),previous);
      }
      vertices++;
    }
  }
  assert.equal(vertices,111);
  assert.equal(v.fieldAcrossViews('Stock','fields','warehouse','db'),'warehouse_id');
  assert.equal(v.fieldAcrossViews('Stock','db','warehouse_id','fields'),'warehouse');
  assert.ok(!v.validOrmDetail('Stock','tree','Product'));
  assert.ok(!v.validOrmDetail('Stock','db','not_a_column'));
  const line=v.S.saleor.orm.entities.Stock.fields.find(f=>f.name==='quantity_allocated').line;
  assert.match(v.lrSourceLinks('saleor/warehouse/models.py',line),/lc-orm:Stock:fields:quantity_allocated/);
});

test('each of the 21 measured checkpoints selects a real vertex, with row-lock source and matching proof scope',async()=>{
  const v=await app();
  const file='saleor/warehouse/lock_objects.py',fileId=v.S.saleor.keys.get(file);
  assert.match(v.S.saleor.code[file].split('\n')[4],/select_for_update/);
  let count=0;
  for(const id of Object.keys(v.stockProjections)){
    const {rows,proof,payment}=v.stockTraceSchedule(id);
    assert.equal(proof.id,id);
    if(payment)assert.ok(rows.every(r=>proof.trace[r.time-1]));
    else assert.deepEqual(rows.map(({action,actor,observed})=>({action,actor,observed})),proof.steps);
    for(const [i,r] of rows.entries()){
      v.setCatalog('chain','checkout','allocate','race~'+id+'~'+i);
      assert.equal(v.lens.vertex,r.vertex);
      const page=v.saleorPage(),hash=v.catalogHash();
      usable(page);
      assert.ok(page.includes('show-sfile:'+fileId+':5'));
      assert.ok(page.includes('lc-orm:Stock:methods:allocate'));
      assert.ok(page.includes('lc-orm:Stock:fields:quantity_allocated'));
      v.setCatalog(...hash.split('/').slice(1));
      assert.equal(v.catalogHash(),hash);
      assert.equal(v.lens.path,payment?'payment':'transaction');
      count++;
    }
  }
  assert.equal(count,21);
});
