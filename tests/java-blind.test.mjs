import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {javaPython, javaPythonReason} from './python.mjs';

const scripts = fileURLToPath(new URL('../skills/invaria-flow/scripts/', import.meta.url));
const scan = `import json, sys
sys.path.insert(0, sys.argv[1])
from java_index import scan_java
print(json.dumps(scan_java(sys.stdin.read(), sys.argv[2])))`;

// These snippets are source data. No compiler, Spring or JVM is required.
function check(file, input, verify) {
  test('Java source evidence in ' + file, {skip: !javaPython && javaPythonReason}, () => {
    const raw = execFileSync(javaPython, ['-I', '-B', '-X', 'utf8', '-c', scan, scripts, file],
      {input, encoding: 'utf8', windowsHide: true, timeout: 15000});
    verify(JSON.parse(raw));
  });
}

const compact = s => s.replace(/\s+/g, '');
function type(row, name, kind, line) {
  const item = row.classes.find(c => c.qualified === name);
  assert.deepEqual([item?.kind, item?.line], [kind, line], name);
  return item;
}
function method(row, name, line, end) {
  const item = row.methods.find(m => m.qualified === name);
  assert.deepEqual([item?.line, item?.end], [line, end], name);
  return item;
}
function call(m, line, receiver, name, arity, ...scopes) {
  const c = m.calls.find(v => v.line === line && v.name === name);
  const label = `${m.qualified}:${line} ${name}`;
  assert.deepEqual([c?.receiver, c?.arity], [receiver, arity], label);
  const guards = c.guards.map(id => m.guards.find(g => g.id === id));
  assert.deepEqual(guards.map(g => g.kind).sort(), scopes.sort(), label);
  if (scopes.includes('atomic')) {
    const g = guards.find(g => g.kind === 'atomic');
    assert.deepEqual([g.sourceLine, g.receiver, g.operation, g.scope], [line, receiver, name, 'call']);
  }
  return c;
}
function transaction(m, line, on, propagation, effect) {
  const tx = m.guards.filter(g => g.kind === 'transaction');
  assert.deepEqual(tx.map(g => [g.sourceLine, g.declaredOn, g.propagation, g.effect, g.evidence, g.requiresVerification]),
    [[line, on, propagation, effect, 'declaration', true]], m.qualified);
}
function annotation(m, line, end, key, value) {
  const ann = m.annotationDetails.find(a => a.name === 'Transactional');
  assert.deepEqual([ann?.line, ann?.end, compact(ann?.arguments[key] || '')], [line, end, value]);
}
function monitor(m, line, end, scope, expression) {
  assert.ok(m.guards.some(g => g.kind === 'synchronized' && g.sourceLine === line && g.end === end &&
    g.scope === scope && compact(g.monitor) === expression), m.qualified);
}
function excludes(m, kind, line) {
  assert.ok(!m.guards.some(g => g.kind === kind && (!line || g.sourceLine === line)), m.qualified);
}

check('Crate.java', `package hub;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.springframework.transaction.annotation.*;

record Crate<K>(
    Map<K, List<Map<String, Integer>>> bins,
    AtomicInteger free
) {
    Crate {
        Objects.requireNonNull(bins);
        Objects.requireNonNull(free);
    }

    @Transactional(
        propagation = Propagation.REQUIRES_NEW,
        rollbackFor = {IllegalStateException.class, ArithmeticException.class})
    int take(K key, @SuppressWarnings("unused") Map<K, List<Map<String, Integer>>> rows, int units) {
        synchronized (Objects.requireNonNull(bins)) {
            rows.putIfAbsent(key, List.of(Collections.<String, Integer>emptyMap()));
            return free.addAndGet(Math.negateExact(units));
        }
    }

    int stage(K key, int units) {
        return this.take(key, bins, units);
    }
}
`, row => {
  const record = type(row, 'Crate', 'record', 6);
  for (const [key, line, expected] of [['bins', 7, 'Map<K,List<Map<String,Integer>>>'], ['free', 8, 'AtomicInteger']]) {
    const field = record.fields.find(f => f.name === key);
    assert.deepEqual([field?.line, compact(field?.type || '')], [line, expected]);
  }
  const init = method(row, 'Crate.Crate', 10, 13);
  assert.equal(init.constructor, true);
  excludes(init, 'transaction');
  for (const line of [11, 12]) call(init, line, 'Objects', 'requireNonNull', 1);
  const take = method(row, 'Crate.take', 18, 23);
  assert.deepEqual(take.parameters.map(p => p.name), ['key', 'rows', 'units']);
  assert.equal(compact(take.parameters[1].type), 'Map<K,List<Map<String,Integer>>>');
  assert.ok(take.parameters[1].annotations.includes('SuppressWarnings'));
  annotation(take, 15, 17, 'rollbackFor', '{IllegalStateException.class,ArithmeticException.class}');
  transaction(take, 15, 'method', 'REQUIRES_NEW', 'new');
  monitor(take, 19, 22, 'block', 'Objects.requireNonNull(bins)');
  call(take, 19, 'Objects', 'requireNonNull', 1, 'transaction');
  const inside = ['synchronized', 'transaction'];
  call(take, 20, 'rows', 'putIfAbsent', 2, ...inside);
  call(take, 20, 'List', 'of', 1, ...inside);
  call(take, 20, 'Collections', 'emptyMap', 0, ...inside);
  call(take, 21, 'free', 'addAndGet', 1, 'atomic', ...inside);
  call(take, 21, 'Math', 'negateExact', 1, ...inside);
  const stage = method(row, 'Crate.stage', 25, 27);
  excludes(stage, 'transaction');
  const self = call(stage, 26, 'this', 'take', 3);
  assert.equal(self.selfInvocation, true);
  assert.equal(self.transactionProxyRisk, true);
});

check('Ledger.java', `package hub;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.IntSupplier;
import org.springframework.transaction.annotation.*;

@Transactional(readOnly = true)
class Ledger {
    final AtomicInteger total = new AtomicInteger();

    @Transactional(propagation = Propagation.NOT_SUPPORTED)
    public synchronized int post(IntSupplier delta) {
        String notes = """
            synchronized (lock()) { total.compareAndSet(1, 2); }
            @Transactional void erase() { cancel(); }
            """;
        // total.getAndSet(0);
        class Preview {
            int estimate() { return total.get(); }
        }
        Runnable later = new Runnable() {
            public void run() { total.decrementAndGet(); }
        };
        Runnable next = () -> total.incrementAndGet();
        return total.addAndGet(delta.getAsInt());
    }

    static class Reporter {
        static synchronized int read(AtomicInteger n) {
            return n.get();
        }
    }

    int balance() {
        return total.get();
    }
}
`, row => {
  type(row, 'Ledger', 'class', 7);
  type(row, 'Ledger.Reporter', 'class', 27);
  const post = method(row, 'Ledger.post', 11, 25);
  annotation(post, 10, 10, 'propagation', 'Propagation.NOT_SUPPORTED');
  transaction(post, 10, 'method', 'NOT_SUPPORTED', 'suspend');
  monitor(post, 11, 25, 'method', 'this');
  call(post, 24, 'total', 'addAndGet', 1, 'atomic', 'synchronized', 'transaction');
  call(post, 24, 'delta', 'getAsInt', 0, 'synchronized', 'transaction');
  const effects = m => [...m.calls.map(c => c.line), ...m.guards.map(g => g.sourceLine)];
  for (const m of row.methods) assert.ok(![m.line, ...effects(m)].some(n => [13, 14, 16].includes(n)));
  // Nested declarations may be indexed separately. Their effects cannot be the caller's.
  assert.ok(!effects(post).some(n => [18, 21, 23].includes(n)));
  const read = method(row, 'Ledger.Reporter.read', 28, 30);
  monitor(read, 28, 30, 'method', 'Ledger.Reporter.class');
  call(read, 29, 'n', 'get', 0, 'synchronized');
  excludes(read, 'transaction');
  excludes(read, 'atomic');
  const balance = method(row, 'Ledger.balance', 33, 35);
  transaction(balance, 6, 'class', 'REQUIRED', 'join-or-start');
  call(balance, 34, 'total', 'get', 0, 'transaction');
  excludes(balance, 'atomic');
});

check('Relay.java', `package hub;
import java.util.concurrent.atomic.AtomicInteger;

class Relay {
    final AtomicInteger attempts = new AtomicInteger();

    record Window(int count) {
        int incrementAndGet() { return count + 1; }
    }

    int tally(Object input) {
        if (input instanceof Window attempts) {
            return attempts.incrementAndGet();
        }
        synchronized (guard(input)) {
            attempts.incrementAndGet();
        }
        /* attempts.compareAndSet(0, 1); */ return attempts.get();
    }

    Object guard(Object key) {
        return key == null ? this : key;
    }
}
`, row => {
  type(row, 'Relay', 'class', 4);
  type(row, 'Relay.Window', 'record', 7);
  method(row, 'Relay.Window.incrementAndGet', 8, 8);
  const tally = method(row, 'Relay.tally', 11, 19);
  const shadow = call(tally, 13, 'attempts', 'incrementAndGet', 0);
  assert.match(shadow.receiverType, /(?:^|\.)Window$/);
  excludes(tally, 'atomic', 13);
  monitor(tally, 15, 17, 'block', 'guard(input)');
  call(tally, 15, '', 'guard', 1);
  const update = call(tally, 16, 'attempts', 'incrementAndGet', 0, 'atomic', 'synchronized');
  const read = call(tally, 18, 'attempts', 'get', 0);
  for (const c of [update, read]) assert.match(c.receiverType, /(?:^|\.)AtomicInteger$/);
  const guard = tally.guards.find(g => g.kind === 'atomic' && update.guards.includes(g.id));
  assert.equal(guard.receiverType, 'java.util.concurrent.atomic.AtomicInteger');
  assert.ok(tally.guards.some(g => g.kind === 'synchronized' && g.sourceLine === 15 && guard.parents.includes(g.id)));
  excludes(tally, 'atomic', 18);
  excludes(method(row, 'Relay.guard', 21, 23), 'synchronized');
  assert.ok(!row.methods.some(m => m.calls.some(c => c.line === 18 && c.name === 'compareAndSet')));
});

check('LocalNames.java', `package hub;

class LocalNames {
    @interface Transactional {}
    static class AtomicInteger {
        int incrementAndGet() { return 1; }
    }

    @Transactional
    int preview(AtomicInteger local) {
        return local.incrementAndGet();
    }
}
`, row => {
  method(row, 'LocalNames.AtomicInteger.incrementAndGet', 6, 6);
  const preview = method(row, 'LocalNames.preview', 10, 12);
  call(preview, 11, 'local', 'incrementAndGet', 0);
  excludes(preview, 'transaction');
  excludes(preview, 'atomic');
});

check('Damaged.java', `package hub;
import java.util.concurrent.atomic.AtomicInteger;
import org.springframework.transaction.annotation.Transactional;

class Damaged {
    int before(AtomicInteger n) {
        return n.getAndIncrement();
    }
    int broken(AtomicInteger n) {
        return n.addAndGet(;
    }
    @Transactional
    public synchronized int after(AtomicInteger n) {
        return n.decrementAndGet();
    }
}
`, row => {
  const before = method(row, 'Damaged.before', 6, 8);
  call(before, 7, 'n', 'getAndIncrement', 0, 'atomic');
  const after = method(row, 'Damaged.after', 13, 15);
  transaction(after, 12, 'method', 'REQUIRED', 'join-or-start');
  monitor(after, 13, 15, 'method', 'this');
  call(after, 14, 'n', 'decrementAndGet', 0, 'atomic', 'synchronized', 'transaction');
  assert.ok(row.warnings.some(w => /(?:^|\D)10(?:\D|$)/.test(w)));
  assert.ok(!row.methods.some(m => m.calls.some(c => c.line === 10 && c.name === 'addAndGet')));
  for (const m of row.methods.filter(m => m.qualified === 'Damaged.broken')) excludes(m, 'atomic');
});
