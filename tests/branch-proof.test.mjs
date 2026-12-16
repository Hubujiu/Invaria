import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { root } from '../lib/repository.mjs';
import { project } from '../model/saleor.mjs';
import { transactions } from '../model/transactions.mjs';

// These checks only read saved records. Replaying the HTTP requests and
// creating a PostgreSQL cluster require an explicit prove-branches.py run.
const read = file => readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n');
const archive = key => JSON.parse(gunzipSync(readFileSync(join(root, 'vendor', 'saleor-' + key + '.json.gz'))));
const sha = text => createHash('sha256').update(text).digest('hex');
const proof = JSON.parse(read('vendor/saleor-branches.json'));
const routes = ['transaction', 'payment'];
const outcomes = ['success', 'shortage', 'race'];
const by = (path, branch) => proof.cases.find(c => c.path === path && c.branch === branch);

test('checkout branch evidence matches the pinned query, schema and scripts', () => {
  const pg = archive('postgres');
  const interfaces = JSON.parse(read('vendor/saleor-interfaces.json'));
  assert.equal(proof.pin, project.pin);
  assert.equal(pg.pin, proof.pin);
  assert.equal(interfaces.pin, proof.pin);
  assert.equal(proof.engine, pg.engine);
  assert.equal(proof.migrations, pg.migrations);
  assert.ok(proof.migrations > 0);
  assert.match(proof.django, /^\d+\.\d+/);
  assert.equal(proof.request, interfaces.ops.checkoutComplete.request);
  assert.equal(proof.endpoint, '/graphql/');
  assert.equal(proof.runner, 'scripts/prove-branches.py');
  assert.equal(sha(read(proof.runner)), proof.runnerHash);
  assert.deepEqual(Object.keys(proof.helpers).sort(), [
    'scripts/prove-locks.py', 'scripts/prove-quality.py', 'scripts/saleor_database.py', 'scripts/saleor_env.py',
  ]);
  for (const [file, hash] of Object.entries(proof.helpers)) assert.equal(sha(read(file)), hash, file);
  assert.equal(proof.ok, true);
  assert.match(proof.scope, /GraphQL.*checkoutComplete.*模拟.*未实际/);
  assert.match(proof.method, /第二个连接.*55P03/);
  assert.doesNotMatch(JSON.stringify(proof), /postgres(?:ql)?:\/\/|127\.0\.0\.1|password|secret_key|@example\.test/i);
});

test('every branch links to exact source lines, including the distinct stock error conversions', () => {
  const pack = archive('sources');
  assert.equal(pack.pin, proof.pin);
  const refs = proof.cases.flatMap(c => c.source);
  assert.deepEqual(Object.keys(proof.inputs).sort(), [...new Set(refs.map(s => s.file))].sort());
  for (const [file, hash] of Object.entries(proof.inputs)) {
    assert.match(file, /^saleor\/[a-z_/]+\.py$/);
    // The source pack can be rebuilt after adding branch cards. In a dev tree
    // the immutable archive is also available while that build is in progress.
    const source = pack.code[file] ?? execFileSync('git',
      ['--no-replace-objects', 'show', proof.pin + ':' + file],
      { cwd: join(root, 'output/sources/saleor'), encoding: 'utf8', windowsHide: true }).replaceAll('\r\n', '\n');
    assert.equal(sha(source), hash, file);
    const lines = source.split('\n');
    for (const ref of refs.filter(r => r.file === file)) {
      assert.ok(ref.label && ref.match && Number.isInteger(ref.line));
      assert.equal(lines[ref.line - 1]?.trim(), ref.match, file + ':' + ref.line);
    }
  }
  assert.deepEqual(transactions.checkout.paths.map(p => p.id), routes);
  assert.equal(proof.cases.length, routes.length * outcomes.length);
  for (const path of routes) for (const branch of outcomes) {
    const c = by(path, branch);
    assert.equal(c.id, path + '-' + branch);
    assert.ok(c.ok && c.title && c.summary && c.source.length > 0);
    assert.equal(c.trace[0], path);
    assert.equal(c.trace.at(-1), 'response');
    assert.equal(c.requested, 2);
    assert.equal(c.response.status, 200);
    assert.equal(c.response.confirmationNeeded, false);
    assert.equal(c.trace.includes('decreaseStock'), false);
    assert.ok(c.before.checkoutExists && !c.before.checkoutProcessing && !c.after.checkoutProcessing);
    for (const key of ['quantityAllocated', 'allocationCount', 'allocationQuantity',
      'orderCount', 'orderLineCount', 'reservationQuantity']) assert.equal(c.before[key], 0);
    assert.equal(c.before.orderStatus, null);
    if (branch === 'success') continue;
    assert.equal(c.response.order, false);
    assert.equal(c.response.errors.length, 1);
    const [error] = c.response.errors;
    assert.equal(error.field, null);
    assert.equal(error.code, 'INSUFFICIENT_STOCK');
    assert.match(error.message, /^Insufficient product stock: probe-\d+-main$/);
    assert.equal(c.after.checkoutExists, true);
    assert.equal(c.after.orderStatus, null);
    assert.equal(c.after.quantity, 1);
    for (const key of ['quantityAllocated', 'allocationCount', 'allocationQuantity', 'orderCount', 'orderLineCount'])
      assert.equal(c.after[key], 0);
    assert.equal(c.trace.includes('refundOrVoidRequested'), path === 'payment');
    assert.equal(c.trace.includes('orderCreated'), false);
    assert.equal(c.trace.includes('insertAllocation'), false);
    assert.ok(c.source.some(s => s.file === 'saleor/graphql/checkout/utils.py' && s.line === 14));
  }
});

test('successful checkout allocates two units without decrementing the seven physical units', () => {
  for (const path of routes) {
    const c = by(path, 'success');
    assert.equal(c.before.quantity, 7);
    assert.deepEqual(c.precheck, { requested: 2, available: 7, passed: true });
    assert.deepEqual(c.allocation, {
      lockedQuantity: 7, alreadyAllocated: 0, reserved: 0, available: 7, requested: 2,
      candidateQuantity: 2, shortages: [], allocations: [2], lockState: '55P03',
    });
    assert.equal(c.failure, null);
    assert.equal(c.response.order, true);
    assert.deepEqual(c.response.errors, []);
    assert.deepEqual(c.after, {
      quantity: 7, quantityAllocated: 2, allocationCount: 1, allocationQuantity: 2, orderCount: 1,
      orderLineCount: 1, orderStatus: path === 'payment' ? 'unfulfilled' : 'unconfirmed',
      checkoutExists: false, checkoutProcessing: false, reservationQuantity: 0,
    });
    assert.deepEqual(c.trace.slice(-10), [
      'allocateStocks', 'lockStock', 'allocationReady', 'insertAllocation', 'updateAllocated',
      'deleteCheckout', 'commit', 'orderCreated', 'confirmation', 'response',
    ]);
  }
});

test('precheck shortage reports one available unit and never invokes allocation or the gateway', () => {
  for (const path of routes) {
    const c = by(path, 'shortage');
    assert.equal(c.before.quantity, 1);
    assert.deepEqual(c.precheck, { requested: 2, available: 1, passed: false });
    assert.equal(c.allocation, null);
    assert.deepEqual(c.failure, {
      type: 'InsufficientStock', code: 'insufficient_stock', availableQuantity: 1, hasOrderLine: false,
    });
    assert.deepEqual(c.before, c.after);
    assert.deepEqual(c.trace, path === 'transaction' ? [
      'transaction', 'insertOrder', 'precheckFailed', 'insufficientStock', 'failureHandler',
      'rollback', 'toValidationError', 'graphqlErrors', 'response',
    ] : [
      'payment', 'precheckFailed', 'insufficientStock', 'toValidationError', 'failureHandler',
      'refundOrVoidRequested', 'commit', 'graphqlErrors', 'response',
    ]);
  }
});

test('allocation shortage discards the partial candidate and preserves the independent stock change', () => {
  for (const path of routes) {
    const c = by(path, 'race');
    assert.equal(c.before.quantity, 7);
    assert.deepEqual(c.precheck, { requested: 2, available: 7, passed: true });
    assert.deepEqual(c.allocation, {
      lockedQuantity: 1, alreadyAllocated: 0, reserved: 0, available: 1, requested: 2,
      candidateQuantity: 1, shortages: [0], allocations: [], lockState: '55P03',
    });
    // The zero in the exception is not the physical stock quantity.
    assert.deepEqual(c.failure, {
      type: 'InsufficientStock', code: 'insufficient_stock', availableQuantity: 0, hasOrderLine: true,
    });
    assert.equal(c.after.reservationQuantity, path === 'payment' ? 2 : 0);
    const competing = ['insertLine', 'allocateStocks', 'competitorCommitted', 'lockStock',
      'allocationFailed', 'insufficientStock', 'rollbackSavepoint'];
    assert.deepEqual(c.trace, path === 'transaction' ? [
      'transaction', 'insertOrder', 'precheckPassed', ...competing, 'failureHandler', 'rollback',
      'toValidationError', 'graphqlErrors', 'response',
    ] : [
      'payment', 'precheckPassed', 'reserve', 'commit', 'gateway', 'commit', 'insertOrder',
      ...competing, 'rollbackSavepoint', 'failureHandler', 'refundOrVoidRequested',
      'toValidationError', 'commit', 'graphqlErrors', 'response',
    ]);
  }
});
