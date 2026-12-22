import { spawn } from 'node:child_process'
import { activePool,monitorMemory } from '../worker.mjs'
import { ensure, InvariaError, isObject } from '../../core/util.mjs'
import { lineIndex } from '../../core/snapshot.mjs'

// Servers receive open buffers under a virtual URI. Do not pass a checkout,
// build command, workspace settings or an executable from the analyzed tree.
const uri = file=>'file:///__invaria__/'+file.split('/').map(encodeURIComponent).join('/')
function endOf(text) {
  const lines = lineIndex(text)
  const {begin,stop} = lines.span(lines.count)
  return {line:lines.count-1,character:stop-begin}
}

class Client {
  documents = new Map()
  pending = new Set()
  version = 0
  uses = 0
  queue = Promise.resolve()
  constructor(spec,retire,rpc) {
    this.spec = spec
    this.retire = retire
    const child = this.child = spawn(spec.runtime,spec.argv,{cwd:spec.cwd,stdio:'pipe',windowsHide:true})
    this.overLimit = monitorMemory(child,spec,error=>this.close(error))
    child.stderr.on('error',()=>this.close())
    child.stderr.resume()
    const connection = this.connection = rpc.createMessageConnection(
      new rpc.StreamMessageReader(child.stdout),new rpc.StreamMessageWriter(child.stdin))
    child.on('error',()=>this.close())
    child.stdin.on('error',()=>this.close())
    child.on('close',()=>this.close())
    connection.onClose(()=>this.close())
    connection.onError(()=>this.close())
    connection.onRequest('workspace/configuration',params=>params.items.map(()=>null))
    connection.onRequest('workspace/applyEdit',()=>({applied:false}))
    connection.listen()
  }
  close(reason=new InvariaError('PLUGIN_FAILED','LSP connection closed')) {
    if (this.closed) return
    this.closed = reason
    this.retire()
    this.connection.dispose()
    this.child.stdin.destroy()
    this.child.stdout.destroy()
    this.child.stderr.destroy()
    if (this.child.exitCode===null && !this.child.signalCode) this.child.kill('SIGKILL')
  }
  async analyze(input) {
    const {connection} = this
    if (!this.capabilities) {
      const result = await connection.sendRequest('initialize',{processId:process.pid,rootUri:null,workspaceFolders:null,
        capabilities:{general:{positionEncodings:['utf-16']},textDocument:{definition:{linkSupport:true}}}})
      const options = result?.capabilities
      ensure(options?.definitionProvider && (!options.positionEncoding || options.positionEncoding==='utf-16'),
        'PLUGIN_CONTRACT','Expected UTF-16 textDocument/definition support')
      const sync = options.textDocumentSync
      ensure([1,2].includes(sync?.change ?? sync) && sync?.openClose!==false,
        'PLUGIN_CONTRACT','Expected open/close and full or incremental buffer synchronization')
      await connection.sendNotification('initialized',{})
      this.capabilities = options
    }
    if (!input) return {ok:true,checked:'lsp'}
    const sync = this.capabilities.textDocumentSync
    const incremental = (sync?.change ?? sync)===2
    for (const file of this.documents.keys()) if (!Object.hasOwn(input.files,file)) {
      await connection.sendNotification('textDocument/didClose',{textDocument:{uri:uri(file)}})
      this.documents.delete(file)
    }
    const paths = new Map()
    for (const [file,text] of Object.entries(input.files)) {
      const key = uri(file), before = this.documents.get(file)
      paths.set(key,file)
      if (before===text) continue
      const doc = {uri:key,version:++this.version}
      if (before===undefined) await connection.sendNotification('textDocument/didOpen',{
        textDocument:{...doc,languageId:this.spec.languageId,text}
      })
      else await connection.sendNotification('textDocument/didChange',{textDocument:doc,contentChanges:[
        {...(incremental && {range:{start:{line:0,character:0},end:endOf(before)}}),text}
      ]})
      this.documents.set(file,text)
    }
    const hints = []
    for (const site of input.points) {
      const result = await connection.sendRequest('textDocument/definition',{
        textDocument:{uri:uri(site.file)},position:{line:site.line-1,character:site.column-1}
      })
      if (result===null) continue
      for (const target of [result].flat()) {
        const address = target?.targetUri ?? target?.uri
        ensure(typeof address==='string' && address,'PLUGIN_CONTRACT','Invalid LSP definition URI')
        const file = paths.get(address)
        const pos = (target?.targetSelectionRange ?? target?.range)?.start
        ensure(isObject(pos) && Number.isSafeInteger(pos.line) && pos.line>=0 &&
          Number.isSafeInteger(pos.character) && pos.character>=0,'PLUGIN_CONTRACT','Invalid LSP definition position')
        if (file) hints.push({site,definition:{file,line:pos.line+1,column:pos.character+1}})
      }
    }
    return {hints,skipped:[]}
  }
  run(input) {
    // A concurrent probe must never re-initialize a connection or splice
    // another build's changes into this build's definition requests.
    const request = this.queue.then(()=>this.execute(input))
    this.queue = request.catch(()=>{})
    return request
  }
  async execute(input) {
    if (this.closed) throw this.closed
    let timer
    const token = {}
    this.pending.add(token)
    try {
      const timeout = new Promise((_,reject)=>{
        timer = setTimeout(()=>reject(new InvariaError('PLUGIN_FAILED','LSP request timeout')),this.spec.timeoutMs ?? 60000)
      })
      const result = await Promise.race([this.analyze(input),timeout])
      if (++this.uses>=(this.spec.maxRequests ?? 1000) || this.overLimit()) this.close()
      return result
    } catch (err) {
      if (this.closed) throw this.closed
      this.close()
      throw err
    } finally { clearTimeout(timer); this.pending.delete(token) }
  }
}

export async function lsp(spec,input) {
  const rpc = await import('vscode-jsonrpc/node')
  const pool = activePool()
  const client = pool ? pool.acquire(spec,retire=>new Client(spec,retire,rpc)) : new Client(spec,()=>{},rpc)
  try { return await client.run(input) }
  finally { if (!pool) client.close() }
}
