// This is an optional trusted integration test. The gate never installs Django.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { root } from './fixture.mjs'
import { variations } from './variations.mjs'

const python = process.env.INVARIA_PYTHON || 'python3'
const wheelhouse = ['vendor/django','.invaria/assets/django'].find(p=>fs.existsSync(path.join(root,p)))??'.invaria/django-wheels'
const wheels = path.join(root,wheelhouse)
const lock = path.join(root,'compiler/test/django.lock')
const pin = ['--require-hashes','--only-binary=:all:','--no-deps','-r',lock]
const pip = (...args) => execFileSync(python,['-I','-m','pip','--isolated','--disable-pip-version-check',
  ...args,...pin],{stdio:'inherit',cwd:root,timeout:120000})
if (process.argv.includes('--fetch')) {
  pip('download','-d',wheels)
} else {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(),'invaria-django-'))
  try {
    pip('install','--no-index','--no-compile','--no-cache-dir','--find-links',wheels,'--target',path.join(cwd,'deps'))
    fs.cpSync(path.join(root,'examples/polyglot/django/src'),path.join(cwd,'src'),{recursive:true})
    const checkout = path.join(cwd,'src/orders/checkout.py')
    const good = fs.readFileSync(checkout,'utf8')
    const versions = {good,...variations('django',good)}
    for(const scenario of ['good','direct','privateCall','uncertain']) {
      fs.writeFileSync(checkout,versions[scenario])
      const run = execFileSync(python,['-ISB',path.join(root,'compiler/test/django_runtime.py'),scenario],
        {cwd,encoding:'utf8',timeout:60000})
      assert.equal(JSON.parse(run).scenario,scenario)
      process.stdout.write(run)
    }
  } finally { fs.rmSync(cwd,{recursive:true,force:true}) }
}
