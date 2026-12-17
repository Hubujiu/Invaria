// The exported DOT is the only source of reachability and scheduling data.
// Assertions below independently validate every transition and strict TLC trace.
import { checks, modes, requireFact as check, specInput } from './inputs.mjs';

const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const actors = ['A','B'];
const statusKey = ({left, seen, pc, granted}) => JSON.stringify([left,seen,pc,granted]);
const initial = { left:1, seen:[-1,-1], pc:[0,0], granted:[] };
const done = s => s.pc.every(value => value === 2);

function parseState(text) {
  const tuple = field => {
    const match = text.match(new RegExp('\\b' + field + ' = <<(-?\\d+), (-?\\d+)>>'));
    check(match, 'missing ' + field);
    return match.slice(1).map(Number);
  };
  const left = text.match(/\bleft = (-?\d+)/);
  const success = text.match(/\bgranted = \{(1, 2|1|2|)\}/);
  check(left && success && (text.match(/ = /g) || []).length === 4, 'malformed state');
  const granted = !success[1] ? [] : success[1].split(', ').map(n => actors[Number(n)-1]);
  return { left:Number(left[1]), seen:tuple('seen'), pc:tuple('pc'), granted };
}

export function parseLog(log, status, invariant) {
  check(checks.includes(invariant) && /^TLC2 Version 2\.19 .+$/m.test(log), 'missing TLC 2.19 signature');
  const stats = [...log.matchAll(/^(\d+) states generated, (\d+) distinct states found, (\d+) states left on queue\.$/gm)];
  check(stats.length === 1, 'missing or duplicated statistics');
  const [generated, distinct, remaining] = stats[0].slice(1).map(Number);
  const errors = log.split('\n').filter(line => /^Error:/.test(line));
  const success = log.includes('Model checking completed. No error has been found.');
  const failing = errors.includes('Error: Invariant ' + invariant + ' is violated.');
  const trace = [...log.matchAll(/^State (\d+): <(\w+)[^\n]*\n((?:\/\\ [^\n]+(?:\n|$)){4})/gm)]
    .map(([_, n, action, text], i) => {
      check(Number(n) === i+1, 'out-of-order TLC trace');
      return { action, ...parseState(text) };
    });
  if (status === 0) {
    check(success && !errors.length && !trace.length && remaining === 0, 'inconsistent success log for ' + invariant);
  } else {
    check(status === 12 && invariant !== 'NoStuck' && failing && !success && trace.length >= 2 &&
      trace[0].action === 'Initial' &&
      equal(errors, ['Error: Invariant ' + invariant + ' is violated.', 'Error: The behavior up to this point is:']),
    'inconsistent violation log for ' + invariant);
  }
  return { status, generated, distinct, remaining, trace };
}

function readDot(dot) {
  const states = [], edges = [], ids = new Map();
  for (const line of dot.split('\n')) {
    const node = line.match(/^(-?\d+) \[label="([^"]+)"(,style = filled)?\];?$/);
    const arrow = line.match(/^(-?\d+) -> (-?\d+) \[label="(Read|Grant|Reject|Retry)",color="black",fontcolor="black"\];$/);
    if (node) {
      const [, hash, label, first] = node;
      check(!ids.has(hash) && !!first === (states.length === 0), 'duplicated DOT node or invalid root');
      ids.set(hash, states.length);
      const state = parseState(label.replaceAll('\\n','\n'));
      check(!states.some(s => statusKey(s) === statusKey(state)), 'two fingerprints for one state');
      states.push({id:states.length, ...state});
    } else if (arrow) {
      edges.push({ from:arrow[1], to:arrow[2], action:arrow[3] });
    } else {
      check(/^(\s*|strict digraph DiskGraph \{|nodesep=0\.35;|subgraph cluster_graph \{|color="white";|\{rank = same; [-;\d]+\}|\})$/.test(line),
        'unexpected line in DOT');
    }
  }
  check(states.length && states.length < 100 && statusKey(states[0]) === statusKey(initial), 'unexpected initial state');
  for (const edge of edges) {
    check(ids.has(edge.from) && ids.has(edge.to), 'unresolved DOT edge');
    edge.from = ids.get(edge.from);
    edge.to = ids.get(edge.to);
    const differences = [0,1].filter(i => states[edge.from].pc[i] !== states[edge.to].pc[i]);
    check(differences.length === 1, 'transition must advance exactly one actor');
    edge.actor = actors[differences[0]];
  }
  return { states, edges };
}

// This is a cross-check of an existing edge. It never supplies missing edges.
function verifyEdge(mode, before, after, {action, actor}) {
  const index = actors.indexOf(actor);
  const { left, seen, pc, granted } = before;
  const next = { left, seen:[...seen], pc:[...pc], granted:[...granted] };
  if (pc[index] === 0) {
    check(action === 'Read', 'missing read');
    next.seen[index] = left;
    next.pc[index] = 1;
  } else {
    check(pc[index] === 1 || pc[index] === 3, 'client already terminated');
    check(pc[index] !== 3 || (mode === 'cas' && pc[1-index] === 2 && seen[index] === left), 'invalid CAS conflict');
    const value = mode === 'fixed' || mode === 'base' ? left : seen[index];
    next.pc[index] = 2;
    if (value < 1) check(action === 'Reject', 'unavailable entitlement granted');
    else if (mode === 'cas' && seen[index] !== left) {
      check(action === 'Retry', 'CAS must observe conflict');
      next.pc[index] = 3;
      next.seen[index] = left;
    } else {
      check(action === 'Grant', 'available entitlement not granted');
      next.granted.push(actor);
      next.granted.sort();
      next.left = (mode === 'risk' ? seen[index] : left) - 1;
    }
  }
  check(statusKey(next) === statusKey(after), 'DOT transition disagrees with policy');
}

function visitGraph(mode, {states, edges}) {
  for (const s of states) {
    const outgoing = edges.filter(edge => edge.from === s.id);
    const enabled = actors.filter((_,i) => s.pc[i] !== 2);
    check(equal(enabled, outgoing.map(e => e.actor).sort()), 'missing or duplicate transition');
    for (const edge of outgoing) verifyEdge(mode, s, states[edge.to], edge);
    s.depth = 0;
    s.failed = [];
    if (s.granted.length > 1) s.failed.push('NoOversell');
    if (s.left < 0) s.failed.push('NonNegative');
    if (s.left + s.granted.length !== 1) s.failed.push('Conservation');
    s.terminal = done(s);
    s.incoming = edges.flatMap((e,i) => e.to === s.id ? [i] : []);
    s.outgoing = edges.flatMap((e,i) => e.from === s.id ? [i] : []);
  }
  const runs = [];
  function visit(ids, links, order) {
    const state = states[ids.at(-1)];
    state.depth = Math.max(state.depth, links.length);
    if (state.terminal) {
      const failed = [...new Set(ids.flatMap(id => states[id].failed))];
      runs.push({order, ids, links, failed});
      return;
    }
    for (const i of state.outgoing) {
      const { actor, to } = edges[i];
      check(!ids.includes(to), 'unexpected cycle');
      const automatic = state.pc[actors.indexOf(actor)] === 3;
      visit([...ids,to], [...links,i], order + (automatic ? '' : actor));
    }
  }
  visit([0], [], '');
  runs.sort((a,b) => a.order < b.order ? -1 : a.order > b.order ? 1 : 0);
  check(equal(runs.map(r => r.order), ['AABB','ABAB','ABBA','BAAB','BABA','BBAA']), 'unexpected schedule set');
  check(new Set(runs.flatMap(r => r.ids)).size === states.length, 'unreachable state in graph');
  check(new Set(runs.flatMap(r => r.links)).size === edges.length, 'unreachable transition in graph');
  return runs;
}

export function parseGraph(mode, evidence) {
  check(modes.includes(mode), 'unsupported policy');
  const { inputs, outputs, dot } = evidence;
  check(equal(specInput(mode).inputs, inputs), 'model or config changed since the TLC export');
  const graph = readDot(dot);
  const runs = visitGraph(mode, graph);
  const {states, edges} = graph;
  const reports = {};
  for (const name of checks) {
    const {log, status} = outputs[name];
    const {generated, distinct, remaining, trace} = parseLog(log, status, name);
    const failures = states.filter(s => s.failed.includes(name)).map(s => s.id);
    check(!!failures.length === (status === 12), 'invariant outcome conflicts with graph');
    let witness = null;
    if (status === 0) {
      check(generated === edges.length+1 && distinct === states.length, 'incomplete TLC graph or statistics');
    } else {
      const ids = trace.map(s => states.find(t => statusKey(s) === statusKey(t))?.id);
      witness = runs.find(r => ids.every((id,i) =>
        id === r.ids[i] && (!i || trace[i].action === edges[r.links[i-1]].action)))?.order;
      check(witness && failures.includes(ids.at(-1)), 'inconsistent counterexample');
      check(distinct <= states.length && generated <= edges.length+1 && distinct >= trace.length &&
        generated >= distinct && remaining <= distinct, 'inconsistent stopped search');
    }
    reports[name] = {status, log, generated, distinct, remaining, failures, witness};
  }
  return {...graph, runs, reports};
}
