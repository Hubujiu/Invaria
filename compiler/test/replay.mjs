import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { hash } from '../snapshot.mjs'
import { root } from './fixture.mjs'

const cli = path.join(root, 'compiler/cli.mjs')

// Run actual CLI processes, with no shared index. Check the complete wire output
// and every rendered byte. Only the second run enters the isolated network.
export function replay(out, work, repo) {
  const networkTest = spawnSync('unshare', ['-Urn', 'cat', '/proc/net/dev'], { encoding: 'utf8' })
  const isolated = networkTest.status === 0
  if (!isolated && !process.argv.includes('--repeat-only'))
    throw Error('Cannot create isolated network. Use --repeat-only for ordinary repeatability tests.')
  const results = []
  fs.mkdirSync(out,{recursive:true})
  const save = (file, data) => fs.writeFileSync(path.join(out, file), data)
  function invoke(name, expected, args, build = false) {
    const runs = ['cold','repeat'].map((run, i) => {
      const dest = path.join(work, run, name)
      const cmd = [process.execPath, cli, ...args, ...(build ? ['--out', dest] : [])]
      if (i && isolated) cmd.unshift('unshare', '-Urn')
      const env = { ...process.env }
      // A model consumer must work without any of the native toolchains on PATH.
      if (args.includes('--model')) {
        for (const key of ['INVARIA_JAVA', 'INVARIA_PYTHON', 'INVARIA_GO']) env[key] = '/no-such-runtime'
      }
      const { stdout, stderr, status } = spawnSync(cmd[0], cmd.slice(1), { cwd: repo, env, encoding: 'utf8', maxBuffer: 16e6 })
      assert.equal(status, expected, name + ' ' + stderr + stdout.slice(0, 900))
      assert.equal(stderr, '')
      const hashes = {}
      if (build) for (const file of ['model.json','index.html','verdict.json','manifest.json','summary.md','results.sarif'])
        hashes[file] = hash(fs.readFileSync(path.join(dest, file)))
      if (build) assert.equal(hashes['verdict.json'],hash(stdout),name+' verdict')
      return { status, stdout, hashes }
    })
    assert.deepEqual(runs[0], runs[1], name)
    const { stdout, hashes } = runs[0]
    results.push({ name, exit: expected, stdout: hash(stdout), ...hashes })
    console.log(path.basename(out), name, 'exit', expected, 'identical', hash(stdout).slice(0, 12))
    if (build) {
      const src = path.join(work, 'cold', name)
      fs.cpSync(src, path.join(out, name), { recursive: true })
    }
    return stdout
  }
  const check = (name, expected, ...args) => JSON.parse(invoke(name, expected, args, true))
  const load = name => JSON.parse(fs.readFileSync(path.join(out, name, 'model.json')))
  return { invoke, check, load, save, results, isolated, interfaces: networkTest.stdout?.trim() }
}
