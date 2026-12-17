import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import {gunzipSync} from 'node:zlib';
import test from 'node:test';
import {python} from './python.mjs';

const scripts=fileURLToPath(new URL('../skills/invaria-flow/scripts/',import.meta.url));
const loader=readFileSync(new URL('../skills/invaria-flow/templates/atlas-segments.js',import.meta.url),'utf8');
const options={skip:!python&&'需要 Python 3.12'};

// Exercise the transport independently of the CLI threshold. Only the checked-in
// loader runs in the JS harness. All report strings remain inert JSON.
const fixture=python&&JSON.parse(execFileSync(python,['-B','-X','utf8','-c',String.raw`
import copy,json,re
import atlas_segments as atlas
from pathlib import Path
template=(Path.cwd().parent/'templates'/'atlas.html').read_bytes()
file='业务/供货.py'
literal='库存 💳 </script><script>neverExecute()</script> &'
fn=lambda i: dict(id=file+'::f'+str(i),file=file,symbol='f'+str(i),params=[],calls=[],
    returns=[dict(line=i+3,value=literal)],branches=[dict(line=i+2,condition='可用')],
    cfg=dict(nodes=[dict(id='a',line=i+3,text=literal)],edges=[]),
    extension={'constructor': '保留', '__proto__': [None,False,0,'']})
functions=[fn(i) for i in range(atlas.GROUP+1)]
last=functions[-1]
last.update(assertions=[],responses=[{'text':'send(库存)'}],decorators=None,view={})
functions[0]['calls']=[
    dict(name='confirmed',line=3,target=last['id']),
    dict(name='ambiguous',line=4,target=last['id'],candidates=[last['id'],'x']),
    dict(name='candidate',line=5,candidates=['x'])]
report=dict(schema='invaria-analysis/1',functions=functions,unknown={'原始':literal},
    excerpts={file:{1:'',2:'可用',5:literal,14:'尾行'},'__proto__':{8:'源码'}},
    beforeExcerpts={file:{11:'旧版'}},sources={file:'abc'},entries=[],modules=[],findings=[])
original=copy.deepcopy(report)
html=atlas.render(template,report)
assert report==original and b'neverExecute' not in html
expected=json.loads(json.dumps(report))
assert atlas.restore(html)==expected
assert html==atlas.render(template,dict(reversed(list(expected.items()))))
tag=re.search(br'<script id="c0" type="application/json">[^<]*</script>',html)[0]
for broken in (html+tag,html.replace(tag,b''),html.replace(tag,tag.replace(b'>H4s',b'>!4s')),
               html.replace(b'id="searchTerms"',b'id="wrong"')):
    assert broken!=html
    try: atlas.restore(broken)
    except ValueError: pass
    else: raise AssertionError('broken transport accepted')
for invalid in (template.replace(atlas.JS_MARKER,b''),template+atlas.DATA_MARKER):
    try: atlas.render(invalid,report)
    except ValueError: pass
    else: raise AssertionError('missing or duplicate marker accepted')
blocks=dict(re.findall(r'<script id="([^"]+)" type="application/json">([^<]*)</script>',html.decode()))
print(json.dumps(dict(expected=expected,blocks=blocks)))
`],{cwd:scripts,windowsHide:true,timeout:20000,encoding:'utf8'}));

function open(blocks=fixture.blocks, stream=DecompressionStream){
  const requested=[];
  const document={getElementById(id){
    requested.push(id);
    if(Object.hasOwn(blocks,id))return {type:'application/json',textContent:blocks[id]};
  }};
  const ready=runInNewContext(loader+'\natlasSegments()',{
    document,DecompressionStream:stream,Blob,Response,Uint8Array,atob,TypeError,SyntaxError,DOMException
  });
  return {ready,requested};
}

test('segments preserve the full analysis, defer CFG and source, and reuse exact call objects',options,async()=>{
  const {ready,requested}=open();
  const api=await ready;
  const [first]=api.data.functions,last=api.data.functions.at(-1);
  const [link]=api.links(first);
  assert.equal(api.links(first).length,1);
  assert.equal(link.to,last);
  assert.equal(api.dangling(first),true);
  assert.equal(api.hasLine(first.file,1),true);
  assert.equal(api.hasLine(first.file,4),false);
  assert.equal(api.hasLine('__proto__',8),true);
  assert.equal(api.hasLine('constructor',8),false);
  assert.deepEqual(requested,['payload']);
  await api.render(()=>assert.equal(link.call,first.calls[0]),()=>true,{target:first});
  assert.equal(requested.length,3);
  assert(!requested.includes('c1')&&!requested.includes('searchTerms'));
  assert.equal((await api.source(first.file))[14],'尾行');
  await api.render(()=>assert.equal(api.searchTerms(last).at(-1),'可用'),()=>true,{search:true});
  assert(!requested.includes('c1'));
  let copy;
  await api.render(()=>{copy=JSON.parse(JSON.stringify(api.data));},()=>true,{});
  assert.deepEqual(copy,fixture.expected);
  assert.deepEqual([...requested].sort(),Object.keys(fixture.blocks).sort());
});

test('stale renders cannot commit and unrelated drawing errors keep their original identity',options,async()=>{
  const {ready,requested}=open();
  const api=await ready;
  let active=true;
  const calls=[];
  const pending=api.render(()=>calls.push('stale'),()=>active,{target:api.data.functions[0]});
  active=false;
  const current=api.render(()=>calls.push('current'),()=>true,{target:api.data.functions[0]});
  assert.deepEqual(await Promise.all([pending,current]),[false,true]);
  assert.deepEqual(calls,['current']);
  assert.equal(requested.filter(id=>id==='c0').length,1);
  const original=new TypeError('independent bug');
  await assert.rejects(api.render(()=>{throw original;},()=>true,{}),e=>e===original);
});

test('unsupported decoding, missing source, damaged index and damaged function report explicit failures',options,async()=>{
  const {blocks}=fixture;
  const plan=JSON.parse(gunzipSync(Buffer.from(blocks.payload,'base64')));
  const bad=error=>error.name==='AtlasSegmentError'&&!!error.message;
  await assert.rejects(open(blocks,null).ready,bad);
  await assert.rejects(open({...blocks,payload:'invalid!'}).ready,bad);
  const damaged=Buffer.from(blocks.c1,'base64');
  damaged[damaged.length-8]^=1; // Incorrect gzip CRC, still valid base64.
  const copy={...blocks,c1:damaged.toString('base64')};
  delete copy[plan.files.excerpts['__proto__']];
  const api=await open(copy).ready;
  await assert.rejects(api.source('__proto__'),bad);
  await assert.rejects(api.render(()=>assert.fail('must not draw'),()=>true,{target:api.data.functions.at(-1)}),bad);
  assert(await api.render(()=>assert.equal(api.data.functions[0].params.length,0),()=>true,{target:api.data.functions[0]}));
});
