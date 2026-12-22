import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { compare, ensure, unique, stable, strictJSON } from '../core/util.mjs'
import { gitFiles, limits } from '../core/snapshot.mjs'
import { bus } from '../commands/index.mjs'
import { builtin } from '../plugins/builtin/index.mjs'
import { surfaces } from './guards.mjs'

export const root = fileURLToPath(new URL('../../', import.meta.url))
export function filesUnder(dir) {
  const files = []
  function visit(relative) {
    const dirents = fs.readdirSync(path.join(root, relative), { withFileTypes:true })
    for (const e of dirents) {
      if (['.invaria','__pycache__','node_modules'].includes(e.name)) continue
      const file = relative + '/' + e.name
      if (e.isDirectory()) visit(file)
      else if (e.isFile()) files.push(file)
      else throw Error('Unexpected entry ' + file)
    }
  }
  visit(dir)
  return files.sort(compare)
}

const folders = ['compiler','integrations/mcp','examples','scripts/github','.github/workflows']
const files = ['package.json','package-lock.json','invaria.json','docs/schema-v3.json']
const evidence = 'docs/gate/evidence'
const receipt = evidence+'/eval-v3.json'
function inputHash(names,read) {
  const hash = createHash('sha256')
  for (const file of names.sort(compare)) {
    const bytes = read(file)
    hash.update(file + '\0' + bytes.length + '\0').update(bytes)
  }
  return hash.digest('hex')
}

export function inputFiles() {
  return [...folders.flatMap(filesUnder),...files,...filesUnder(evidence).filter(p=>p.endsWith('.bundle'))]
}

export function fingerprint() {
  return inputHash(inputFiles(),file=>fs.readFileSync(path.join(root,file)))
}

// The PR tree supplies data only. Never import a module, check out a file
// or run a filter from the proposed revision to verify its receipt.
export function gitReport(ref, directory = root) {
  let bytes = 0, count = 0
  const {entries} = gitFiles(directory,ref,[...folders,...files,evidence],(file,size)=>{
    if (file.startsWith(evidence+'/') && file!==receipt && !file.endsWith('.bundle')) return false
    ensure(size<=limits.file && ++count<=limits.files && (bytes+=size)<=limits.bytes,
      'invalid-evidence','Git evaluation inputs exceed limits')
    return true
  })
  const source = new Map(entries)
  const read = file => {
    ensure(source.has(file),'invalid-evidence','Missing '+file)
    return strictJSON(new TextDecoder('utf-8',{fatal:true}).decode(source.get(file)),file)
  }
  const report = read(receipt), manifest = read('compiler/eval/manifest.json')
  source.delete(receipt)
  ensure(files.every(f=>source.has(f)) && report.inputs===inputHash([...source.keys()],f=>source.get(f)),
    'stale-evidence','Git inputs do not match the evaluation receipt')
  const ids = manifest.suites.flatMap(s=>s.cases.map(id=>s.name+'/'+id))
  ensure(manifest.schema===3 && report.phase===5 && stable(report.capabilities)===stable(manifest.capabilities) &&
    stable(report.cases.map(c=>c.id))===stable(ids),'invalid-evidence','Receipt and manifest differ')
  return report
}

export function capabilities(manifest) {
  const cli = bus.describe()
  surfaces(cli,bus.mcpTools())
  const found = {
    commands:unique(cli.map(c=>c.name)),
    operations:unique(cli.flatMap(c=>c.pipeline)),
    plugins:unique(builtin.map(p=>p.manifest.id))
  }
  const rules = fs.readFileSync(path.join(root,'compiler/ops/l1/rules.mjs'),'utf8')
  for (const id of manifest.capabilities.rules) ensure(rules.includes("'"+id+"'"),'capability-removed',id)
  for (const [key,items] of Object.entries(found))
    ensure(stable(items)===stable(manifest.capabilities[key]),'capability-removed',key+' differs from the manifest')
  return {...found,rules:manifest.capabilities.rules}
}

export function sourceProblems(file, text) {
  const out = []
  if (file.startsWith('compiler/eval/') || file.startsWith('compiler/test/')) return out
  if (/(?:\bskills|\bvendor)\/|invaria\.(?:proofs\.json|tests)|TEST_(?:REQUIRED|FAILED)/.test(text))
    out.push('legacy-dependency')
  if (file.startsWith('compiler/ops/') &&
      /(?:from|import(?:\s*\()?)\s*['"](?:\.\/|\.\.\/(?!\.\.\/)|[^'"]*\/ops\/)/.test(text))
    out.push('op-coupling')
  if (file.includes('/languages/') && !file.endsWith('/sql_facts.py') &&
      /(?:frameworks\/|\b(?:drizzle|knex|kysely|django|sqlalchemy|rusqlite|jdbc|sqlite3|pinvoke)\b|node:sqlite|database\/sql)/i.test(text))
    out.push('framework-coupling')
  if ((file.startsWith('compiler/web/') || file.includes('/l3/')) &&
      /库存|['"](?:orders|catalog|payments|store|Unbound )['"]/.test(text)) out.push('domain-hardcoding')
  if (/node:sqlite/.test(text) && file !== 'compiler/core/store.mjs' && !file.includes('/frameworks/'))
    out.push('storage-owner')
  return out
}

export function audit() {
  const errors = []
  for (const file of ['compiler','integrations/mcp'].flatMap(filesUnder)) {
    if (!/\.(?:m?js|py|css|html)$/.test(file)) continue
    const text = fs.readFileSync(path.join(root,file),'utf8')
    for (const problem of sourceProblems(file,text)) errors.push({ file, problem })
  }
  ensure(!errors.length, errors[0]?.problem, JSON.stringify(errors))
  return errors
}
