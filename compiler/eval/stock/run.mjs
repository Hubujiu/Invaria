// npm appends arguments only to the last command in a shell chain. Keep
// each history in a fresh process and let both use the same replay options.
import { spawnSync } from 'node:child_process'
import path from 'node:path'

for (const stage of ['demo.mjs', 'native-demo.mjs']) {
  const args = [path.join(import.meta.dirname, stage), ...process.argv.slice(2)]
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
