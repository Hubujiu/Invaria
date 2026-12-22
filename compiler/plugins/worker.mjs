import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { ensure, InvariaError, isObject, strictJSON } from '../core/util.mjs'

const sessions = new AsyncLocalStorage()
const frameLimit = 128 * 1024 * 1024
const failed = message => new InvariaError('PLUGIN_FAILED',message)
export const activePool = () => sessions.getStore()

export function residentBytes(pid) {
  // Linux exposes a cheap per-process RSS reading. The request-count limit
  // still bounds reuse on systems without procfs.
  if (process.platform !== 'linux' || !pid) return 0
  try { return Number(/^VmRSS:\s+(\d+)/m.exec(fs.readFileSync('/proc/'+pid+'/status','utf8'))?.[1] ?? 0)*1024 }
  catch { return 0 }
}

// Also check while a request is blocked or the process is idle. Process
// RSS is an engineering limit, not an isolation or child-tree guarantee.
export function monitorMemory(child,spec,retire) {
  const exceeded = ()=>residentBytes(child.pid)>(spec.maxRssMb ?? 512)*1024*1024
  if (process.platform==='linux') {
    const interval = setInterval(()=>{
      if (exceeded()) retire(failed('Worker RSS limit exceeded'))
    },500).unref()
    child.once('close',()=>clearInterval(interval))
  }
  return exceeded
}

// JSON-RPC 2.0, UTF-8, one object per line. A broken channel poisons all
// in-flight work. Never replay an operation that might already have run.
class Channel {
  constructor(spec,retire) {
    this.spec = spec
    this.retire = retire
    this.sequence = 0
    this.pending = new Map()
    this.frame = []
    this.bytes = 0
    this.stderr = ''
    this.closed = false
    const child = this.child = spawn(spec.runtime,spec.argv,{cwd:spec.cwd,stdio:'pipe',windowsHide:true})
    this.overLimit = monitorMemory(child,spec,error=>this.close(error))
    const broken = err => this.close(failed(err.message))
    child.on('error',broken)
    child.stdin.on('error',broken)
    child.stdout.on('error',broken)
    child.stderr.on('error',broken)
    child.stderr.on('data',chunk=>{ this.stderr = (this.stderr+chunk).slice(-1000) })
    child.stdout.on('data',chunk=>{
      try { this.receive(chunk) }
      catch (err) { this.close(new InvariaError('PLUGIN_CONTRACT',err.message)) }
    })
    child.on('close',(code,signal)=>this.close(failed('Worker exited '+(signal ?? code)+' '+this.stderr)))
  }
  receive(chunk) {
    while (chunk.length && !this.closed) {
      const end = chunk.indexOf(10)
      const part = end<0 ? chunk : chunk.subarray(0,end)
      this.bytes += part.length
      ensure(this.bytes<=frameLimit,'PLUGIN_CONTRACT','Worker response exceeds 128 MiB')
      this.frame.push(part)
      if (end<0) return
      const text = new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(this.frame,this.bytes))
      this.frame = []
      this.bytes = 0
      chunk = chunk.subarray(end+1)
      const msg = strictJSON(text,'Worker response')
      const request = this.pending.get(msg?.id)
      ensure(isObject(msg) && msg.jsonrpc==='2.0' && request &&
        Object.hasOwn(msg,'result')!==Object.hasOwn(msg,'error') &&
        (!Object.hasOwn(msg,'error') || Number.isInteger(msg.error?.code) && typeof msg.error.message==='string'),
      'PLUGIN_CONTRACT','Invalid JSON-RPC worker response or request id')
      clearTimeout(request.timer)
      this.pending.delete(msg.id)
      if (msg.error) request.reject(failed(msg.error.message))
      else request.resolve(msg.result)
      if (!this.pending.size && (this.sequence >= (this.spec.maxRequests ?? 1000) || this.overLimit())) this.close()
    }
  }
  request(method,params) {
    const id = ++this.sequence
    const body = JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n'
    return new Promise((resolve,reject)=>{
      const timer = setTimeout(()=>this.close(failed('Worker timeout in '+method)),this.spec.timeoutMs ?? 60000)
      this.pending.set(id,{resolve,reject,timer})
      this.child.stdin.write(body)
    })
  }
  close(error=failed('Worker closed')) {
    if (this.closed) return
    this.closed = true
    this.retire()
    for (const {reject,timer} of this.pending.values()) {
      clearTimeout(timer)
      reject(error)
    }
    this.pending.clear()
    this.child.stdin.destroy()
    this.child.stdout.destroy()
    this.child.stderr.destroy()
    if (this.child.exitCode===null && !this.child.signalCode) this.child.kill('SIGKILL')
  }
}

export class WorkerPool {
  channels = new Map()
  starts = 0
  closed = false
  run(fn) { return sessions.run(this,fn) }
  acquire(spec,start) {
    ensure(!this.closed,'PLUGIN_FAILED','Worker session closed')
    const {key,revision} = spec
    let channel = this.channels.get(key)
    if (channel && revision!==channel.spec.revision) {
      channel.close()
      channel = null
    }
    if (!channel) {
      if (this.channels.size>=16) {
        const idle = [...this.channels.values()].find(c=>!c.pending.size)
        ensure(idle,'PLUGIN_FAILED','Too many concurrent workers')
        idle.close()
      }
      channel = start(()=>this.channels.delete(key))
      this.starts++
      this.channels.set(key,channel)
    }
    return channel
  }
  request(spec,method,params) {
    return this.acquire(spec,retire=>new Channel(spec,retire)).request(method,params)
  }
  release(key) { this.channels.get(key)?.close() }
  close() {
    this.closed = true
    for (const channel of this.channels.values()) channel.close()
  }
}

// Callers without an owning watch/MCP/batch session still support plugins
// which speak only JSON-RPC. Their subprocess is scoped to a single request.
export async function request(spec,method,params) {
  if (activePool()) return activePool().request(spec,method,params)
  const pool = new WorkerPool()
  try { return await pool.request(spec,method,params) }
  finally { pool.close() }
}
