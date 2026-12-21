import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { root } from './fixture.mjs'
import { release } from '../verdict.mjs'
import { readFileSync } from 'node:fs'
import { doctor } from '../doctor.mjs'

function run(args,extra={}) {
  return spawnSync(process.execPath,['compiler/cli.mjs',...args],{
    cwd:root,encoding:'utf8',env:{...process.env,...extra},timeout:60000
  })
}
test('reported compiler version matches both manifests',()=>{
  for(const file of ['package.json','package-lock.json'])
    assert.equal(JSON.parse(readFileSync(new URL('../../'+file,import.meta.url))).version,release)
  assert.equal(run(['--version']).stdout.trim(),'Invaria '+release)
})
test('doctor probes only required frontends and separates unavailability from a successful empty scan',()=>{
  const missing={INVARIA_PYTHON:'/absent/python',INVARIA_GO:'/absent/go'}
  const js=run(['doctor','--root','examples/polyglot/javascript'],missing)
  assert.equal(js.status,0,js.stderr)
  assert.deepEqual(JSON.parse(js.stdout).checks.map(c=>c.example),['javascript'])
  const hybrid=run(['doctor','--root','examples/polyglot/hybrid'],missing)
  assert.equal(hybrid.status,2)
  const report=JSON.parse(hybrid.stdout)
  assert(report.checks.every(c=>!c.ok&&c.hint.includes('INVARIA_PYTHON')))
  assert.deepEqual(report.checks.map(c=>c.example).sort(),['c','cpp','csharp','python','rust'])
  const unknown=doctor({sources:{'src/unexpected.fake':''}})
  assert.equal(unknown.exit,2)
  assert.deepEqual(unknown.unsupported,['.fake'])
})
