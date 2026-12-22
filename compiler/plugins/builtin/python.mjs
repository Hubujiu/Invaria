import { activePool } from '../worker.mjs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ensure, strictJSON } from '../../core/util.mjs'

export function python(script, payload, name = '') {
  const runner = fileURLToPath(new URL('./runner.py',import.meta.url))
  const runtime = process.env.INVARIA_PYTHON || 'python3'
  const argv = ['-I','-B','-S','-X','utf8',runner,script,name]
  const cwd = fileURLToPath(new URL('.',import.meta.url))
  const pool = activePool()
  if (pool) return pool.request({key:'builtin:'+script+':'+name,revision:runtime,
    runtime,argv:[...argv,'--worker'],cwd,timeoutMs:90000},script,payload)
  const result = spawnSync(runtime,argv, {
      cwd, input:JSON.stringify(payload),encoding:'utf8',
      maxBuffer:128 * 1024 * 1024, timeout:90000, killSignal:'SIGKILL'
    })
  ensure(result.status === 0, 'PLUGIN_FAILED', result.error?.message ?? (result.stderr?.trim().slice(-1000) || 'Parser failed'))
  return strictJSON(result.stdout,script)
}
