import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { root } from '../lib/repository.mjs';
import { project } from '../model/saleor.mjs';
import { transactions } from '../model/transactions.mjs';
import { saleorSnapshot } from './saleor-snapshot.mjs';

// Deterministic artifact checks for the normal offline test suite. The live
// two-session experiment is deliberately an explicit scripts/prove-locks.py run.
const read = file => readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n');
const archive = file => JSON.parse(gunzipSync(readFileSync(join(root, 'vendor', file))));
const sha = text => createHash('sha256').update(text).digest('hex');
const proof = JSON.parse(read('vendor/saleor-locks.json'));
const { transaction, payment, race, rollback, rejected, dbError } = proof.observations;
const conflict = '55P03';
const callbacks = ['order_created', 'send_order_confirmation'];
const free = ['free', 'free'];
const allLocked = [conflict, conflict];
const targetOnly = [conflict, 'free'];
const noRows = [0, 0, 0];
const newRows = [1, 1, 1];

test('lock proof uses the pinned migrations, source files, runner and disposable cluster helper', () => {
  const db = archive('saleor-postgres.json.gz');
  const index = saleorSnapshot();
  assert.equal(proof.ok, true);
  assert.equal(proof.pin, project.pin);
  assert.equal(proof.pin, index.rev);
  assert.equal(proof.pin, db.pin);
  assert.equal(proof.engine, db.engine);
  assert.equal(proof.migrations, db.migrations);
  assert.ok(proof.migrations > 0);
  assert.match(proof.django, /^\d+\.\d+/);
  assert.match(proof.scope, /complete_checkout.*支付网关.*未覆盖 GraphQL/);
  assert.match(proof.method, /FOR UPDATE NOWAIT.*55P03/);
  assert.doesNotMatch(JSON.stringify(proof), /postgres(?:ql)?:\/\/|127\.0\.0\.1|password|secret_key|@example\.test/i);
  assert.equal(proof.runner, 'scripts/prove-locks.py');
  assert.equal(sha(read(proof.runner)), proof.runnerHash);
  assert.deepEqual(Object.keys(proof.helpers).sort(), ['scripts/saleor_database.py', 'scripts/saleor_env.py']);
  for (const [file, hash] of Object.entries(proof.helpers)) assert.equal(sha(read(file)), hash, file);
  const refs = proof.cases.flatMap(c => c.source);
  assert.deepEqual([...new Set(refs.map(s => s.file))].sort(), Object.keys(proof.inputs).sort());
  const checkout = join(root, 'output', 'sources', 'saleor');
  for (const [file, hash] of Object.entries(proof.inputs)) {
    assert.match(file, /^saleor\/[a-z_]+\/[a-z_]+\.py$/);
    assert.ok(index.files.includes(file), file);
    const text = existsSync(join(checkout, '.git'))
      ? execFileSync('git', ['--no-replace-objects', 'show', proof.pin + ':' + file],
        { cwd: checkout, encoding: 'utf8', windowsHide: true }).replaceAll('\r\n', '\n')
      : index.code[file];
    assert.ok(text, file);
    assert.equal(sha(text), hash, file);
    if (index.code[file]) assert.equal(sha(index.code[file]), hash, file + ' offline copy');
    const lines = text.split('\n');
    for (const ref of refs.filter(r => r.file === file)) {
      assert.ok(ref.label && ref.match && Number.isInteger(ref.line));
      assert.equal(lines[ref.line - 1]?.trim(), ref.match, file + ':' + ref.line);
    }
  }
});

test('each case points to existing checkout branches, groups, sources and captured runs', () => {
  assert.equal(new Set(proof.cases.map(c => c.id)).size, proof.cases.length);
  assert.equal(proof.cases.length, 9);
  const seen = new Set();
  for (const c of proof.cases) {
    assert.equal(c.chain, 'checkout');
    assert.equal(c.ok, true, c.id);
    assert.ok(c.title && c.summary && c.paths.length && c.groups.length && c.models.length);
    assert.ok(c.steps.length >= 2 && c.source.length && c.runs.length);
    for (const step of c.steps) {
      assert.ok(['A', 'B'].includes(step.actor) && step.action && step.observed, c.id);
    }
    for (const run of c.runs) {
      assert.ok(proof.observations[run]?.events.length, run);
      const branch = ['payment', 'rejected', 'dbError'].includes(run) ? 'payment' : 'transaction';
      assert.ok(c.paths.includes(branch), c.id);
      seen.add(run);
    }
    for (const branch of c.paths) {
      const path = transactions[c.chain].paths.find(p => p.id === branch);
      assert.ok(path, branch);
      for (const group of c.groups) assert.ok(path.groups.some(g => g.id === group), c.id + '/' + group);
    }
  }
  assert.deepEqual([...seen].sort(), Object.keys(proof.observations).sort());
});

test('target row locks survive successful savepoint release until the order commits on both branches', () => {
  for (const run of [transaction, payment]) {
    assert.deepEqual(run.reprice, allLocked);
    assert.deepEqual(run.afterReprice, free);
    assert.deepEqual(run.checkoutLocks, targetOnly);
    assert.equal(run.beforeStock, 'free');
    assert.deepEqual(run.stockLocks, targetOnly);
    assert.deepEqual(run.stockSavepointRelease, allLocked);
    assert.equal(run.allocatedBeforeCommit, 0);
    assert.deepEqual(run.uncommittedRows, noRows);
    assert.deepEqual(run.rowsBeforeCommit, noRows);
    assert.deepEqual(run.rowsAfterExit, newRows);
    assert.equal(run.allocatedAfterExit, 2);
    assert.equal(run.stockAfterExit, 'free');
    assert.equal(run.checkoutAfterExit, 'missing');
    assert.deepEqual(run.callbacks, callbacks);
    assert.deepEqual(run.events.slice(-10), [
      'lockCheckout', 'insertOrder', 'insertLine', 'beforeStock', 'lockStock',
      'insertAllocation', 'stockSavepointReleased', ...callbacks, 'returnOrder',
    ]);
  }
});

test('a competing stock update and an injected outer rollback leave no partial order or callback', () => {
  assert.equal(race.competitorWrites, 1);
  assert.deepEqual(race.events.slice(-6), [
    'insertLine', 'beforeStock', 'competitorCommitted', 'lockStock',
    'stockSavepointRolledBack', 'insufficientStock',
  ]);
  assert.deepEqual(race.stockSavepointRollback, [conflict, 'free']);
  assert.equal(race.quantityAfterExit, 1);
  assert.deepEqual(rollback.pendingBeforeAbort, callbacks);
  assert.deepEqual(rollback.localBeforeAbort, newRows);
  assert.deepEqual(rollback.peerBeforeAbort, noRows);
  assert.equal(rollback.localCheckoutBeforeAbort, false);
  assert.equal(rollback.peerCheckoutBeforeAbort, conflict);
  assert.deepEqual(rollback.events.slice(-2), ['abortAfterDelete', 'rolledBack']);
  for (const run of [race, rollback]) {
    assert.deepEqual(run.rowsAfterExit, noRows);
    assert.deepEqual(run.callbacks, []);
    assert.equal(run.checkoutAfterExit, 'free');
    assert.equal(run.stockAfterExit, 'free');
    assert.equal(run.allocatedAfterExit, 0);
  }
});

test('payment runs distinguish committed preparation and rejection from a database rollback', () => {
  for (const run of [payment, rejected, dbError]) {
    assert.deepEqual(run.prepareLocks, targetOnly);
    assert.deepEqual(run.afterPrepare, free);
    assert.equal(run.payLock, conflict);
    assert.equal(run.paymentLock, conflict);
    assert.deepEqual(run.gatewayLocks, [conflict, conflict, 'free']);
    assert.deepEqual(run.gatewayReserved, [2]);
    assert.deepEqual(run.events.slice(2, 7), ['lockPrepare', 'prepareCommitted', 'lockPay', 'lockPayment', 'gateway']);
  }
  assert.deepEqual(payment.afterPay, free);
  assert.deepEqual(payment.events.slice(7, 9), ['payCommitted', 'lockCheckout']);
  for (const run of [rejected, dbError]) {
    assert.equal(run.markerBeforeExit, false);
    assert.equal(run.paymentAfterExit, 'free');
    assert.equal(run.checkoutAfterExit, 'free');
    assert.deepEqual(run.rowsAfterExit, noRows);
    assert.deepEqual(run.callbacks, []);
  }
  assert.deepEqual(rejected.afterPay, free);
  assert.deepEqual(rejected.events.slice(-2), ['payCommitted', 'validationError']);
  assert.equal(rejected.markerAfterExit, true);
  assert.equal(rejected.startedAfterExit, false);
  assert.equal(dbError.dbError, '22012');
  assert.equal(dbError.afterPay, undefined);
  assert.deepEqual(dbError.events.slice(-2), ['gateway', 'databaseError']);
  assert.equal(dbError.markerAfterExit, false);
  assert.equal(dbError.startedAfterExit, true);
});
