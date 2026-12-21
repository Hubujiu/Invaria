import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('both contract histories require isolation unless repeat-only is explicitly allowed', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invaria-contract-replay-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const { scripts } = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url)))
  assert.equal(scripts['demo:contracts'], 'node compiler/eval/stock/run.mjs')
  const runner = path.join(dir, 'run.mjs')
  fs.copyFileSync(new URL('../eval/stock/run.mjs', import.meta.url), runner)

  // Use the real network probe with unshare absent from PATH. No Git,
  // analyzers or network namespace capabilities are needed for this test.
  const replay = new URL('./replay.mjs', import.meta.url).href
  const stage = file => path.join(dir, file)
  for (const name of ['demo.mjs', 'native-demo.mjs']) {
    fs.writeFileSync(stage(name), `import { replay } from ${JSON.stringify(replay)}
const { isolated } = replay(import.meta.dirname, import.meta.dirname, import.meta.dirname)
console.log('${name}', isolated)
`)
  }
  const run = (...args) => spawnSync(process.execPath, [runner, ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: dir }
  })
  const denied = run()
  assert.equal(denied.status, 1)
  assert.match(denied.stderr, /Cannot create isolated network/)
  const ordinary = run('--repeat-only')
  assert.equal(ordinary.status, 0, ordinary.stderr)
  assert.deepEqual(ordinary.stdout.trim().split(/\r?\n/), ['demo.mjs false', 'native-demo.mjs false'])

  fs.writeFileSync(stage('native-demo.mjs'), 'console.log("second")\nprocess.exitCode = 7')
  assert.equal(run('--repeat-only').status, 7)
  fs.writeFileSync(stage('demo.mjs'), 'process.exitCode = 6')
  const early = run('--repeat-only')
  assert.equal(early.status, 6)
  assert.equal(early.stdout, '')
})
