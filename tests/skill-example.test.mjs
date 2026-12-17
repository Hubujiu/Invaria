import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const skill = join(root, 'skills/invaria-flow');
const python = [
  process.env.INVARIA_TEST_PYTHON, 'python3.12', 'python3', 'python',
  join(root, 'output/saleor-runtime/Scripts/python.exe'),
  join(root, 'output/saleor-runtime/bin/python'),
].filter(Boolean).find(binary => spawnSync(binary, ['-I', '-S', '-B', '-c',
  'import sys;sys.exit(sys.version_info < (3,12))'
], { timeout: 5000, windowsHide: true }).status === 0);

// Run the packaged example without site packages, database modules, external
// commands (including Git or Java), network access, or execution of the sample.
const harness = `
import runpy, sys
from pathlib import Path
root = Path.cwd().resolve()
example = root / 'references' / 'example'
class NoDatabase:
    def find_spec(self, name, *args):
        if name.split('.')[0] in ('sqlite3', '_sqlite3', 'schema_index'):
            raise RuntimeError('Disabled dependency: ' + name)
sys.meta_path.insert(0, NoDatabase())
def audit(event, args):
    if event in ('subprocess.Popen', 'os.system', 'socket.connect', 'socket.getaddrinfo'):
        raise RuntimeError('External operation: ' + event)
    if event == 'exec' and not args[0].co_filename.startswith('<'):
        if Path(args[0].co_filename).resolve().is_relative_to(example):
            raise RuntimeError('Target code was executed')
sys.addaudithook(audit)
sys.path.insert(0, str(root / 'scripts'))
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')
`;

test('standalone skill reads the example, follows local evidence and rejects stale sources',
  { skip: python ? false : 'Python 3.12+ unavailable' }, t => {
    const work = join(root, 'output');
    mkdirSync(work, { recursive: true });
    const dir = mkdtempSync(join(work, 'skill-example-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    cpSync(skill, dir, { recursive: true });
    const invoke = (args, fail = false) => {
      const p = spawnSync(python, ['-I', '-S', '-B', '-X', 'utf8', '-c', harness, ...args], {
        cwd: dir, encoding: 'utf8', timeout: 20000, windowsHide: true,
      });
      if (p.error) throw p.error;
      assert.equal(p.status, fail ? 1 : 0, p.stderr);
      return fail ? p.stderr : JSON.parse(p.stdout);
    };

    const target = 'references/example';
    const graph = target + '/display.flow.json';
    const options = [graph, '--repo', target, '--index', 'review-index'];
    const scan = invoke(['scripts/scan.py', target, '--out', 'review-index', '--jobs', '1']);
    assert.equal(scan.database, null);
    assert.equal(scan.source.files, 2);
    const calls = invoke(['scripts/lookup.py', 'review-index', 'profile.display_name', '--depth', '1']);
    assert.ok(calls.calls.some(c => c.basis === 'module-import' && c.to.endsWith(':clean')));
    const checked = invoke(['scripts/check_graph.py', ...options, '--mermaid', 'display.mmd']);
    assert.equal(checked.source, 'snapshot');
    assert.deepEqual([checked.nodes, checked.outcomes, checked.context], [4, 3, 2]);
    assert.match(readFileSync(join(dir, 'display.mmd'), 'utf8'), /flowchart TD/);

    const context = (...args) => invoke(['scripts/context.py', ...options, ...args]);
    const entry = context('--node', 'name');
    assert.deepEqual(entry.entries.map(r => r.id), ['choose']);
    assert.equal(entry.limits.used, 8);
    const path = context('--ref', 'choose', '--to', 'clean', '--lines', '14');
    assert.deepEqual(path.route, { path: ['choose', 'clean'], lines: 14 });
    assert.ok(path.entries[1].lines.some(s => s.includes('return raw.strip()')));
    const reverse = context('--ref', 'clean', '--reverse', '--depth', '1');
    assert.ok(reverse.nodes.some(n => n.id === 'name' && n.path[0] === 'choose'));
    assert.ok(reverse.entries.some(r => r.id === 'choose'));

    const file = join(dir, target, 'labels.py');
    const changed = readFileSync(file, 'utf8').replace('raw.strip()', 'raw');
    writeFileSync(file, changed);
    assert.match(invoke(['scripts/check_graph.py', ...options], true), /Stale or missing indexed file/);
  });
