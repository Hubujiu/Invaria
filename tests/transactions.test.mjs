import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { project } from '../model/saleor.mjs';
import { transactions, transactionReferences } from '../model/transactions.mjs';
import { root } from '../lib/repository.mjs';

const snapshot=JSON.parse(gunzipSync(readFileSync(join(root,'vendor/saleor-index.json.gz'))));
const repo=join(root,'output','sources','saleor');
const haveGit=existsSync(join(repo,'.git'));
const paths=Object.values(transactions).flatMap(c=>c.paths);
const groups=paths.flatMap(p=>p.groups);
const sources=groups.flatMap(g=>[...g.source,...g.locks.flatMap(l=>l.source)]);
const lines=new Map();
// Read the pinned revision, even if a maintainer has changed a working file.
function source(file){
  if(!lines.has(file)){
    const contents=haveGit?
      execFileSync('git',['--no-replace-objects','show',project.pin+':'+file],{cwd:repo,encoding:'utf8',windowsHide:true}):
      snapshot.code[file];
    assert.ok(contents,'Missing transaction source '+file);
    lines.set(file,contents.replaceAll('\r\n','\n').split('\n'));
  }
  return lines.get(file);
}

test('transaction paths partition the original business walk and expose every optional block',()=>{
  assert.deepEqual(Object.keys(transactions).sort(),project.chains.map(c=>c.id).sort());
  assert.deepEqual(JSON.parse(JSON.stringify(transactions)),transactions);
  for(const c of project.chains){
    const scope=transactions[c.id];
    assert.ok(scope.summary&&scope.paths.length);
    assert.equal(new Set(scope.paths.map(p=>p.id)).size,scope.paths.length);
    for(const p of scope.paths){
      assert.ok(p.title&&p.summary);
      assert.equal(new Set(p.groups.map(g=>g.id)).size,p.groups.length);
      assert.deepEqual(p.groups.flatMap(g=>g.steps),c.steps,c.id+' / '+p.id);
      for(const g of p.groups){
        assert.ok(['read','outside','atomic','after'].includes(g.kind));
        assert.ok(g.title&&g.detail&&g.source.length);
        if(g.kind==='atomic'){
          assert.ok(g.source.some(s=>/atomic|transaction_with_commit_on_errors/.test(s.match)),g.id);
        }else{
          assert.ok(!g.locks.length&&g.steps.length);
        }
        for(const l of g.locks){
          assert.ok(l.title&&l.detail&&l.models.length&&l.source.length);
          assert.ok(l.step===null?!g.steps.length:g.steps.includes(l.step),c.id+' / '+g.id+' / '+l.step);
          assert.ok(l.source.some(r=>/select_for_update|update_or_create/.test(r.match)),l.title);
        }
      }
    }
  }
  assert.ok(transactionReferences.every(r=>r.title&&r.url.startsWith('https://')));
});

test('transaction and lock sources stay attached to the intended lines in the Saleor snapshot',()=>{
  assert.equal(snapshot.rev,project.pin);
  for(const s of sources){
    const fileId=snapshot.files.indexOf(s.file);
    assert.ok(fileId>=0&&s.label&&s.match&&s.line>=1&&s.line<=snapshot.sizes[fileId],JSON.stringify(s));
    const expected=source(s.file)[s.line-1];
    assert.ok(expected?.includes(s.match),s.file+':'+s.line+' · '+s.label);
    if(Object.hasOwn(snapshot.code,s.file)){
      assert.equal(snapshot.code[s.file].split('\n')[s.line-1],expected);
    }
  }
});

test('the two payment paths keep distinct locks, commit boundaries and fallback outcomes',()=>{
  const [txn,pay]=transactions.checkout.paths;
  assert.deepEqual([txn.id,pay.id],project.steps.paymentChoice.routes.map(r=>r.id));
  const signatures=p=>p.groups.filter(g=>g.kind==='atomic').map(g=>g.steps);
  assert.deepEqual(signatures(txn),[[],['checkoutTotal','allocate']]);
  assert.deepEqual(signatures(pay),[['checkoutTotal'],[],['allocate']]);
  for(const p of [txn,pay]){
    assert.deepEqual(p.groups[0].steps,['submit','checkoutCheck','paymentChoice']);
    assert.deepEqual(p.groups.at(-1).steps,['orderResult']);
    const block=p.groups.find(g=>g.steps.includes('allocate'));
    assert.ok(block.locks.find(lock=>lock.models.includes('Stock')));
    assert.ok(block.locks.find(lock=>lock.models.includes('Checkout')));
    assert.ok(block.locks.find(lock=>lock.models.includes('ProductVariantChannelListing')));
    assert.ok(block.detail.includes('保存点'));
  }
  assert.deepEqual(pay.groups.find(g=>g.id==='pay').locks.flatMap(l=>l.models),['Checkout','Payment']);
  const complete=source('saleor/checkout/complete_checkout.py');
  // Verify both position AND indentation. The presence of a lock alone is
  // insufficient to put adjacent operations in the same Django atomic block.
  const contains=(start,line)=>{
    const indent=complete[start-1].search(/\S/);
    return complete.slice(start,line).every(l=>!l.trim()||l.trim().startsWith('#')||l.search(/\S/)>indent);
  };
  assert.equal(contains(1623,1632),false);
  assert.equal(contains(1632,1657),true);
  assert.equal(contains(1883,1909),true);
  assert.equal(contains(1883,1922),false);
  assert.equal(contains(1922,1932),true);
  assert.equal(contains(1922,1961),false);
  assert.equal(contains(1961,1981),true);
  assert.equal(contains(1961,1999),false);
  const errors=source('saleor/core/transactions.py');
  assert.match(errors[14],/except DatabaseError/);
  assert.match(errors[15],/^ {12}raise$/);
  assert.match(errors[17],/^ {12}error = e$/);
  assert.match(errors[18],/^ {4}if error:/);
  assert.match(errors[19],/^ {8}raise error$/);
});

test('creating products, applying vouchers and refreshing prices keep partial scopes explicit',()=>{
  const blocks=(key,p=0)=>transactions[key].paths[p].groups.filter(g=>g.kind==='atomic');
  assert.deepEqual(blocks('publish').map(g=>g.steps),[['productSave'],['channelPublish']]);
  assert.deepEqual(blocks('publish')[1].locks[0].models,['ProductChannelListing']);
  assert.deepEqual(blocks('cart')[0].steps,['lock','rematch','persist']);
  assert.deepEqual(blocks('cart')[0].locks.map(l=>l.models[0]),['Checkout','CheckoutLine','Stock']);
  assert.deepEqual(blocks('draftCheck'),[]);
  assert.deepEqual(blocks('draft')[0].steps,['draftSave','draftAllocate']);
  assert.equal(transactions.draft.paths[0].groups.at(-1).kind,'after');
  assert.deepEqual(blocks('coupon')[0].steps,['applyCode']);
  assert.deepEqual(blocks('coupon',1),[]);
  assert.deepEqual(blocks('reprice')[0].steps,[]);
  assert.deepEqual(blocks('prices').map(g=>g.id),['join','clear']);
  assert.deepEqual(blocks('refund')[0].steps,['gateway']);
});
