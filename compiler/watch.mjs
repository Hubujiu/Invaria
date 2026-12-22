import fs from 'node:fs'
import path from 'node:path'
import { analysisFile, bindingsFile } from './core/snapshot.mjs'
import { WorkerPool } from './plugins/worker.mjs'
import { bus } from './commands/index.mjs'
import { failure } from './core/util.mjs'

// Only watch selected source directories. Include a shallow parent watch to
// notice a root being renamed or created, but never crawl dependency trees.
export function observe(root, roots, notify, debounceMs = 100, actor = 'human', pool) {
  const listeners = new Map()
  let closed = false, timer, running = false, dirty = false
  function schedule() {
    if (closed) return
    dirty = true
    clearTimeout(timer)
    timer = setTimeout(flush,debounceMs)
  }
  async function flush() {
    if (closed || running) return
    running = true
    dirty = false
    try {
      refresh()
      const sync = () => bus.dispatch('sync',{src:roots.join(',')},{root,actor})
      const result = await (pool ? pool.run(sync) : sync())
      if (!closed) notify(result)
    } catch (error) {
      if (!closed) notify(failure(error))
    } finally {
      running = false
      if (dirty) schedule()
    }
  }
  function subscribe(dir,deep) {
    const key = dir + (deep?'/':'')
    if (listeners.has(key)) return
    const handle = fs.watch(dir,{recursive:deep},(event,name)=>{
      if (!name) return schedule()
      const file = path.relative(root,path.join(dir,name)).split(path.sep).join('/')
      if (file.split('/').some(s=>['.git','.invaria','node_modules','__pycache__'].includes(s))) return
      if (file === analysisFile || file === bindingsFile ||
          roots.some(r => file===r || file.startsWith(r+'/') || r.startsWith(file+'/'))) {
        if (event === 'rename' && roots.some(r=>r===file || r.startsWith(file+'/'))) {
          for (const [old,watch] of listeners) if (old.startsWith(path.join(root,file)+'/')) {
            watch.close()
            listeners.delete(old)
          }
        }
        schedule()
      }
    })
    handle.on('error',error=>{
      handle.close()
      listeners.delete(key)
      if (!closed) notify(failure(error))
    })
    listeners.set(key,handle)
  }
  function refresh() {
    subscribe(root,false)
    for (const dir of roots) {
      let parent = root
      for (const part of dir.split('/')) {
        parent = path.join(parent,part)
        if (!fs.lstatSync(parent,{throwIfNoEntry:false})?.isDirectory()) break
        subscribe(parent,parent === path.join(root,dir))
      }
    }
  }
  function close() {
    closed = true
    clearTimeout(timer)
    for (const listener of listeners.values()) listener.close()
    listeners.clear()
  }
  try { refresh() } catch (e) { close(); throw e }
  return close
}

// CLI and MCP own the lifetime of a subscription, while every analysis
// including the initial pass is an ordinary command on the shared bus.
export function session(root,actor,notify) {
  const pool = new WorkerPool()
  let stop
  return {
    pool,
    async invoke(name,args) {
      try {
        const result = await pool.run(()=>bus.dispatch(name,args,{root,actor}))
        if (['plugin remove','plugin disable'].includes(bus.lookup(name).name))
          pool.release(result.change.before.source)
        if (bus.lookup(name).name==='undo' && result.change.retired) pool.release(result.change.retired)
        if (bus.lookup(name).name === 'watch') {
          stop?.()
          stop = observe(root,result.roots,notify,args.debounceMs,actor,pool)
        }
        return result
      } catch (error) { return failure(error) }
    },
    close() { stop?.(); pool.close() }
  }
}
