// Build-time checks only. No downloaded program or external inputs are executed.
import { strict as assert } from 'node:assert';
import { sha } from './repository.mjs';
import { ReservedStock } from '../examples/lens-atomic.mjs';

// Each request has exactly two checkpoints. Its first letter means read, its
// second means commit. Put the alternating witness first in every comparison.
function interleave(a, b, prefix = '') {
  if (!a && !b) return [prefix];
  return [...(a ? interleave(a - 1, b, prefix + 'A') : []),
    ...(b ? interleave(a, b - 1, prefix + 'B') : [])];
}
const alternating = 'ABAB';
export const schedules = Object.freeze([alternating,
  ...interleave(2, 2).filter(s => s !== alternating)]);

// Compare the persisted two-connection observations with the bounded rule,
// including intermediate balances and both receipts. Never fill in a missing run.
export function orbitRuns(revision, mode) {
  const { report, commit, clean, sources } = revision;
  assert.ok(['base', 'fixed', 'risk'].includes(mode));
  assert.ok(clean && !report.dirty && /^SQLite /.test(report.engine));
  assert.equal(commit, report.commit);
  assert.equal(revision.fingerprint, report.fingerprint);
  for (const file of ['src/inventory/sqlite.mjs', 'src/inventory/reserve.mjs',
    'src/inventory/index.mjs', 'checks/scenarios.mjs', 'spec/Reservation.tla']) {
    assert.equal(sha(sources[file]), report.inputs[file], 'Stale lens evidence: ' + file);
  }
  assert.equal(report.runs.length, schedules.length);
  const runs = schedules.map(sequence => {
    const run = report.runs.find(r => r.sequence === sequence);
    assert.ok(run && run.stock === 1 && run.qty === 1 && run.sameId === false,
      'Missing or incompatible stock trace: ' + sequence);
    const seen = {}, states = {};
    let balance = 1, held = 0;
    assert.equal(run.trace.length, sequence.length);
    for (const [i, actor] of [...sequence].entries()) {
      const step = run.trace[i];
      assert.equal(step.client, actor);
      if (!Object.hasOwn(seen, actor)) {
        assert.equal(step.op, 'read');
        assert.equal(step.seen, balance);
        seen[actor] = balance;
      } else {
        assert.equal(step.op, 'commit');
        const basis = mode === 'risk' ? seen[actor] : balance;
        const granted = basis >= 1;
        if (granted) {
          held++;
          balance = basis - 1;
        }
        states[actor] = granted ? 'reserved' : 'rejected';
        assert.equal(step.status, granted ? 'pending' : 'out_of_stock');
        assert.equal(step.payment, granted ? 'ready' : 'blocked');
      }
      assert.deepEqual([step.balance, step.held, step.confirmed], [balance, held, held]);
    }
    assert.deepEqual(run.receipts, ['A','B'].map(id => ({ id, sku:'book', qty:1, state:states[id] })));
    return { sequence, trace:run.trace, failed:held > 1 };
  });
  const capacity = report.results.find(r => r.id === 'INV-01');
  const violations = runs.filter(r => r.failed).map(r => r.sequence);
  assert.equal(capacity.count, runs.length);
  assert.equal(capacity.status, violations.length ? 'fail' : 'pass');
  assert.deepEqual(capacity.violations.toSorted(), violations.toSorted());
  return runs;
}

// Deterministic execution of the *example* generators. The scheduler does not
// claim to cover arbitrary native thread interleavings inside a checkpoint.
export function atomicRuns(mode) {
  assert.ok(['split','cas'].includes(mode));
  return schedules.map(sequence => {
    const stock = new ReservedStock(1);
    const actors = { A:stock[mode](1), B:stock[mode](1) };
    let held = 0;
    const trace = [...sequence].map(client => {
      const { done, value } = actors[client].next();
      if (done && value) held++;
      const event = done ? {op:'commit', accepted:value}
        : {op:'read', seen:value};
      return { client, ...event, balance:stock.reserved, held };
    });
    return { sequence, trace, failed:held > 1 || stock.reserved < 0 };
  });
}

function unique(items, context) {
  const ids = new Set();
  for (const id of items) {
    assert.match(id, /^[a-zA-Z0-9_-]+$/, context);
    assert.ok(!ids.has(id), 'Duplicate ' + context + ': ' + id);
    ids.add(id);
  }
  return ids;
}

// Check both ends of every cross-link and all terminal paths before packaging.
// Detail views and deep links can then share a single, stable entity identity.
export function validateLens(lens) {
  const { entities, cases, evidence } = lens;
  const known = unique(Object.keys(entities), 'entity');
  const refs = unique(Object.keys(evidence), 'evidence');
  const members = new Map();
  const checkCode = code => assert.ok(refs.has(code), 'Unknown lens citation: ' + code);
  for (const [id, item] of Object.entries(evidence)) {
    assert.ok(Number.isInteger(item.line) && item.line > 0 && item.source.split('\n')[item.line - 1]?.trim(),
      'Invalid lens source line: ' + id);
    assert.ok(item.file && item.label && item.origin);
  }
  function checkRef({ entity, field, code }, link = false) {
    assert.ok(known.has(entity), 'Unknown lens entity: ' + entity);
    if (field) assert.ok(members.get(entity).has(field), 'Unknown lens member: ' + entity + '.' + field);
    if (!link) checkCode(code);
  }
  for (const [id, e] of Object.entries(entities)) {
    const all = [...e.fields, ...e.actions];
    members.set(id, unique(all.map(item => item.id), id + ' member'));
    assert.ok(['entity','class','table','service','virtual'].includes(e.kind));
    for (const item of [e,...all]) checkCode(item.code);
  }
  for (const e of Object.values(entities)) for (const link of e.links) checkRef(link, true);
  unique(Object.keys(cases), 'case');
  for (const c of Object.values(cases)) {
    unique(c.modes.map(m => m.id), c.title + ' mode');
    assert.ok(c.modes.length);
    for (const m of c.modes) {
      const nodes = unique(m.flows.map(f => f.id), m.id + ' node');
      unique(m.runs.map(r => r.id), m.id + ' run');
      assert.ok(m.flows.length && m.runs.length && known.has(m.root));
      checkRef(m.guard);
      if (m.model) checkCode(m.model.code);
      for (const flow of m.flows) {
        checkRef(flow);
        if (flow.predicate || flow.predicateCode) {
          checkCode(flow.predicateCode);
          const {source,line} = evidence[flow.predicateCode];
          assert.ok(flow.predicate && source.split('\n')[line - 1].includes(flow.predicate), 'Stale predicate');
        }
        for (const branch of flow.branches) {
          assert.ok(branch.when && nodes.has(branch.to), 'Unknown lens branch: ' + branch.to);
        }
      }
      const reachable = new Set([m.flows[0].id]);
      for (const id of reachable) {
        for (const {to} of m.flows.find(f => f.id === id).branches) reachable.add(to);
      }
      assert.deepEqual(reachable, nodes, 'Unreachable lens node');
      for (const run of m.runs) {
        assert.ok(run.steps.length && typeof run.failed === 'boolean');
        for (const step of run.steps) {
          checkRef(step);
          assert.ok(nodes.has(step.node), 'Unknown lens checkpoint: ' + step.node);
        }
      }
    }
  }
  return lens;
}
