import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = process.env.INVARIA_UNIVERSAL_PYTHON || [
  join(root, 'output/universal/venv/bin/python'),
  join(root, 'output/universal/venv/Scripts/python.exe'),
  python,
].filter(Boolean).find(p => spawnSync(p, ['-I', '-B', '-c', 'import tree_sitter'],
  {cwd:root, timeout:5000, windowsHide:true}).status === 0);
const check = (title, run) => test(title,
  {skip:runtime ? false : '需要 requirements-universal.txt 中的 Tree-sitter 解析器'}, run);

function inspect(files) {
  const script = `
import json, sys, tempfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, 'skills/invaria-flow/scripts')
import facts_universal as adapter, java_index, syntax_tree
from collect_facts import validate
files = json.load(sys.stdin)
assert adapter.parser_for is syntax_tree.parser_for
seen = []
class ObservedParser:
    def __init__(self, grammar, versions):
        self.parser = syntax_tree.parser_for(grammar, versions)
        self.language = self.parser.language
    def parse(self, raw):
        tree = self.parser.parse(raw)
        seen.append(tree.root_node)
        return tree

java = java_index.index_java_tree
def check_root(root, path):
    assert root == seen[-1], path
    return java(root, path)

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    for name, source in files.items():
        path = root / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_bytes(source.encode('utf8'))
    with patch.object(adapter, 'parser_for', ObservedParser), patch.object(java_index, 'index_java_tree', check_root), \\
         patch.object(java_index, 'parse_source', side_effect=AssertionError('duplicate parse')):
        result = adapter.analyze(root, list(files))
    assert len(seen) == sum(Path(name).name != "go.mod" for name in files)
    validate(result, {k:v.split('\\n') for k,v in files.items()})
    # Independent reference calls happen only after releasing the one-parse probe.
    result['javaReference'] = {name:java_index.scan_java(source,name)['methods']
                               for name,source in files.items() if name.endswith('.java')}
    print(json.dumps(result))
`;
  return JSON.parse(execFileSync(runtime, ['-I','-B','-X','utf8','-c',script],
    {cwd:root, input:JSON.stringify(files), encoding:'utf8', timeout:20000, windowsHide:true}));
}

function fn(doc, symbol) {
  const row = doc.functions.find(f => f.symbol === symbol);
  assert.ok(row, 'missing '+symbol);
  return row;
}

check('CST identifiers survive comments and grouping, while type-only imports and local shadows have no imported targets', () => {
  const doc = inspect({
    'rules.ts': `
      export function choose(x:boolean){if(x)return 'OK';return 'DEFER'}
      function relay(x:boolean){return choose(x)}
      export {relay as decide}
      export default choose
    `,
    'desk.ts': `
      import * as rules from './rules'
      import {choose as route, decide} from './rules'
      import selected from './rules'
      export function place(x:boolean) {
        const state=(rules /* ignored() */ .choose)(x)
        if (state === 'OK') return 1
      }
      export function shadow(obj:any) {const {judge:route}=obj;return route(true)}
      export function param({judge:route}:any) {return route(true)}
      export function local() {function route(){return 0} return route()}
      export function byAlias() {return decide(true)}
      export function main() {return selected(false)}
      export function optional(x:boolean) {return rules?.choose?.(x)}
      export function dynamic(x:any){return x["choose"](1)}
      export function verify(){assert /* ignored() */ .equal(1,1)}
    `,
    'types.ts': `
      import type {choose as a} from './rules'
      import {type choose as b} from './rules'
      function invalidUse(){a(true);b(false)}
    `,
  });
  assert.deepEqual(fn(doc,'place').calls.map(c => [c.name,c.target]), [['rules.choose','rules.ts::choose']]);
  assert.deepEqual(doc.findings.map(r => [r.function,r.value,r.confidence]), [['desk.ts::place','DEFER','candidate']]);
  for (const name of ['invalidUse','shadow','param','dynamic'])
    assert.ok(fn(doc,name).calls.every(c => !c.target), name);
  assert.equal(fn(doc,'local').calls[0].target,'desk.ts::local.route');
  assert.equal(fn(doc,'byAlias').calls[0].target,'rules.ts::relay');
  assert.equal(fn(doc,'main').calls[0].target,'rules.ts::choose');
  assert.equal(fn(doc,'optional').calls[0].optional,true);
  assert.equal(fn(doc,'verify').assertions.length,1);
});

check('CST operators, interpolation and guarded patterns distinguish values from expression text', () => {
  const doc = inspect({
    'names.js': [
      'function tag(x){ if(x) return "\${name}"; return "DEFER" }',
      'function ui(x){const v = tag(x); if (v === "\${name}") return "ok"}',
      'function template(x){ if(x) return `\${name}`; return "DEFER" }',
      'function view(x){const v = template(x); if (v === "\${name}") return "ok"}',
      'function mixed(x){if(x) return 1; return "DEFER"}',
      'function strict(x){const v=mixed(x); if (v === 1 /* == */) return "ok"}',
      'function loose(x){const v=mixed(x); if (v == 1 /* === */) return "ok"}',
    ].join('\n'),
    'display.py': 'def guarded(x):\n    match x:\n        case -1: return 0\n        case _ if valid(x): return 1\n',
    'guard.rs': 'fn filter(v:i32)->i32 {match v {0=>1, _ if allowed(v)=>2, _=>3}}',
    'Desk.cs': 'class Desk {int Next(int x) => x switch {1=>2, _ when Valid(x)=>3, _=>4};}',
  });
  assert.deepEqual(doc.findings.map(r=>[r.function,r.value]).sort(),
    [['names.js::strict','DEFER'],['names.js::ui','DEFER']]);
  for (const [symbol, value, fallback, guard] of [
    ['guarded','-1',false,'valid'], ['filter','0',true,'allowed'], ['Desk.Next','1',true,'Valid'],
  ]) {
    const {branches,calls,cfg} = fn(doc,symbol);
    assert.deepEqual(branches[0].cases,[value]);
    assert.equal(branches[0].default,fallback);
    assert.deepEqual(calls.map(c => c.name),[guard]);
    assert.equal(cfg,undefined);
  }
});

check('CST receiver and alias components exclude type arguments and comments in six grammars', () => {
  const doc = inspect({
    'pkg/rules.py': 'def judge(): return True\n',
    'queue.py': 'import pkg . rules as gate\ndef run(): return (gate . judge)()\n',
    'go.mod': 'module demo/desk\n',
    'store/work.go': 'package store\nfunc Accept() error {return nil}',
    'cache.go': `package desk
      import a "demo/desk/store"
      type Cache[T any] struct{}
      func (c * /* log */ Cache[T]) Read() error {return c /* tag */ . Save()}
      func (c Cache[T]) Save() error {return a /* tag */ .Accept()}`,
    'Q.cs': 'class Q {static int Pick<T>() => 1; int Test() => Q /* tag */ .Pick<int>();}',
    'front.rs': 'struct Slot<T>(T); impl<T> Slot<T>{fn pick<K>()->i32 {1} fn read()->i32 {Self /* tag */ ::pick::<i32>()}}',
    'Book.java': `class Book<T>{
      private /* public */ int pick(){return 1;}
      public int show(){return (this) /* tag */ .pick();}
      int first(java.util.List<Book<String>> xs){for (Book<String> row : xs) row.pick();return 0;}
      int deferred(){return make().pick();}
    }`,
    'view.ts': 'class View {go(self:any){self.read()} read(){return 1}}',
  });
  for (const [caller,target] of [
    ['run','pkg/rules.py::judge'], ['Cache.Read','cache.go::Cache.Save'], ['Cache.Save','store/work.go::Accept'],
    ['Q.Test','Q.cs::Q.Pick'], ['Slot.read','front.rs::Slot.pick'], ['Book.show','Book.java::Book.pick'],
    ['Book.first','Book.java::Book.pick'],
  ]) assert.equal(fn(doc,caller).calls[0].target,target,caller);
  assert.equal(fn(doc,'Book.pick').public,false);
  assert.ok(fn(doc,'Book.deferred').calls.every(c => !c.target));
  assert.ok(!fn(doc,'View.go').calls[0].target);
});

check('Java guards follow byte spans, including constructors and same-line overloads, without adding edges', () => {
  const fixture = name => readFileSync(join(root,'examples/stock-java',name),'utf8');
  const doc = inspect({
    'Stock.java':fixture('Stock.java'), 'Checkout.java':fixture('Checkout.java'),
    'Box.java':`// 字符列与 UTF-8 字节位置不同
      final class Box {
        Box() { synchronized(this) { initialize(); } }
        void hold(int x) {} synchronized void hold(String x) { call(); }
        static synchronized void process() { call(); }
        void use(){hold(1);}
      }
      record Unit(int id) { Unit { synchronized(this) {check();} } }`,
  });
  for (const [file, methods] of Object.entries(doc.javaReference)) {
    const fns = doc.functions.filter(f => f.file === file);
    assert.deepEqual(fns.map(f => f.guards || []),methods.map(m => m.guards));
    assert.deepEqual(fns.map(f => f.javaSignature),methods.map(m => ({
      qualified:m.qualified,constructor:m.constructor,types:m.parameters.map(p => p.type),
    })));
  }
  for (const name of ['Checkout.submit','Box.hold','Box.use']) assert.equal(fn(doc,name).guards,undefined);
  for (const name of ['Stock.reserve','Stock.available','Box.Box','Box.hold#2','Unit.Unit'])
    assert.equal(fn(doc,name).guards[0].monitor,'this');
  assert.equal(fn(doc,'Box.process').guards[0].monitor,'Box.class');
  assert.deepEqual(fn(doc,'Checkout.submit').calls.map(c => c.target),['Stock.java::Stock.reserve']);
  assert.ok(!fn(doc,'Box.use').calls[0].target);
  assert.equal(fn(doc,'Box.use').calls[0].candidates.length,2);
});

check('qualified class calls require an unshadowed, explicitly static declaration at this site', () => {
  const doc = inspect({
    'orders.py': `
class Ticket:
    @staticmethod
    def seal(v): return v
    def display(self): return self
def good_py(): return Ticket.seal("A")
def shadow_py(Ticket): return Ticket.seal("A")
def import_py():
    import external as Ticket
    return Ticket.seal("A")
def instance_py(): return Ticket.display("A")
def dynamic_py(choice): return choice.seal("A")
`,
    'wrapped.py': `
def staticmethod(f): return external(f)
class Batch:
    @staticmethod
    def seal(v): return v
def decorated(): return Batch.seal("A")
`,
    'patched.py': `
class Shelf:
    @staticmethod
    def reserve(v): return v
    reserve = something_else
def replaced(): return Shelf.reserve(1)
`,
    'seats.js': `
class Row {
  static seal(v){return v}
  normal(v){return v}
  static get dispatch(){return factory()}
}
function good_js(){return Row.seal(1)}
function shadow_js(Row){return Row.seal(1)}
function local_js(obj){const {Row} = obj; return Row.seal(1)}
function closure_js(){const Row=()=>0;return Row.seal(1)}
function instance_js(){return Row.normal(1)}
function getter_js(){return Row.dispatch(1)}
class Patched {static run(x){return x}}
Patched.run = other
function patched_js(){return Patched.run(1)}
`,
  });
  assert.equal(fn(doc,'good_py').calls[0].target,'orders.py::Ticket.seal');
  assert.equal(fn(doc,'good_js').calls[0].target,'seats.js::Row.seal');
  for (const name of ['shadow_py','import_py','instance_py','dynamic_py','decorated','replaced',
                      'shadow_js','local_js','closure_js','instance_js','getter_js','patched_js'])
    assert.ok(!fn(doc,name).calls[0].target,name);
});

check('a Go generic conversion shape becomes a call only with unique declaration, matching arity and no shadow', () => {
  const doc = inspect({
    'work/types.go': `package work
type Label[T any] string
func source() string {return "ready"}
func dispatch[T any](v T) T {return v}
func transform[T,U any](v T) T {return v}
func pair[T any](x, y T) T {return x}
`,
    'work/use.go': `package work
func relay() string {return dispatch[string]("v")}
func convert() Label[int] {return Label[int](source())}
func shadowed() string {type dispatch[T any] string;return string(dispatch[int]("v"))}
func unrelated(dispatch any) {dispatch[string]("v")}
func wrong() {transform[string]("v");pair[int](1)}
func fromOther(){external.dispatch[string]("v")}
`,
    'remote/other.go': 'package remote\nfunc other(){dispatch[string]("v")}',
    'repeat/a.go': 'package repeat\nfunc dispatch[T any](v T) T {return v}\nfunc uncertain(){dispatch[string]("v")}',
    'repeat/b.go': 'package repeat\nfunc dispatch[T any](v T) T {return v}',
    'clash/a.go': 'package clash\nfunc dispatch[T any](v T) T {return v}\nfunc conflict(){dispatch[string]("v")}',
    'clash/b.go': 'package clash\ntype dispatch[T any] string',
  });
  assert.deepEqual(fn(doc,'relay').calls.map(c => c.target),['work/types.go::dispatch']);
  assert.deepEqual(fn(doc,'convert').calls.map(c => c.target),['work/types.go::source']);
  for (const name of ['shadowed','unrelated','wrong','fromOther','other','uncertain','conflict'])
    assert.ok(!fn(doc,name).calls.some(c => c.name === 'dispatch' || c.name === 'transform' || c.name === 'pair'), name);
});

check('Go import spelling comes from the declared package, and rebinding a Python import revokes the edge', () => {
  const doc = inspect({
    'go.mod': 'module example/project\n',
    'fees/v2/policy.go': 'package ledger\nfunc Audit() bool { return true }',
    'api.go': `package desk
import "example/project/fees/v2"
func Good(){ledger.Audit()}
func Unknown(){v2.Audit()}
func Loop(xs []any){for _, ledger := range xs {ledger.Audit()}}`,
    'other.py': 'def fetch(): return True\n',
    'new.py': 'from other import fetch as load\nload = proxy\ndef invoke(): return load()\n',
  });
  assert.equal(fn(doc,'Good').calls[0].target,'fees/v2/policy.go::Audit');
  for (const name of ['Unknown','Loop','invoke']) assert.ok(!fn(doc,name).calls[0].target,name);
});

check('a damaged Java overload cannot manufacture a unique edge, including calls in another file', () => {
  const source = {
    'Recovery.java': `package review;
class Recovery {
  synchronized int reserve(String sku) {return 1;}
  int reserve(int n) {return (n;}
  int submit(){return reserve(2);}
  int direct(){return this.reserve(2);}
  int valid(){return inspect();}
  int inspect(){return 1;}
}`,
    'Caller.java': `package review;
class Caller {
  int byObject(java.util.List<Recovery> rows) {
    for (Recovery row:rows) return row.reserve(2);
    return 0;
  }
  int byClass(){return Remote.reserve(2);}
  int separate(){return Other.reserve(2);}
}`,
    'Remote.java': `package review;
class Remote {
  static int reserve(String sku){return 1;}
  static int reserve(int n){return (n;}
}
class Other {static int reserve(int n){return n;}}`,
  };
  const doc = inspect(source);
  assert.equal(fn(doc,'Recovery.reserve').guards[0].monitor,'this');
  assert.equal(doc.functions.filter(f => f.symbol.startsWith('Recovery.reserve')).length,1);
  for (const [symbol, target] of [
    ['Recovery.submit','Recovery.java::Recovery.reserve'], ['Recovery.direct','Recovery.java::Recovery.reserve'],
    ['Caller.byObject','Recovery.java::Recovery.reserve'], ['Caller.byClass','Remote.java::Remote.reserve'],
  ]) {
    const caller = fn(doc,symbol), [call] = caller.calls;
    assert.ok(!call.target,symbol);
    assert.deepEqual(call.candidates,[target]);
    assert.ok(doc.diagnostics.some(d => d.file === caller.file && d.line === call.line &&
      /同名重载声明不完整/.test(d.message)),symbol);
  }
  assert.equal(fn(doc,'Recovery.valid').calls[0].target,'Recovery.java::Recovery.inspect');
  assert.equal(fn(doc,'Caller.separate').calls[0].target,'Remote.java::Other.reserve');
  const repaired = inspect({'Recovery.java':source['Recovery.java'].replace('return (n;','return n;')});
  assert.equal(fn(repaired,'Recovery.submit').calls[0].candidates.length,2);
  assert.ok(!repaired.diagnostics.some(d => /重载声明不完整/.test(d.message)));
});

check('damaged Java overloads respect declared arity, varargs and explicit static context', () => {
  const doc = inspect({'Review.java': `
class Review {
  int combine(String first, String second){return 1;}
  int combine(int... items){return (items.length;}
  int spread(){return combine(1,2);}
  int read(int n){return n;}
  int read(String first, String second){return (1;}
  int single(){return read(1);}
  static int convert(String key){return 1;}
  int convert(int n){return (n;}
  static int staticOnly(){return convert("ok");}
}`});
  assert.ok(!fn(doc,'Review.spread').calls[0].target);
  assert.equal(fn(doc,'Review.single').calls[0].target,'Review.java::Review.read');
  assert.equal(fn(doc,'Review.staticOnly').calls[0].target,'Review.java::Review.convert');
});

check('live exports, re-exports and catch bindings do not point to stale or unrelated functions', () => {
  const doc = inspect({
    'policy.js': `
function initial() {return "first"}
function replacement() {return "later"}
function stable() {return "fixed"}
export {initial as choose, stable as retry}
initial = replacement
function unrelated(stable){stable = replacement}
`,
    'barrel.js': 'function hidden(){return false}\nexport {hidden} from "./origin.js"',
    'origin.js': 'export function hidden(){return true}',
    'desk.js': `
import {choose, retry} from './policy'
import {hidden} from './barrel'
export function print(){return choose()}
export function load(){return hidden()}
export function ordinary(){return retry()}
export function recover(work) {
  try { work() }
  catch (retry) { retry() }
  return retry()
}
`,
  });
  assert.ok(!fn(doc,'print').calls[0].target);
  assert.ok(!fn(doc,'load').calls[0].target);
  assert.equal(fn(doc,'ordinary').calls[0].target,'policy.js::stable');
  assert.deepEqual(fn(doc,'recover').calls.map(c => [c.name,c.target]),
    [['work',undefined],['retry',undefined],['retry','policy.js::stable']]);
});

check('closure lookup checks enclosing parameters and siblings before imports, and exits range scope', () => {
  const doc = inspect({
    'clock.ts': 'function remote() {return 1}\nexport {remote as now}',
    'ui.ts': `
import {now} from "./clock"
function ordinary(){return now()}
function custom(now: () => number){return () => () => now()}
function byLocal(){function now(){return 2} return () => now()}
function byImport(){return () => now()}
`,
    'go.mod': 'module example.org/desk\n',
    'reports/v2/read.go': 'package reports\nfunc Read() int{return 1}',
    'main.go': `package desk
import "example.org/desk/reports/v2"
type Reader interface { Read() int }
func WithSource(reports Reader) func() int {return func() int {return reports.Read()}}
func Ordinary() int {return reports.Read()}
func Collect(items []Reader) int {
  for _, reports := range items { reports.Read() }
  return reports.Read()
}`,
  });
  const nested = owner => doc.functions.filter(f => f.anonymous && f.symbol.startsWith(owner+'.'))
      .flatMap(f=>f.calls).map(c=>c.target);
  assert.deepEqual(nested('custom'),[undefined]);
  assert.deepEqual(nested('byLocal'),['ui.ts::byLocal.now']);
  assert.deepEqual(nested('byImport'),['clock.ts::remote']);
  assert.deepEqual(nested('WithSource'),[undefined]);
  assert.equal(fn(doc,'ordinary').calls[0].target,'clock.ts::remote');
  assert.equal(fn(doc,'Ordinary').calls[0].target,'reports/v2/read.go::Read');
  assert.deepEqual(fn(doc,'Collect').calls.map(c => c.target),[undefined,'reports/v2/read.go::Read']);
});

const guardedSave = `class Store {
  String save() {
    if (closed()) return "BLOCK";
    try {
      stage();
      flush();
    } catch (Duplicate ex) {
      if (!isDuplicate(ex)) {
        throw ex;
      }
      reject();
      return "EDIT";
    }
    archive();
    return "OK";
  }
}`;

check('Java try summary has one candidate exception edge, distinct exits and location-independent conditions', () => {
  const doc = inspect({'Store.java':guardedSave});
  const save = fn(doc,'Store.save'), {cfg} = save;
  assert.equal(cfg.visualOnly,true);
  assert.match(cfg.limitations[0],/未核实抛出位置、异常类型匹配/);
  assert.deepEqual(doc.diagnostics.map(d => [d.line,d.message]), [[4,cfg.limitations[0]]]);
  const nodes = new Map(cfg.nodes.map(n => [n.id,n]));
  const links = cfg.edges.map(e => [nodes.get(e.from).line, nodes.get(e.to).line, e.kind, e.confidence]);
  assert.deepEqual(links.filter(e => e[3]),[[4,7,'catch','candidate']]);
  assert.deepEqual(links.filter(e => e[0] === 4 && !e[3]),[[4,5,'body',undefined]]);
  assert.ok(links.some(e => e[0] === 6 && e[1] === 14 && e[2] === 'next'));
  assert.ok(links.every(e => ![9,12,15].includes(e[0])));
  assert.deepEqual(save.returns.map(r => [r.kind,r.value,r.line,nodes.get(r.node).line]), [
    ['return','BLOCK',3,3], ['raise','ex',9,9], ['return','EDIT',12,12], ['return','OK',15,15],
  ]);
  assert.deepEqual(save.calls.map(c => c.name),['closed','stage','flush','isDuplicate','reject','archive']);
  assert.match(save.returns[1].condition,/catch \(Duplicate ex\).*?!isDuplicate\(ex\)/);
  assert.match(save.returns[2].condition,/catch \(Duplicate ex\).*?!\(!isDuplicate\(ex\)\)/);
  assert.match(save.returns[3].condition,/!\(closed\(\)\).*try 正常完成/);
  assert.doesNotMatch(save.calls[1].condition,/正常完成/);
  assert.equal(save.calls.at(-1).condition,save.returns[3].condition);
  const shifted = fn(inspect({'Store.java':guardedSave.replace('    try {','    // explanation\n    try {')}),'Store.save');
  for (const kind of ['calls','branches','returns'])
    assert.deepEqual(shifted[kind].map(r => r.condition),save[kind].map(r => r.condition));
  assert.equal(shifted.returns.at(-1).line,16);
});

check('complex Java exception regions and other languages retain the conservative no-CFG fallback', () => {
  const cases = {
    emptyBody:'try {} catch (A e) {return;}',
    emptyHandler:'try {save();} catch (A e) {}',
    fallsThrough:'try {save();} catch (A e) {log(e);} finish();',
    conditional:'try {save();} catch (A e) {if (known(e)) return;}',
    multiple:'try {save();} catch (A e) {return;} catch (B e) {return;}',
    union:'try {save();} catch (A | B e) {return;}',
    cleanup:'try {save();} catch (A e) {return;} finally {close();}',
    resource:'try (Session session = open()) {session.save();} catch (A e) {return;}',
    nested:'try {try {save();} catch (B b) {return;}} catch (A e) {return;}',
    nestedCatch:'try {save();} catch (A e) {try {warn();} catch (B b) {return;} return;}',
    twice:'try {save();} catch (A e) {return;} try {close();} catch (B e) {return;}',
    abrupt:'try {save(); throw failure();} catch (A e) {return;}',
    exits:'try {save(); return;} catch (A e) {return;}',
    branched:'try {if (open()) save();} catch (A e) {return;}',
  };
  const body = Object.entries(cases).map(([name,code]) => 'void '+name+'(){'+code+'}').join('\n');
  const doc = inspect({
    'Checks.java':'class Checks {\n'+body+'\n}',
    'Desk.cs':'class Desk {void Save(){try {store();} catch (Failure e) {return;}}}',
    'client.js':'function submit(){try {store()} catch (e) {return false} return true}',
    'job.py':'def post():\n    try: store()\n    except Failure: return False\n    return True\n',
  });
  for (const name of [...Object.keys(cases).map(k => 'Checks.'+k),'Desk.Save','submit','post'])
    assert.equal(fn(doc,name).cfg,undefined,name);
  assert.ok(!doc.diagnostics.some(d => /候选异常边/.test(d.message)));
});

check('a candidate Java try graph cannot prove a result domain or a missing outcome in either direction', () => {
  const doc = inspect({'Orders.java':`
class Orders {
  String plain(boolean ok) {if (ok) return "OK"; return "DEFER";}
  String uncertain(){try {work();} catch (Failure ex) {return "DEFER";} return "OK";}
  void usesUncertain(){switch (uncertain()) {case "OK": return;}}
  void guarded(boolean ok) {
    try {work();} catch (Failure ex) {throw ex;}
    switch (plain(ok)) {case "OK": return;}
  }
  void control(boolean ok){switch (plain(ok)) {case "OK": return;}}
}`});
  assert.equal(fn(doc,'Orders.uncertain').cfg.visualOnly,true);
  assert.equal(fn(doc,'Orders.guarded').cfg.visualOnly,true);
  assert.equal(fn(doc,'Orders.usesUncertain').calls[0].target,'Orders.java::Orders.uncertain');
  assert.equal(fn(doc,'Orders.guarded').calls.at(-1).target,'Orders.java::Orders.plain');
  assert.deepEqual(doc.findings.map(r => [r.function,r.value]),[['Orders.java::Orders.control','DEFER']]);
});

check('the CLI strict gate retains Java candidate catch limitations', t => {
  const work = mkdtempSync(join(tmpdir(),'invaria-try-'));
  t.after(() => rmSync(work,{recursive:true,force:true,maxRetries:3}));
  const source = join(work,'source'), out = join(work,'report');
  mkdirSync(source);
  writeFileSync(join(source,'Store.java'),guardedSave);
  const result = spawnSync(runtime, ['-B','-E','-s','-X','utf8',join(root,'skills/invaria-flow/scripts/analyze.py'),
    source,'--engine','universal','--facts-only','--strict','--out',out],
    {cwd:root, encoding:'utf8',timeout:20000,windowsHide:true});
  if (result.error) throw result.error;
  assert.equal(result.status,3,result.stderr);
  const report = JSON.parse(readFileSync(join(out,'analysis.json'),'utf8'));
  assert.equal(report.diagnostics.length,1);
  assert.equal(report.diagnostics[0].message,fn(report,'Store.save').cfg.limitations[0]);
  assert.deepEqual(report.findings,[]);
});
