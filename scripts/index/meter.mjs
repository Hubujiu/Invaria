// Measure fresh CLI processes, including startup. Capture peak RSS on exit.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

export const root = resolve(import.meta.dirname,'../..')
const probe = 'data:text/javascript,' + encodeURIComponent("process.on('exit',()=>console.error(process.resourceUsage().maxRSS))")

export function cli(entry, args, recordFailure=false) {
  const start = performance.now()
  const {status,error,stderr,stdout} = spawnSync(process.execPath,['--import',probe,entry,...args],
    {encoding:'utf8',timeout:180000,maxBuffer:16*1024*1024})
  const ms = performance.now() - start
  if (recordFailure && status === 2) {
    // 0.7 pretty-prints errors to stderr alongside runtime diagnostics.
    const {error} = JSON.parse(stderr.slice(stderr.indexOf('{'),stderr.lastIndexOf('}')+1))
    return {status,error}
  }
  assert.equal(status,0,error?.message ?? stderr)
  const kib = Number(stderr.trim().split('\n').at(-1))
  assert(kib > 0)
  return {ms,kib,stdout}
}

export function stats(rows) {
  const percentile = (key,p) => +rows.map(r=>r[key]).sort((a,b)=>a-b)[Math.ceil(rows.length*p)-1].toFixed(2)
  return {calls:rows.length,totalMs:+rows.reduce((sum,r)=>sum+r.ms,0).toFixed(2),
    ms50:percentile('ms',0.5),ms95:percentile('ms',0.95),peakKiB50:percentile('kib',0.5),peakKiB95:percentile('kib',0.95)}
}
