import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from '../lib/repository.mjs';

const read=path=>readFileSync(join(root,path),'utf8').replaceAll('\r\n','\n');
const script=read('index.html').split(/<script[^>]*>/).at(-1).split('</script>')[0];
const warnings=[];
const document={addEventListener(){},querySelector:()=>({content:'offline'})};
const boot=new Function('document','console','innerWidth',script.split('// A reload must not turn')[0]+`
return {S,B,unpackIndex,projectChains,businessSteps,setCatalog,saleorPage,saleorSide,auditCases,
  proofDialog,reviewPatchesDialog,reviewInsight,currentReviewView,workflow:review,orbitHome,
  getAudit,parseUnifiedPatch,mapPatch,fixed:DATA.project,impactDetail,importRawDialog,intakeItems,
  setIncoming:data=>{incoming=data},catalogGroups,capabilityPanel,revisions,chainInsight,
  reviewGraph,compareChains,stepMode,changeKinds,behaviorCard,updatePatchNotes,refreshSuggestions,
  RB,checkRecipes,verifyRecipes,currentRecipes,extraGate,gateState,recipesPage,recipeList:DATA.defaultRecipes,
  clearRecipesResult,linkBundle,storedLinks,noteBundle,scopeSummaryDialog};
`);
async function page(){
  const ui=boot(document,{warn:(...m)=>warnings.push(m)},1440);
  await ui.unpackIndex();
  return ui;
}

test('the first screen introduces the project without a pre-opened branch or study',async()=>{
  const v=await page();
  v.setCatalog();
  const markup=v.saleorPage()+v.saleorSide();
  assert.match(markup,/Saleor/);
  assert.match(markup,/电商交易后端/);
  assert.match(markup,/核心能力/);
  assert.match(markup,/发布商品/);
  assert.doesNotMatch(markup,/接手导览|支付分支|理解自测/);
  assert.doesNotMatch(script,/studyDialog|study-form|理解自测/);
  assert.deepEqual(v.catalogGroups.flatMap(g=>g[3]).sort(),Object.keys(v.S.saleor.groups).sort());
  for(const file of ['panorama','compare','trace','explore','importer','associations','regressions','orbit-delta']){
    assert.ok(script.includes(read('ui/'+file+'.js')),'Rebuild after changing '+file);
  }
});

test('all functional chains and branch walks resolve to embeddable sources',async()=>{
  const v=await page();
  const index=v.S.saleor;
  for(const chain of v.projectChains){
    for(const id of chain.steps){
      v.setCatalog('chain',chain.id,id);
      const html=v.saleorPage();
      assert.ok(html.includes(v.businessSteps[id].label));
      assert.ok(!html.includes('undefined'),id);
      for(const m of html.matchAll(/data-act="show-sfile:(\d+):(\d+)"/g)){
        const [,i,n]=m;
        assert.ok(index.code[index.files[i]]&&+n>0&&+n<=index.sizes[i],id+' '+index.files[i]);
      }
    }
  }
  for(const key of ['chains','modules','proofs','reviews','path','change']){
    v.setCatalog(key);assert.ok(!v.saleorPage().includes('undefined'),key);
  }
  assert.deepEqual(warnings,[]);
});

test('all review paths, projections and full file patches render independently',async()=>{
  const v=await page();
  for(const r of v.auditCases){
    assert.match(v.proofDialog(r.id),/适用边界/);
    for(const p of r.impacts){
      v.setCatalog('review',r.id,p.chain);
      const html=v.saleorPage();
      assert.ok(!html.includes('undefined'),r.id);
      if(r.atParent){
        assert.match(html,/代码未变/);
        assert.match(html,/反例终态/);
        assert.doesNotMatch(html,/inline-patch|all-files:/);
        continue;
      }
      assert.match(html,/完整 diff/);
      if(p.categories.includes('structure')){
        assert.match(html,/flow-lane before/);assert.match(html,/flow-lane after/);
        for(const side of ['before','after']){
          v.B.side=side;assert.match(v.saleorPage(),new RegExp('revision-'+side));
        }
      }
      for(const d of p.changes){
        v.setCatalog('review',r.id,p.chain,d.id);
        const insight=v.reviewInsight(v.currentReviewView());
        if(d.changed)assert.ok(insight.includes('compact-code'),r.id+' '+d.id);
        else assert.doesNotMatch(insight,/compact-code/);
      }
    }
    for(let k=0;k<r.record.files.length;k++){
      const html=v.reviewPatchesDialog(r.id,k);
      assert.ok(html.includes('diff-line'),r.id+' #'+k);
    }
  }
  assert.deepEqual(warnings,[]);
});
test('local patch labels and source text stay inert in every text view',async()=>{
  const v=await page();
  const attack='<img src=x onerror=bad()>';
  const patch='diff --git a/'+attack+' b/'+attack+'\n@@ -1 +1 @@\n-old\n+'+attack+'\n';
  const files=v.parseUnifiedPatch(patch);
  const result=v.mapPatch(v.fixed,v.S.saleor,files);
  v.setIncoming({files,result,selected:0,focus:0,limit:35,range:'all',notes:{0:{chain:'draft',id:'stock',before:attack,after:'safe'}}});
  for(const markup of [v.impactDetail(),v.intakeItems(),v.importRawDialog()]){
    assert.ok(!markup.includes(attack));
    assert.ok(markup.includes('&lt;img'));
  }
});
test('the executable repository separates stale evidence and versioned input/output',async()=>{
  const v=await page();
  v.S.page='overview';
  assert.match(v.orbitHome(),/订单与库存服务/);
  for(const [id,cap] of [['risk','reserve'],['fixed','reserve'],['payment','authorize'],['criteria','reserve']]){
    v.S.page='review';v.S.rev=id;v.S.report=v.revisions[id].report;
    assert.match(v.workflow(),/规则检查/);
    assert.match(v.capabilityPanel(cap),/完整 diff/);
    if(id!=='criteria'){
      assert.match(v.capabilityPanel(cap),/修改前/);
      v.S.report=null;
      assert.doesNotMatch(v.capabilityPanel(cap),/SQLite 实测/);
    }
  }
});

test('the built page compares imported edits, reopens their hunks and escapes all user input',async()=>{
  const v=await page();
  const raw=v.getAudit('stock').record.files.map(f=>f.patch).join('');
  const files=v.parseUnifiedPatch(raw),result=v.mapPatch(v.fixed,v.S.saleor,files);
  const value='<img src=x onerror=bad()>';
  const a={label:value,fingerprint:'0'.repeat(64),files,result,selected:0,focus:0,limit:35,range:'all',notes:{}};
  v.setIncoming(a);
  v.refreshSuggestions(a);
  v.updatePatchNotes(a,a.notes);
  v.setCatalog('review',a.review.id);
  assert.match(v.saleorPage(),/候选位置/);
  for(const custom of [
    {kind:'add',label:value},{kind:'replace',label:value},{kind:'remove'},{kind:'move',target:'notify'},
    {kind:'branch'},{kind:'policy'},{kind:'modify',field:'output',shared:true}
  ]){
    const n={chain:'draft',id:'stock',before:value,after:'safe',...custom};
    v.updatePatchNotes(a,{0:n,1:{kind:'support',category:'test',reason:value}});
    v.setCatalog('impact','0000000');
    assert.doesNotMatch(v.saleorPage(),/<img|undefined/);
    assert.doesNotMatch(v.scopeSummaryDialog(),/<img|undefined/);
    for(const p of a.review.impacts){
      v.setCatalog('review',a.review.id,p.chain);
      for(const d of p.changes){
        v.B.node=d.id;
        const html=v.saleorPage()+v.saleorSide();
        assert.doesNotMatch(html,/<img|undefined/);
        if(d.changed){
          assert.ok(html.includes('compact-code'));
          assert.ok(html.includes('&lt;img'));
          assert.ok(html.includes('尚未验证'));
        }
      }
    }
    assert.ok(!v.reviewPatchesDialog(a.review.id).includes('/commit/0000000'));
  }
  v.setIncoming(null);
  v.setCatalog('review','draft-0000000');
  assert.match(v.saleorPage(),/重新读取补丁/);
});
test('offline regression inputs affect the gate without letting the browser claim SQLite proof',async()=>{
  const v=await page();
  v.S.rev='fixed';v.S.report=v.revisions.fixed.report;
  v.RB.cases=v.recipeList;
  assert.equal(v.extraGate()[3],'extra-stale');
  assert.equal(v.gateState()[3],'extra-stale');
  await v.verifyRecipes('fixed',v.revisions.fixed);
  const fixed=v.currentRecipes();
  assert.ok(fixed.ok&&fixed.browser);
  assert.match(v.recipesPage(),/4 \/ 4 通过/);
  assert.match(v.recipesPage(),/内存库存/);
  v.S.rev='risk';
  assert.equal(v.currentRecipes(),null);
  await v.verifyRecipes('risk',v.revisions.risk);
  assert.equal(v.extraGate()[3],'extra-fail');
  assert.equal(v.currentRecipes().rows[3].actual.held,4);
  assert.match(v.recipesPage(),/上次 ·/);
  v.RB.cases=v.recipeList.slice(1);
  assert.equal(v.extraGate()[3],'extra-stale');
});
