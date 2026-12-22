import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ensure, strictJSON } from '../../core/util.mjs'

export function python(script, payload, name = '') {
  const runner = fileURLToPath(new URL('./runner.py',import.meta.url))
  const result = spawnSync(process.env.INVARIA_PYTHON || 'python3',
    ['-I','-B','-S','-X','utf8',runner,script,name], {
      cwd:fileURLToPath(new URL('.',import.meta.url)), input:JSON.stringify(payload),encoding:'utf8',
      maxBuffer:128 * 1024 * 1024, timeout:90000
    })
  ensure(result.status === 0, 'PLUGIN_FAILED', result.error?.message ?? (result.stderr?.trim().slice(-1000) || 'Parser failed'))
  return strictJSON(result.stdout,script)
}
