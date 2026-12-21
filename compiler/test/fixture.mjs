import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('../../', import.meta.url))
export const sample = path.join(root, 'examples/market')
export const checkout = 'src/orders/checkout.ts'
export const catalog = 'src/catalog/index.ts'
export const normal = fs.readFileSync(path.join(sample, checkout), 'utf8')
const importLedger = "import { stock } from '../ledger/index.ts'\n"
const bypass = normal.replace(/^import .*reserve.*\n/, importLedger)
export const direct = bypass.replace('  const accepted = reserve(id, sku, qty)',
  '  const left = stock.get(sku) ?? 0\n  const accepted = left >= qty\n  if (accepted) stock.set(sku, left - qty)')
export const uncertain = bypass.replace('  const accepted = reserve(id, sku, qty)',
  "  const action = qty > 0 ? 'set' : 'delete'\n  stock[action](sku, qty)\n  const accepted = true")
export const readWrite = fs.readFileSync(path.join(sample, catalog), 'utf8').replace('  return { ...lookup',
  '  stock.set(sku, 0)\n  return { ...lookup')
export function relax(text) {
  return text.replace(/^    "(store|orders)":.*\n/gm, '')
    .replace('"inventory": "src/inventory"', '"inventory": ["src/inventory", "src/orders", "src/store"]')
}

export function repository(dir, source = sample) {
  const env = { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  function git(...args) {
    return execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim()
  }
  function commit(name, changes = {}) {
    for (const [file, body] of Object.entries(changes)) fs.writeFileSync(path.join(dir, file), body)
    git('add', '.')
    git('commit', '-qm', name)
    git('tag', name)
    return git('rev-parse', 'HEAD')
  }
  fs.cpSync(source, dir, { recursive: true })
  git('init', '-q', '-b', 'main', '--object-format=sha1')
  // Temp repositories are removed immediately. Avoid detached Git jobs in CI.
  git('config', 'maintenance.auto', 'false')
  // Reviewed bundles are compared byte for byte. Parallel delta selection
  // can produce different packs of the same objects and refs.
  git('config', '--local', 'pack.threads', '1')
  git('config', 'user.name', 'Invaria acceptance')
  git('config', 'user.email', 'test@example.invalid')
  return { git, commit }
}
