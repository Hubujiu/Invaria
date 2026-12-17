// Seven independently frozen inputs. The analyzer reads these files as data only.
// Run with node --test tests/tree-sitter-cross.test.mjs and optional INVARIA_UNIVERSAL_PYTHON.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const cli=join(root,'skills/invaria-flow/scripts/analyze.py');
const runtime=process.env.INVARIA_UNIVERSAL_PYTHON || [
  join(root,'output/universal/venv/bin/python'),join(root,'output/universal/venv/Scripts/python.exe'),python,
].filter(Boolean).find(p=>spawnSync(p,['-I','-B','-c','import tree_sitter'],
  {cwd:root,timeout:5000,windowsHide:true}).status===0);

// Exact LF bytes of the pre-change blind sample. Do not derive expected locations from analyzer output.
const hashes={
  'signals.py':'ca48524ea528c9839290b355a503d73f6555c3f396c0a6d817a8c09016dc58e6',
  'signals.js':'da2a5eaabe660d06e3a9c1a0434bb1f3e38e19b3ff52149a2d23a0439e4b0363',
  'signals.ts':'7560e8fd65f93da060a93189bd470c791a0174c303c2403b87500bfbee3cff47',
  'Signals.java':'ea79516d1709a9700025618e242ed5dcf289529a456f38bdc624cdbadc540afe',
  'signals.go':'2e031740ded9218b860b330403ea5a3726a595bc9fb4f48272b72c4f68232120',
  'signals.rs':'49f27e77a603afe58f504380c8128ea2c6d21fbeb6d0c979784c966b1191bd0d',
  'Signals.cs':'a8d9a0c912323660732f3e77a135b6ae496990d87c9021f38a7a0129894425cd',
};
const consumers=[
  ['observe','plain','mode',true],['spread','spread','mode',true],
  ['annotated','comment','mode',true],['spaced','gap','mode',true],
  ['fixedAlert','plain','7',true],['fixedCold','plain','0',false],
  ['fixedComment','comment','0',false],['fixedCommentAlert','comment','7',true],
  ['covered','plain','mode',false],['otherwise','spread','mode',false],
];

function fixture(file) {
  const lang=file.split('.')[1], py=lang==='py', js=lang==='js', ts=lang==='ts';
  const java=lang==='java', cs=lang==='cs', go=lang==='go', rust=lang==='rs';
  const mode={ts:'mode: number',java:'int mode',cs:'int mode',go:'mode int',rs:'mode: i32'}[lang]||'mode';
  const note={ts:'note: string',java:'String note',cs:'string note',go:'note string',rs:'note: &str'}[lang]||'note';
  const callback={ts:'phase: (n: number) => string',java:'java.util.function.IntFunction<String> phase',
    cs:'System.Func<int,string> phase',go:'phase func(int) string',rs:"phase: fn(i32) -> &'static str"}[lang]||'phase';
  const echo={py:'def echo(value)',js:'static echo(value)',ts:'function echo<T>(value: T): T',
    java:'static <T> T echo(T value)',go:'func echo[T any](value T) T',rs:'fn echo<T>(value: T) -> T',cs:'static T echo<T>(T value)'};
  const relay={ts:'echo<string>',java:'Signals.<String>echo',go:'echo[string]',rs:'echo::<&str>',cs:'Signals.echo<string>'};
  const assign=name=>go?name+' := ': (py?'':js||ts?'const ':java?'String ':cs?'string ':'let ')+name+' = ';
  const suffix=go||py?'':';', comment=py?'#':'//', eq=js||ts?' === ':' == ';
  const lines=[],defs=new Map(),calls=[],dispatch=[],branches=new Map(),returns=new Map();
  let depth=0, active;
  const put=s=>lines.push(s?'    '.repeat(depth)+s:'');
  const open=s=>{const line=put(s+(py?':':' {'));depth++;return line;};
  const close=()=>{depth--;if(!py) put('}');};
  function method(name,args='',voidResult=false) {
    const sig=name+'('+args+')',type=voidResult?'void':java?'String':'string';
    const head=py?'def '+sig:js?'function '+sig:ts?'function '+sig+': '+type:
      go?'func '+sig+(voidResult?'':' string'):rust?'fn '+sig+(voidResult?'':" -> &'static str"):'static '+type+' '+sig;
    active=name;
    defs.set(name,open(name==='echo'?echo[lang]:head));
    branches.set(name,[]);returns.set(name,[]);
  }
  const end=()=>{close();put('');};
  function literal(value) {
    const line=put('return "'+value+'"'+suffix);
    returns.get(active).push([line,value]);
    return line;
  }
  function guard(expr,value) {
    branches.get(active).push(open('if '+(py||go||rust?expr:'('+expr+')')));
    const line=literal(value);close();return line;
  }
  if (go) {put('package signals');put('');}
  if (java||cs) open('class Signals');
  method('phase',mode);
  guard('mode'+eq+'0','COLD');
  const alarm=guard('mode'+eq+'7','ALARM');
  literal('READY');end();
  for (const [name,style,arg,gap] of consumers) {
    method(name,arg==='mode'?mode:'',true);
    const callLine=lines.length+1, lhs=assign('state');
    if (style==='plain') put(lhs+'phase('+arg+')'+suffix);
    else if (style==='gap') {
      if (py) {put(lhs+'(phase  # ignored: phase(0)');put('         ('+arg+'))');}
      else put(lhs+'phase /* not a call: phase(0) */ ('+arg+')'+suffix);
    } else {
      put(lhs+'phase(');
      if (style==='comment') put('    '+comment+' not an argument: phase(7), "READY"');
      put('    '+arg+(go?',':''));put(')'+suffix);
    }
    calls.push([name,callLine]);
    dispatch.push({name,callLine,line:lines.length+1,gap});
    const values=name==='covered'?['COLD','READY','ALARM']:['COLD','READY'];
    if (rust) { // Rust match requires exhaustiveness. Use a sequence of returning guards.
      for (const value of values) {open('if state == "'+value+'"');put('return;');close();}
      if (name==='otherwise') put('return;');
    } else {
      open(py?'match state':go?'switch state':'switch (state)');
      for (const value of values) {put('case "'+value+'":');put('    return'+suffix);}
      if (name==='otherwise') {put(py?'case _:':'default:');put('    return'+suffix);}
      close();
    }
    end();
  }
  method('quiet');
  put(comment+' if mode == 7 { return phase(7); }');
  put(assign(rust?'_note':'note')+'"if (mode == 7) return phase(7); else ghost()"'+suffix);
  if (go) put('_ = note');
  literal('READY');end();
  method('guard',note);guard('note'+eq+'"ghost() && phase(7) == ALARM"','LITERAL');literal('ORDINARY');end();
  if (py||js) open('class Codes');
  if (py) put('@staticmethod');
  method('echo');put('return value'+suffix);end();
  if (py||js) end();
  method('relay');const explicit=put('return '+(relay[lang]||'Codes.echo')+'("unit")'+suffix);end();
  method('nested',mode);const nested=put('return '+(py||js?'Codes.':'')+'echo(phase(mode))'+suffix);end();
  method('shadow',callback+', '+mode);put('return phase'+(java?'.apply':'')+'(mode)'+suffix);end();
  if (java||cs) close();
  const source=lines.join('\n')+'\n';
  return {file,source,defs,calls,dispatch,alarm,branches,returns,explicit,nested};
}

const fixtures=Object.keys(hashes).map(fixture);
test('the seven independent source snapshots retain their original bytes',()=>{
  for (const {file,source} of fixtures) assert.equal(createHash('sha256').update(source).digest('hex'),hashes[file],file);
});

function analyze(work,{file,source}) {
  const dir=mkdtempSync(join(work,file+'-')),out=dir+'-out';
  writeFileSync(join(dir,file),source);
  const result=spawnSync(runtime,['-B','-E','-s','-X','utf8',cli,dir,'--engine','universal','--facts-only','--out',out],
    {cwd:root,timeout:30000,encoding:'utf8',windowsHide:true});
  if (result.error) throw result.error;
  assert.equal(result.status,0,result.stderr);
  const data=JSON.parse(readFileSync(join(out,'analysis.json'),'utf8'));
  assert.deepEqual(data.sources,{[file]:createHash('sha256').update(source).digest('hex')});
  assert.deepEqual(data.skipped,[]);
  assert.deepEqual(data.engines.map(e=>e.name),['tree-sitter']);
  return data;
}

// Keep missing sites, unresolved calls and candidates distinct from a unique target.
function binding(call,target,label) {
  if (!call) return 'missing';
  if (call.target) {
    assert.equal(call.target,target,label);
    assert.ok((call.candidates||[]).every(id=>id===target),label);
    return 'resolved';
  }
  if (!call.candidates?.length) return 'unresolved';
  assert.ok(call.candidates.includes(target),label);
  return 'candidate';
}

test('seven grammars preserve direct calls, dispatch evidence and negative controls',
  {skip:runtime?false:'需要可选的 Tree-sitter 语法包'},t=>{
    const work=mkdtempSync(join(tmpdir(),'invaria-cross-'));
    t.after(()=>rmSync(work,{recursive:true,force:true,maxRetries:3}));
    const probes={resolved:[],candidate:[],unresolved:[],missing:[]};
    const total={definitions:0,direct:0,gaps:0,controls:0,shadows:0};
    for (const sample of fixtures) {
      const {file,defs,calls,dispatch,alarm,branches,returns,explicit,nested}=sample;
      const data=analyze(work,sample);
      const names=new Map(data.functions.map(f=>[f.symbol.split('.').at(-1),f]));
      assert.equal(data.functions.length,defs.size,file);
      for (const [name,line] of defs) {
        assert.equal(names.get(name)?.line,line,file+' '+name);
        total.definitions++;
      }
      for (const name of ['phase','quiet','guard']) {
        const f=names.get(name);
        assert.deepEqual(f.calls,[],file+' '+name+' decoy');
        assert.deepEqual(f.branches.map(b=>b.line),branches.get(name),file+' '+name);
        assert.deepEqual(f.returns.filter(r=>r.kind==='return').map(r=>[r.line,r.value]),returns.get(name),file+' '+name);
      }
      const phase=names.get('phase').id;
      for (const [name,line] of calls) {
        const f=names.get(name);
        assert.deepEqual(f.calls.map(c=>[c.name,c.line,c.target]),[['phase',line,phase]],file+' '+name);
        assert.equal(binding(f.calls[0],phase,name),'resolved');
        total.direct++;
      }
      const gaps=data.findings.filter(a=>a.kind==='unhandled-outcome');
      for (const {name,callLine,line,gap} of dispatch) {
        const actual=gaps.filter(a=>a.function===names.get(name).id);
        assert.equal(actual.length,Number(gap),file+' '+name);
        if (!gap) {total.controls++;continue;}
        const [a]=actual;
        assert.deepEqual([a.file,a.line,a.callLine,a.value,a.confidence],[file,line,callLine,'ALARM','candidate']);
        assert.ok(a.related.some(r=>r.file===file&&r.line===alarm),file+' '+name);
        total.gaps++;
      }
      assert.equal(gaps.length,6,file);
      const shadow=names.get('shadow');
      assert.equal(shadow.calls.length,1,file);
      assert.ok(!shadow.calls[0].target,file+' parameter shadows the local function');
      total.shadows++;
      const echo=names.get('echo').id,outer=names.get('nested').calls;
      assert.equal(outer.length,2,file);
      assert.ok(outer.every(c=>c.line===nested),file);
      assert.equal(binding(outer.find(c=>c.name==='phase'),phase,file),'resolved');
      assert.equal(binding(outer.find(c=>c.name.includes('echo')),echo,file),'resolved');
      const observed=names.get('relay').calls;
      assert.ok(observed.length<=1,file);
      if (observed.length) {
        assert.equal(observed[0].line,explicit,file);
        assert.ok(observed[0].name.includes('echo'),file);
      }
      probes[binding(observed[0],echo,file)].push(file);
    }
    assert.deepEqual(total,{definitions:119,direct:70,gaps:42,controls:28,shadows:7});
    t.diagnostic(JSON.stringify({total,qualifiedOrGeneric:probes}));
    assert.deepEqual(probes.resolved,Object.keys(hashes));
  });

// Later safety probes are scored separately from the frozen seven. Keep mutations in
// their own snapshots so a reassignment cannot mask a shadowing error in a different case.
const controls={
  'signals.py':[
    'class Codes:\n    @staticmethod\n    def echo(value): return value',
    'def probe(Codes): return Codes.echo("unit")',
    'def probe():\n    Other = Codes\n    return Other.echo("unit")',
    'def probe(replacement):\n    Codes.echo = replacement\n    return Codes.echo("unit")',
    'def probe(): return Codes().echo("unit")',
  ],
  'signals.js':[
    'class Codes { static echo(value) { return value; } }',
    'function probe(Codes) { return Codes.echo("unit"); }',
    'function probe() { const Other = Codes; return Other.echo("unit"); }',
    'function probe(replacement) { Codes.echo = replacement; return Codes.echo("unit"); }',
    'function probe() { return new Codes().echo("unit"); }',
  ],
  'signals.ts':[
    'function echo<T>(value: T): T { return value; }',
    'function probe(echo: <T>(s: T) => T): string { return echo<string>("unit"); }',
  ],
  'Signals.java':[
    'interface External { <T> T echo(T value); }\nclass Signals { static <T> T echo(T value) { return value; }',
    'static String probe(External external) { return external.<String>echo("unit"); } }',
  ],
  'signals.go':[
    'package signals\nfunc echo[T any](value T) T { return value }',
    'type tag[T any] string\nfunc probe() tag[string] { return tag[string]("unit") }',
    'func probe(echo map[int]func(string) string, k int) string { return echo[k]("unit") }',
  ],
  'signals.rs':[
    'fn echo<T>(value: T) -> T { value }\ntrait External { fn echo<T>(value: T) -> T; }',
    'fn probe<E: External>() -> &\'static str { E::echo::<&str>("unit") }',
  ],
  'Signals.cs':[
    'interface External { T echo<T>(T value); }\nclass Signals { static T echo<T>(T value) { return value; }',
    'static string probe(External external) { return external.echo<string>("unit"); } }',
  ],
};
test('qualified lookalikes, generic conversions and shadowed receivers create no direct edges',
  {skip:runtime?false:'需要可选的 Tree-sitter 语法包'},t=>{
    const work=mkdtempSync(join(tmpdir(),'invaria-cross-controls-'));
    t.after(()=>rmSync(work,{recursive:true,force:true,maxRetries:3}));
    let checked=0;
    for (const [file,[declaration,...bodies]] of Object.entries(controls)) {
      for (const body of bodies) {
        const data=analyze(work,{file,source:declaration+'\n'+body+'\n'});
        const probe=data.functions.find(f=>f.symbol.split('.').at(-1)==='probe');
        assert.ok(probe,body);
        assert.deepEqual(probe.calls.filter(c=>c.target),[],body);
        if (body.startsWith('type tag')) assert.deepEqual(probe.calls,[],body);
        checked++;
      }
    }
    assert.equal(checked,14);
  });
