import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync,writeFileSync,mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { project } from '../model/saleor.mjs';
import { mapPatch,parseUnifiedPatch,withUntracked } from '../lib/impact.mjs';
import { readSaleorPatch } from '../lib/working-diff.mjs';
import { root } from '../lib/repository.mjs';

const snap=JSON.parse(gunzipSync(readFileSync(join(root,'vendor/saleor-index.json.gz'))));
const records=JSON.parse(readFileSync(join(root,'vendor/saleor-changes.json'))).records;
const raw=id=>records[id].files.map(f=>f.patch).join('');
const catalog=code=>mapPatch(project,snap,parseUnifiedPatch(code));
const file='saleor/warehouse/availability.py';
const anchor=snap.code[file].split('\n')[47];
const diff=(line,n=48,f=file)=>'diff --git a/'+f+' b/'+f+'\n--- a/'+f+'\n+++ b/'+f+'\n@@ -'+n+' +'+n+' @@\n-'+line+'\n+    total = 0\n';

test('file and line statistics agree with each complete Git patch',()=>{
  for(const [key,record] of Object.entries(records)){
    const files=parseUnifiedPatch(raw(key));
    assert.deepEqual(files.map(f=>[f.path,f.add,f.delLines]),record.files.map(f=>[f.path,f.add,f.delLines]));
    assert.equal(files.map(f=>f.patch).join(''),raw(key));
    assert.ok(files.every(f=>f.hunks.length));
  }
  const r=catalog(raw('stock'));
  assert.equal(r.direct,1);assert.equal(r.unknown,1);
  assert.deepEqual(r.chains,['draftCheck','draft']);
  assert.equal(r.items[0].side,'after');
  assert.equal(r.items[1].scope,'测试');
  assert.ok(catalog(raw('tax')).possible>0);
  assert.deepEqual(catalog(raw('lint')).chains,[]);
});

test('a matching line, matching symbol and mismatched base receive distinct treatment',()=>{
  const direct=catalog(diff(anchor));
  assert.equal(direct.direct,1);
  assert.equal(direct.items[0].side,'before');
  assert.deepEqual(direct.items[0].hits.map(r=>r.step),[3,3]);
  const sameFunction=catalog(diff(snap.code[file].split('\n')[53],54));
  assert.equal(sameFunction.possible,1);
  assert.equal(sameFunction.direct,0);
  assert.equal(catalog(diff(anchor,47)).unknown,1);
  assert.equal(catalog(diff('wrong version')).unknown,1);
  assert.equal(catalog(diff(anchor,48,'no-such-file.py')).unknown,1);
  assert.equal(catalog(diff(anchor,48,'__proto__')).unknown,1);
  assert.throws(()=>mapPatch({...project,pin:'bad'},snap,[]),/快照/);
});

test('context alone is not a changed statement, insertions remain candidates',()=>{
  const inserted='diff --git a/'+file+' b/'+file+'\n@@ -48,1 +48,2 @@\n '+anchor+'\n+    note = "new behavior"\n';
  const m=catalog(inserted);
  assert.equal(m.direct,0);assert.equal(m.possible,1);
  const onlyHeader='diff --git a/old.py b/new.py\nsimilarity index 100%\nrename from old.py\nrename to new.py\n';
  assert.equal(catalog(onlyHeader).unknown,1);
  const noNewline='diff --git a/e b/e\n@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n';
  assert.equal(catalog(noNewline).unknown,1);
  const binary='diff --git a/test.png b/test.png\nBinary files a/test.png and b/test.png differ\n';
  assert.equal(catalog(binary).items[0].basis,'unknown');
  assert.equal(mapPatch(project,snap,withUntracked([],['untracked.py'])).unknown,1);
});

test('invalid and incomplete inputs never become successful analysis',()=>{
  assert.throws(()=>parseUnifiedPatch('plain'),/Git/);
  assert.throws(()=>parseUnifiedPatch('foo\0bar'),/文本/);
  assert.throws(()=>parseUnifiedPatch('a'.repeat(4*1024*1024+1)),/MiB/);
  assert.throws(()=>parseUnifiedPatch('diff --git a/x b/x\n@@ -1 +1 @@\n-a\n'),/不完整/);
  const crlf=raw('cart').replaceAll('\n','\r\n');
  assert.deepEqual(catalog(crlf),catalog(raw('cart')));
});

test('read-only worktree analysis includes staged and unstaged changes, never untracked content',()=>{
  const dir=mkdtempSync(join(tmpdir(),'invaria-patch-test-'));
  const git=(...args)=>execFileSync('git',args,{cwd:dir,encoding:'utf8',windowsHide:true}).trim();
  try{
    git('init','-q','-b','main');
    git('config','core.autocrlf','false');
    writeFileSync(join(dir,'one.txt'),'one\ncontext\n\n');
    writeFileSync(join(dir,'two.txt'),'two\n');
    git('add','one.txt','two.txt');
    git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','first');
    const base=git('rev-parse','HEAD');
    assert.equal(readSaleorPatch(base,dir).patch,'');
    writeFileSync(join(dir,'one.txt'),'edited\ncontext\n\n');
    git('add','one.txt');
    writeFileSync(join(dir,'two.txt'),'unstaged\n');
    writeFileSync(join(dir,'three.txt'),'untracked contents');
    const state=git('status','--porcelain');
    const result=readSaleorPatch(base,dir);
    assert.equal(git('status','--porcelain'),state);
    assert.deepEqual(result.untracked,['three.txt']);
    assert.ok(!JSON.stringify(result).includes('untracked contents'));
    assert.equal(parseUnifiedPatch(result.patch).length,2);
    assert.match(result.fingerprint,/^[0-9a-f]{64}$/);
    assert.throws(()=>readSaleorPatch('HEAD',dir));
  }finally{rmSync(dir,{force:true,recursive:true,maxRetries:3});}
});
import { noteBundle,reattachNotes } from '../lib/impact.mjs';
test('handoff restores just matching annotations and never trusts verification or imported positions',()=>{
  const t={label:'stock',result:catalog(raw('stock')),fingerprint:'f'.repeat(64),
    notes:{0:{chain:'draft',id:'stock',before:'two',after:'four'}}};
  const bundle=JSON.parse(JSON.stringify(noteBundle(t)));
  const empty={...t,notes:{}};
  assert.equal(bundle.verification,'unverified');
  bundle.verification='pass';bundle.items[0].hits=[];bundle.items[0].note.status='pass';
  assert.deepEqual(reattachNotes(project,empty,bundle),t.notes);
  assert.deepEqual(empty.notes,{});
  assert.throws(()=>reattachNotes(project,empty,{...bundle,sourceHash:'other'}));
  assert.throws(()=>reattachNotes(project,empty,{...bundle,snapshot:'stale'}));
  assert.throws(()=>reattachNotes(project,empty,{...bundle,items:bundle.items.toReversed()}));
  bundle.items[0].note.before='conflict';
  assert.throws(()=>reattachNotes(project,t,bundle),/未覆盖/);
  bundle.items[0].note.id='other';
  assert.throws(()=>reattachNotes(project,empty,bundle));
});
