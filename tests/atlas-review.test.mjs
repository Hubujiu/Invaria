import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildReview, checkScores, reviewData, routeFor} from '../scripts/atlas-review.mjs';
import {atlasRoot} from '../lib/atlas.mjs';

test('Scores describe the same ten graphs and the published line counts',()=>{
  const {rows,comparison}=reviewData();
  assert.equal(rows.length,10);
  assert.equal(new Set(rows.map(r=>r.repo)).size,8);
  for(const [key,expected] of Object.entries({firstLines:166,necessary:284,visible:520,units:2261,opens:75})){
    assert.equal(rows.reduce((s,r)=>s+r[key],0),expected,key);
  }
  assert.deepEqual(comparison.map(t=>[t.scores.total,t.nodes,...t.paths.map(p=>p.length)]),[[72,33,13,16],[90,9,4,5]]);
  for (const row of rows) {
    assert.ok(row.firstLines<=row.necessary && row.necessary<=row.visible && row.visible<=row.units);
    assert.equal(row.visible,row.minimum.lines);
    assert.equal(row.details.length,row.opens);
    assert.deepEqual(row.details.filter(d=>d.primary).map(d=>d.id),row.first);
    for(const d of row.details) {
      const [,graph,owner,trail]=d.route.split('/');
      const ids=trail.split('~');
      assert.equal(graph,row.id);
      assert.equal(row.from.find(root=>root.id===ids[0])?.node,owner);
      assert.equal(ids.at(-1),d.id);
      assert.ok(row.paths.some(p=>ids.every((id,i)=>p[i]===id)));
      assert.ok(d.omit.trim());
    }
  }
  assert.throws(()=>routeFor(rows[0],'unavailable'),/No reader path/);
});

test('Missing, out-of-bounds or inconsistent ratings cannot be published',()=>{
  const r={diagram:28,source:29,context:24,navigation:14,total:95,reason:'检查'};
  assert.doesNotThrow(()=>checkScores({demo:r},['demo']));
  assert.throws(()=>checkScores({demo:r},['renamed']),/graph IDs/);
  assert.throws(()=>checkScores({demo:{...r,source:31,total:97}},['demo']),/Invalid/);
  assert.throws(()=>checkScores({demo:{...r,total:94}},['demo']),/Incorrect/);
  assert.throws(()=>checkScores({demo:{...r,reason:''}},['demo']),/missing/);
});

test('The review carries the complete current offline reader, and refuses other HTML',()=>{
  const directory=mkdtempSync(join(tmpdir(),'review-test-'));
  try {
    // Neither output/ nor a full project working tree is required to rebuild.
    const html=buildReview();
    assert.ok(html.includes('Content-Security-Policy'));
    assert.ok(html.includes('frame-src blob:'));
    const encoded=html.match(/<script id="reader-bytes" type="application\/octet-stream">([a-z0-9+/=]+)<\/script>/i)?.[1];
    const reader=Buffer.from(encoded,'base64');
    const actual=reader.toString();
    assert.ok(actual.includes('<meta name="invaria-start" content="atlas">'));
    assert.ok(actual.includes('"standalone":true'));
    assert.ok(actual.includes('"formal":{'));
    const graph=JSON.parse(readFileSync(join(atlasRoot,'docs/atlas/questions.json'),'utf8'));
    for(const entry of Object.values(graph))assert.ok(actual.includes(entry.pin));
    const file=join(directory,'reader.html');
    writeFileSync(file,reader);
    assert.equal(buildReview(file),html);
    writeFileSync(file,actual+'<!--stale-->');
    assert.throws(()=>buildReview(file),/Reader differs/);
  }finally{rmSync(directory,{recursive:true,force:true});}
});
