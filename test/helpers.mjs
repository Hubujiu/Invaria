import assert from 'node:assert/strict'
import { after } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { invoke } from '../src/tools.mjs'

export const project = path.resolve(import.meta.dirname, '..')
export const market = path.join(project, 'examples/market')
// Never reuse a developer's approval history or parser cache for a test.
const stateHome = fs.mkdtempSync(path.join(os.tmpdir(),'invaria-test-state-'))
after(()=>fs.rmSync(stateHome,{recursive:true,force:true}))
export const run = (args, options = {}) => spawnSync(process.execPath, args,
  {cwd: project, env:{...process.env,XDG_STATE_HOME:stateHome}, encoding:'utf8', timeout:15000, ...options})
export function cli(args, status = 0, options = {}) {
  const result = run(['src/cli.mjs', ...args], options)
  assert.equal(result.status, status, result.error?.message ?? result.stderr + result.stdout)
  assert.equal(status ? result.stdout : result.stderr, '')
  return JSON.parse(status ? result.stderr : result.stdout)
}

export function fixture(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'invaria-test-'))
  t.after(() => fs.rmSync(root, {force: true, recursive: true}))
  function put(file, text) {
    const full = path.join(root, file)
    fs.mkdirSync(path.dirname(full), {recursive:true})
    fs.writeFileSync(full, text)
  }
  for (const [file, text] of Object.entries(files)) put(file, text)
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Invaria', '-c',
    'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
    {encoding: 'utf8'}).trim()
  return {root, put, git, call: (name, args) => invoke(name, args, root)}
}
