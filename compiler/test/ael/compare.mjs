// Optional experiment, deliberately separate from the production compiler and npm lock.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { root, repository, checkout, direct, normal, uncertain, catalog, readWrite } from '../fixture.mjs'

const out = path.join(root, 'output/ael')
fs.mkdirSync(out, { recursive: true })
const cwd = fs.mkdtempSync(path.join(out, 'case-'))
const { commit, git } = repository(cwd)
const log = []
function run(expected, ...args) {
  const p = spawnSync('ael', ['--no-daemon', ...args], {
    cwd, env: { ...process.env, AEL_NO_DAEMON: '1' }, encoding: 'utf8', stdio: ['ignore','pipe','pipe']
  })
  if (p.error) throw p.error
  const content = (p.stdout + p.stderr).replaceAll(cwd, '.').trim()
  log.push('$ ael --no-daemon ' + args.join(' ') + '\n' + content + '\n[exit ' + p.status + ']')
  console.log(log.at(-1))
  assert.equal(p.status, expected)
}
commit('source')
run(0, '--version')
const legacy = log[0].includes('ael 0.2.')
run(0, 'scan', '--path', 'src', '--limit', '10', '--section', 'one-way')
run(0, 'init')
const kcl = fs.readFileSync(new URL('./system.k', import.meta.url), 'utf8')
fs.writeFileSync(path.join(cwd, '.ael/system.k'), kcl)
run(0, legacy ? 'reconcile' : 'vet')
run(0, legacy ? 'lock' : 'pin')
commit('good')
run(0, 'check', '--strict')
commit('bad', { [checkout]: direct })
run(1, 'check', '--strict', '--base', 'good')
run(1, 'diff', '--base', 'good', 'bad', '--fail-on-breaking')
commit('relaxed', { '.ael/system.k': kcl.replace(/^    forbids.*\n/m, '').replace('ref.component("payments")]', 'ref.component("payments"), ref.component("ledger")]') })
run(3, 'check', '--strict', '--base', 'bad')
run(0, 'check', '--strict', '--base', 'bad', legacy ? '--yes' : '--allow-spec-edit')
run(1, 'diff', '--base', 'bad', 'relaxed', '--fail-on-breaking')
commit('fixed', { [checkout]: normal, '.ael/system.k': kcl })
run(0, 'check', '--strict', '--base', 'good')
commit('unknown', { [checkout]: uncertain })
run(1, 'check', '--strict', '--base', 'good')
commit('same-import', { [checkout]: normal, [catalog]: readWrite })
assert.equal(git('diff','--name-only','good','same-import'), catalog)
log.push(git('diff','good','same-import','--',catalog))
run(0, 'check', '--strict', '--base', 'good')
run(0, 'diff', '--base', 'good', 'same-import', '--fail-on-breaking')
fs.writeFileSync(path.join(out, 'results.txt'), log.join('\n\n') + '\n')
fs.rmSync(cwd, { recursive: true })
