import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {javaPython, javaPythonReason, python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const setup = String.raw`
import sys
sys.path.insert(0, "skills/invaria-flow/scripts")
import java_index
from java_index import index_java_tree, method_signature, scan_java
from syntax_tree import parse_source, walk

def one(source):
    return scan_java(source, "后端/订单.java")
`;
function check(name, code, runtime = javaPython, flags = []) {
  test(name, {skip: runtime ? false : javaPythonReason}, () => {
    const result = execFileSync(runtime, ['-I', '-B', ...flags, '-X', 'utf8', '-c', setup + code + '\nprint("OK")'], {
      cwd: root, timeout: 15000, encoding: 'utf8'
    });
    assert.equal(result.trim(), 'OK');
  });
}

check('Java domain evidence reuses the original CST byte ranges and counts Unicode source columns', String.raw`
text = 'class 仓库 {\r\n  /*📚*/ @Transactional public synchronized int 预约() { return 保存(); }\r\n}'
raw = text.encode()
tree = parse_source('java', raw)
decl, = [n for n in walk(tree.root_node) if n.type == "method_declaration"]
expected, = one(text)["methods"]

def forbid(*args):
    raise AssertionError("reparsed a tree")

java_index.parse_source = forbid
by_span, warnings = index_java_tree(tree.root_node, "后端/订单.java")
assert not warnings and list(by_span) == [(decl.start_byte, decl.end_byte)]
method = by_span[decl.start_byte, decl.end_byte]
assert method == expected
assert raw[decl.start_byte:decl.end_byte].decode().startswith("@Transactional")
row = text.splitlines()[1]
assert method["line"] == 2 and method["column"] == row.index("预约") + 1
assert method["endColumn"] == len(row)
call, = method["calls"]
assert row[call["column"]-1:call["endColumn"]] == "保存()"
assert call["guards"] == ["g1", "g2"]
`);

check('declared overload keys keep array dimensions, generics and varargs across parameter renames',String.raw`
text = """
interface Store<T> extends Source<T>, Sink<T> {
  <K> T[] get(@Named final Map<String, List<K[]>> index, String names[], int... ids) throws IO, Other;
}
class Catalog {
  Catalog(String[][] names) {}
  int lookup(Catalog this, String[] names) { return 1; }
  int lookup(int[] ids) { return 2; }
}
"""
row = one(text)
assert not row["warnings"]
get, ctor, strings, ints = row["methods"]
assert row["classes"][0]["parents"] == ["Source<T>", "Sink<T>"]
assert get["throws"] == ["IO", "Other"] and get["returnType"] == "T[]"
assert method_signature(get) == {"qualified":"Store.get", "constructor":False,
                                  "types":["Map<String, List<K[]>>", "String[]", "int..."]}
assert method_signature(ctor) == {"qualified":"Catalog.Catalog", "constructor":True, "types":["String[][]"]}
assert method_signature(strings)["types"] == ["String[]"]
assert method_signature(ints)["types"] == ["int[]"]
assert method_signature(get) == method_signature(one(text.replace("names", "titles"))["methods"][0])
for unknown in [None, {}, {**get,"parameters":None}, {**get,"parameters":[{"type":"List<…"}]}]:
    assert method_signature(unknown) is None
`);

check('classic for, resources and catch variables stop shadowing an atomic field at their boundaries',String.raw`
row = one("""
import java.util.concurrent.atomic.AtomicInteger;
class Store {
  AtomicInteger stock;
  void run() {
    for (Counter stock = open(); stock.ready(); stock.advance()) stock.incrementAndGet();
    stock.incrementAndGet();
    try (Resource stock = open()) { stock.incrementAndGet(); }
    catch (Failure stock) { stock.incrementAndGet(); }
    finally { stock.incrementAndGet(); }
    stock.getAndAdd(compute());
  }
}
""")
m, = row["methods"]
assert [c["receiverType"] for c in m["calls"] if c["name"]=="incrementAndGet"] == [
    "Counter","AtomicInteger","Resource","Failure","AtomicInteger"]
assert [(g["operation"],g["line"]) for g in m["guards"]] == [
    ("incrementAndGet",7), ("incrementAndGet",10), ("getAndAdd",11)]
assert m["calls"][-1]["name"]=="compute" and not m["calls"][-1]["guards"]
`);

check('a chained invocation has one constructor and separate method calls in source order',String.raw`
method, = one("""
class Report {
  String display() {
    return new StringBuilder(prefix()).append(name()).append("/* not a comment */").toString();
  }
}
""")["methods"]
calls = method["calls"]
assert [(c["kind"],c["name"]) for c in calls] == [
    ("constructor","StringBuilder"), ("method","prefix"), ("method","append"),
    ("method","name"), ("method","append"), ("method","toString")]
assert calls[2]["receiver"] == "new StringBuilder(prefix())"
assert calls[4]["arguments"] == ['"/* not a comment */"']
assert calls[-1]["expression"] == method["branches"][0]["value"]
`);

check('Java annotation evidence requires a compatible name and rejects custom imports and non-constant table names',String.raw`
row = one("""
import custom.Transactional;
import custom.Table;
@foreign.Entity @Table(name="decoy")
class Payment {
  @Transactional void first() { work(); }
  @jakarta.transaction.Transactional(jakarta.transaction.Transactional.TxType.MANDATORY)
  void second() { work(); }
}
@jakarta.persistence.Entity @jakarta.persistence.Table(name="billing" + suffix)
class Bill {}
""")
entity, bill = row["classes"]
assert entity["annotations"]==["Entity","Table"] and not entity["entity"] and not entity["table"]
assert bill["entity"] and not bill["table"]
first, second = row["methods"]
assert first["annotations"]==["Transactional"] and not first["guards"]
assert second["guards"][0]["effect"]=="existing-only" and row["warnings"]
`);

check('nested type and generic shadows stay within the source scope of each declaration',String.raw`
row = one("""
import java.util.concurrent.atomic.AtomicInteger;
import org.springframework.transaction.annotation.Transactional;
class Decoy {
  @interface Transactional {}
  static class AtomicInteger { int getAndIncrement() { return 1; } }
  @Transactional void fake(AtomicInteger n) { n.getAndIncrement(); }
}
class Real {
  AtomicInteger n;
  @Transactional void update() { n.getAndIncrement(); }
  <AtomicInteger extends Decoy.AtomicInteger> void local(AtomicInteger n) {
    n.getAndIncrement();
    this . n.getAndIncrement();
  }
}
""")
_, fake, update, local = row["methods"]
assert not fake["guards"]
assert [g["kind"] for g in update["guards"]] == ["transaction", "atomic"]
assert [c["guards"] for c in local["calls"]] == [[], ["g1"]]
`);

check('syntax damage at package or enclosing class boundaries cannot authorize a local recovery',String.raw`
for source in ["package p..x; class A { void go(){ run(); } }",
               "class A { void go(){ run(); }",
               r"class A { // \u000a synchronized void go(){ run(); } }"]:
    row=one(source)
    assert row["warnings"] and not row["classes"] and not row["methods"],row
source="class A { void before(){} void broken(){ if (x) return } void after(){} }"
root=parse_source("java",source.encode()).root_node
methods,warnings=index_java_tree(root,"A.java")
assert [r["name"] for r in methods.values()]==["before","after"]
assert len(warnings)==1 and warnings[0]["file"]=="A.java" and warnings[0]["line"]==1
assert "方法" in warnings[0]["message"]
`);

check('a skipped overload blocks only compatible calls in the same owner and static context',String.raw`
text = """class Counter {
  @Transactional static int take(String item) { return 1; }
  int take(int units) { return (units; }
  static int byKey() { return take("tea"); }
  int local() { return take(2); }
}
class Other {
  @Transactional int take(int units) { return units; }
  int local() { return take(2); }
}"""
row = one(text)
mapped, warnings = index_java_tree(parse_source("java", text.encode()).root_node, "后端/订单.java")
assert list(mapped.values()) == row["methods"]
valid, static, local, other, caller = row["methods"]
assert valid["incompleteOverloads"] == [dict(line=3,static=False,varargs=False,arity=1)]
assert not any("incompleteOverloads" in m for m in (static,local,other,caller))
assert any(w["line"] == 5 and "重载" in w["message"] for w in warnings)
for m in [static,caller]:
    assert m["calls"][0]["selfInvocation"] and m["calls"][0]["transactionProxyRisk"]
assert not local["calls"][0]["selfInvocation"] and not local["calls"][0]["transactionProxyRisk"]
unknown = one(text.replace("take(int units) { return (units;", "take(int units { return units;"))
valid, static, *_ = unknown["methods"]
assert valid["incompleteOverloads"] == [dict(line=3,static=None,varargs=None,arity=None)]
assert not static["calls"][0]["selfInvocation"]
`);

check('spread arity includes the final slot and never collapses an overload to a unique call',String.raw`
text = """class Ledger {
  @Transactional int debit(String key, String lot) { return 1; }
  int debit(int... amounts) { return amounts.length; }
  int test() { return debit(1, 2) + debit() + debit(1, 2, 3); }
}
record Pack(String key, int... prices) { Pack { check(prices); } }
"""
fixed, spread, test, compact = one(text)["methods"]
assert "varargs" not in fixed and "varargs" not in test
assert spread["varargs"] is True and compact["varargs"] is True
assert method_signature(compact)["types"] == ["String", "int..."]
assert [c["selfInvocation"] for c in test["calls"]] == [False,True,True]
assert not any(c["transactionProxyRisk"] for c in test["calls"])
damaged = one(text.replace("return amounts.length;", "return (amounts.length;"))
fixed, test, compact = damaged["methods"]
assert fixed["incompleteOverloads"] == [dict(line=3,static=False,varargs=True,arity=1)]
assert not test["calls"][0]["selfInvocation"]
`);

check('a missing Java grammar fails explicitly even for apparently simple declarations', String.raw`
try:
    one("class Work { void save(){} }")
except RuntimeError as error:
    assert "java" in str(error) and "requirements-universal.txt" in str(error)
else:
    raise AssertionError("Unexpected fallback")
`, python, ['-S']);
