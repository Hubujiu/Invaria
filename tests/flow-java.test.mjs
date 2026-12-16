import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = process.env.INVARIA_TEST_PYTHON || join(root,'output/saleor-runtime/Scripts/python.exe');
const probe = spawnSync(runtime, ['-B','--version'], { cwd: root, stdio: 'ignore' });
const check = (title,fn) => test(title,{skip: probe.error?.code === 'ENOENT' && 'Python unavailable'},fn);
const evaluate = `
import json,sys
sys.path.insert(0,'skills/invaria-flow/scripts')
from java_index import scan_java
fixtures = json.load(sys.stdin)
print(json.dumps([scan_java(**item) for item in fixtures],ensure_ascii=False))
`;

function parse(...sources) {
  const input = JSON.stringify(sources.map((text,index) => ({
    path:'后端/Module '+index+'/src/payments/Account.java',text
  })));
  return JSON.parse(execFileSync(runtime,['-B','-X','utf8','-c',evaluate],
    {cwd:root, input, encoding:'utf8', timeout:15000}));
}
const method = (result, qualified) => {
  const found = result.methods.find(m => m.qualified === qualified);
  assert.ok(found,'missing method '+qualified);
  return found;
};

check('an entity instance monitor stays on its declared method and never widens to the caller',()=>{
  const [r]=parse(`package store;
import jakarta.persistence.*;
@MappedSuperclass abstract class Persistent<T> {}
@Entity(name = "Seat")
@Table(name="event_seats", schema = "venue")
public class Seat extends Persistent<Long> implements Comparable<Seat>, Serializable {
  private int available;
  public synchronized boolean reserve(int count) {
    if (count > available) return false;
    available -= count;
    return true;
  }
}
class OrderService {
  private final Seat seat;
  public boolean submit(int count) {
    check();
    if (!seat.reserve(count)) return false;
    return save();
  }
}`);
  assert.equal(r.path,'后端/Module 0/src/payments/Account.java');
  assert.equal(r.language,'java');
  assert.equal(r.package,'store');
  const entity=r.classes[1];
  assert.deepEqual([entity.line,entity.end,entity.extends],[6,13,'Persistent<Long>']);
  assert.deepEqual(entity.implements,['Comparable<Seat>','Serializable']);
  assert.deepEqual([entity.entity,entity.table,entity.schema],[true,'event_seats','venue']);
  assert.deepEqual(entity.annotations,['Entity','Table']);
  assert.equal(entity.annotationDetails[1].line,5);
  const reserve=method(r,'Seat.reserve'), order=method(r,'OrderService.submit');
  assert.equal(reserve.guards.length,1);
  const g=reserve.guards[0];
  assert.deepEqual([g.kind,g.monitor,g.scope,g.line,g.end],['synchronized','this','method',8,12]);
  assert.ok(reserve.branches.every(b=>b.guards.includes(g.id)));
  assert.deepEqual(reserve.branches.map(b=>b.value||b.condition),['count > available','false','true']);
  assert.deepEqual(order.guards,[]);
  assert.deepEqual(order.calls.map(c=>c.name),['check','reserve','save']);
  assert.deepEqual(order.calls.map(c=>c.guards),[[],[],[]]);
  assert.deepEqual([order.calls[1].receiver,order.calls[1].receiverType],['seat','Seat']);
  assert.equal(order.branches[0].condition,'!seat.reserve(count)');
});

check('a service transaction, a local monitor and another method monitor retain distinct boundaries',()=>{
  const [r]=parse(`class Ledger {
  static synchronized void write() { persist(); }
}
class Submit {
  @org.springframework.transaction.annotation.Transactional(
    propagation = Propagation.REQUIRES_NEW,
    rollbackFor = {StockException.class, IllegalArgumentException.class})
  public Result submit(Ledger ledger) throws StockException, Timeout {
    check();
    synchronized (locks.forUser()) {
      ledger.write();
      synchronized (this.guard) { if (failed()) throw new StockException(); }
    }
    return deliver();
  }
}`);
  const write=method(r,'Ledger.write');
  assert.equal(write.guards[0].monitor,'Ledger.class');
  const submit=method(r,'Submit.submit');
  assert.deepEqual(submit.throws,['StockException','Timeout']);
  const [tx,user,local]=submit.guards;
  assert.deepEqual([tx.kind,tx.declaredOn,tx.propagation,tx.sourceLine,tx.line,tx.end],
    ['transaction','method','REQUIRES_NEW',5,8,15]);
  assert.equal(tx.requiresVerification,true);
  assert.equal(tx.arguments.rollbackFor,'{StockException.class, IllegalArgumentException.class}');
  assert.equal(user.monitor,'locks.forUser()');
  assert.deepEqual([user.line,user.end],[10,13]);
  assert.deepEqual([local.monitor,local.line,local.end],['this.guard',12,12]);
  const guards=name=>submit.calls.find(c=>c.name===name).guards;
  assert.deepEqual(guards('check'),[tx.id]);
  assert.deepEqual(guards('forUser'),[tx.id]);
  assert.deepEqual(guards('write'),[tx.id,user.id]);
  assert.deepEqual(guards('failed'),[tx.id,user.id,local.id]);
  assert.deepEqual(guards('deliver'),[tx.id]);
  assert.equal(submit.calls.find(c=>c.name==='write').receiverType,'Ledger');
  assert.equal(submit.branches.find(b=>b.kind==='throw').exception,'StockException');
});

check('class defaults, method overrides, JTA and proxy self-invocations remain explicit',()=>{
  const [r]=parse(`@Transactional(readOnly = true)
class Invoice {
  Invoice() { init(); }
  void outer() { this.charge(); refund(); }
  @Transactional(propagation = Propagation.NOT_SUPPORTED)
  void charge() { audit(); }
  @jakarta.transaction.Transactional(Transactional.TxType.REQUIRES_NEW)
  public void refund() { issue(); }
  @Transactional(propagation=Propagation.SUPPORTS)
  void maybe() {}
  @Transactional(propagation=Propagation.NEVER)
  void forbid() {}
  static class Detached { void run() { print(); } }
}`);
  const outer=method(r,'Invoice.outer');
  assert.deepEqual(method(r,'Invoice.Invoice').guards,[]);
  assert.deepEqual([outer.guards[0].declaredOn,outer.guards[0].sourceLine,
    outer.guards[0].propagation,outer.guards[0].arguments.readOnly],['class',1,'REQUIRED','true']);
  assert.ok(outer.calls.every(c=>c.selfInvocation && c.transactionProxyRisk));
  assert.ok(r.warnings.some(w=>w.includes('self-invocation')));
  const charge=method(r,'Invoice.charge');
  assert.equal(charge.guards.length,1);
  assert.deepEqual([charge.guards[0].declaredOn,charge.guards[0].effect],['method','suspend']);
  assert.equal(method(r,'Invoice.refund').guards[0].propagation,'REQUIRES_NEW');
  assert.equal(method(r,'Invoice.maybe').guards[0].effect,'optional');
  assert.equal(method(r,'Invoice.forbid').guards[0].effect,'forbid');
  assert.deepEqual(method(r,'Invoice.Detached.run').guards,[]);
});

check('catch outside and catch inside a monitor preserve different exception-path scopes',()=>{
  const [r]=parse(`class Jobs {
  boolean submit(Worker worker) {
    try {
      synchronized (worker) {
        try { worker.run(); }
        catch (Temporary e) { throw e; }
      }
    } catch (Invalid | Temporary failed) {
      report(failed);
      return false;
    } finally { clean(); }
    return true;
  }
}`);
  const m=method(r,'Jobs.submit');
  const [guard]=m.guards;
  const caught=m.branches.filter(b=>b.kind==='catch');
  assert.deepEqual(caught.map(b=>[b.exception,b.variable,b.guards]),[
    ['Temporary','e',[guard.id]],['Invalid | Temporary','failed',[]]
  ]);
  assert.deepEqual(m.branches.filter(b=>b.kind==='return').map(b=>[b.line,b.value]),[[10,'false'],[12,'true']]);
  assert.deepEqual(m.calls.map(c=>c.guards),[[guard.id],[],[]]);
  assert.equal(m.branches.find(b=>b.kind==='throw').value,'e');
  assert.equal(m.branches.find(b=>b.kind==='finally').line,11);
  assert.equal(m.guards.filter(g=>g.kind==='transaction').length,0);
});

check('single-line statements, switch arms and loop exits stay independently inspectable',()=>{
  const [r]=parse(`boolean decide(int x) {
    for (Item item : items) { if (item.skip()) continue; else count(item); }
    do { x--; } while (x > 10);
    while (x > 0) { if (ready()) break; x--; }
    switch (x) {
      case 1, 2 -> { return true; }
      default -> { throw new IllegalStateException("bad"); }
    }
  }`);
  const m=method(r,'decide');
  assert.equal(m.owner,'');
  assert.deepEqual(m.branches.map(b=>b.kind),
    ['for','if','continue','else','do','while','if','break','switch','case','return','default','throw']);
  assert.equal(m.branches.find(b=>b.kind==='do').condition,'x > 10');
  assert.equal(m.branches.find(b=>b.kind==='case').condition,'1, 2');
  assert.equal(m.branches.find(b=>b.kind==='else').condition,'!(item.skip())');
  assert.equal(m.branches.at(-1).exception,'IllegalStateException');
  assert.ok(m.branches.every(b=>b.end>=b.line&&b.label));
});

check('conditional outcomes retain their values and receivers respect local shadowing',()=>{
  const [r]=parse(`class Router {
  MainStore store;
  Result choose(boolean local) {
    { Cache store = open(); store.visit(); this.store.visit(); }
    return (local
      ? store.write("a:b")
      : retry());
  }
}`);
  const m=method(r,'Router.choose');
  assert.deepEqual(m.calls.filter(c=>c.name==='visit'||c.name==='write').map(c=>c.receiverType),
    ['Cache','MainStore','MainStore']);
  assert.deepEqual(m.branches[0].alternatives.map(a=>[a.condition,a.value,a.line]),
    [['local','store.write("a:b")',6],['!(local)','retry()',7]]);
});

check('comments, escaped strings, text blocks, anonymous classes and callbacks do not invent flow',()=>{
  const [r]=parse(String.raw`// @Transactional class Ghost {}
/* @Entity @Table(name="other") class Mist { synchronized void run() {} } */
class Real {
  String title = "quoted \" @Transactional synchronized(m) { remove(); }";
  String html = """
      class Fake {
        @Transactional void checkout() { pay(); }
      }
    """;
  // @Transactional
  void work() {
    char c = '}';
    /* synchronized(this) { wrong(); } */
    Runnable a = () -> { synchronized (this) { later(); } };
    queue.submit(() -> asynchronous());
    Listener b = new Listener() { public void changed() { notifyAll(); } };
    real();
  }
}`);
  assert.deepEqual(r.classes.map(c=>c.name),['Real']);
  assert.deepEqual(r.methods.map(m=>m.name),['work']);
  const m=method(r,'Real.work');
  assert.deepEqual(m.guards,[]);
  assert.deepEqual(m.branches,[]);
  assert.deepEqual(m.calls.map(c=>c.name),['submit','Listener','real']);
  assert.ok(r.warnings.length>0);
});

check('symbolic table names, unresolved scopes and broken syntax do not become claims',()=>{
  const [plain,empty,invalid]=parse(
    '@Entity @Table(name=Names.ASSET) class Asset { void move() { run(); } }',
    '// just a note', 'class Asset { void move() { synchronized(this) { run(); }');
  assert.equal(plain.classes[0].table,'');
  assert.ok(plain.warnings.length>0);
  assert.deepEqual(plain.methods[0].guards,[]);
  for(const r of [empty,invalid]){
    assert.deepEqual(r.classes,[]);
    assert.deepEqual(r.methods,[]);
    assert.ok(Array.isArray(r.warnings));
  }
  assert.ok(invalid.warnings.length>0);
});

check('a single JDK atomic update does not cover arguments, later persistence or a same-named wrapper',()=>{
  const [r,custom]=parse(`import java.util.concurrent.atomic.AtomicLong;
class Wallet {
  private final AtomicLong balance = new AtomicLong();
  long debit() {
    long now = balance.addAndGet(calculateDebit());
    publish(now);
    return now;
  }
}`,`class AtomicLong { long addAndGet(long n) { return n; } }
class Wallet { void debit(AtomicLong balance) { balance.addAndGet(3); } }`);
  const m=method(r,'Wallet.debit');
  assert.equal(m.guards.length,1);
  const [guard]=m.guards;
  assert.deepEqual([guard.kind,guard.scope,guard.operation,guard.receiver,guard.line,guard.end],
    ['atomic','call','addAndGet','balance',5,5]);
  assert.deepEqual(m.calls.map(c=>[c.name,c.guards]),
    [['addAndGet',[guard.id]],['calculateDebit',[]],['publish',[]]]);
  assert.deepEqual(m.branches[0].guards,[]);
  assert.deepEqual(method(custom,'Wallet.debit').guards,[]);
});

check('typed enhanced-for receivers stay local to braced and unbraced bodies, without hiding this.field',()=>{
  const [r]=parse(`class Checkout {
  Batch stock;
  void submit() {
    for (final Stock stock : stock.items()) {
      if (stock.reserve(1)) this.stock.log();
    }
    stock.finish();
    for (Other stock : stock.alternatives()) stock.reserve(2);
    stock.close();
  }
}`);
  const m=method(r,'Checkout.submit');
  assert.deepEqual(m.calls.map(c=>[c.name,c.receiverType]),[
    ['items','Batch'],['reserve','Stock'],['log','Batch'],['finish','Batch'],
    ['alternatives','Batch'],['reserve','Other'],['close','Batch']
  ]);
});

check('a process pool can scan files with the same class name without sharing a monitor or an annotation',()=>{
  const source=`
import sys,json
from concurrent.futures import ProcessPoolExecutor
sys.path.insert(0,'skills/invaria-flow/scripts')
from java_index import scan_java
files = ["class Work { synchronized void run() {} }", "class Work { void run() {} }",
         "@Transactional class Work { void run() {} }"]
with ProcessPoolExecutor(max_workers=2) as pool:
    results = pool.map(scan_java, files, ["a/Work.java", "b/Work.java", "c/Work.java"])
    print(json.dumps([[r["path"], [g["kind"] for g in r["methods"][0]["guards"]]] for r in results]))
`;
  const result=execFileSync(runtime,['-B','-X','utf8','-c',source],
    {cwd:root,encoding:'utf8',timeout:15000});
  assert.deepEqual(JSON.parse(result),[
    ['a/Work.java',['synchronized']],['b/Work.java',[]],['c/Work.java',['transaction']]
  ]);
});
