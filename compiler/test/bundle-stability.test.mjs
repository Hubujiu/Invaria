import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { repository, checkout, direct, normal } from './fixture.mjs'

test('independent acceptance repositories produce byte-identical Git bundles', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invaria-bundle-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  function build(name) {
    const { git, commit } = repository(path.join(dir, name))
    // Comparing outputs alone would miss a race on single-core hosts.
    assert.equal(git('config', '--local', '--get', 'pack.threads'), '1')
    commit('good')
    commit('bad', { [checkout]: direct })
    commit('fixed', { [checkout]: normal })
    const file = path.join(dir, name + '.bundle')
    git('bundle', 'create', file, '--all')
    assert.match(git('bundle', 'list-heads', file), /refs\/tags\/bad/)
    return fs.readFileSync(file)
  }
  assert(build('first').equals(build('second')))
})
