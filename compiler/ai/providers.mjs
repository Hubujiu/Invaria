import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { finished } from 'node:stream/promises'
import { ensure, InvariaError, strictJSON } from '../core/util.mjs'

const limit = 128*1024
async function output(stream,max=limit) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.byteLength
    ensure(size<=max,'AI_OUTPUT_LIMIT','AI response exceeded the size limit')
    chunks.push(chunk)
  }
  return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size))
}

// This is an explicitly trusted program, not a sandbox. Give each invocation
// separate scratch space and no inherited credentials, hooks or project cwd.
export async function commandAnswer({command,args},request,signal) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(),'invaria-ai-'))
  const windows = process.platform==='win32'
  const env = {HOME:cwd,TMPDIR:cwd,LANG:'C.UTF-8',...(windows ?
    {USERPROFILE:cwd,TEMP:cwd,TMP:cwd,SystemRoot:process.env.SystemRoot} : {PATH:'/usr/bin:/bin'})}
  let child
  function stop() {
    if (!child?.pid) return
    child.stdin.destroy()
    child.stdout.destroy()
    if (!windows) {
      // A wrapper may exit before its model process closes the stdio pipes.
      try { process.kill(-child.pid,'SIGKILL'); return } catch {}
    }
    child.kill('SIGKILL')
  }
  try {
    child = spawn(command,args,{cwd,env,shell:false,detached:!windows,windowsHide:true,stdio:['pipe','pipe','ignore']})
    signal.addEventListener('abort',stop,{once:true})
    const result = Promise.all([output(child.stdout),once(child,'close'),finished(child.stdin)])
    child.stdin.end(JSON.stringify(request)+'\n')
    const [text,[code]] = await result
    ensure(code===0,'AI_PROVIDER_FAILED','AI command exited unsuccessfully')
    return text
  } catch (error) {
    if (!signal.aborted) stop()
    throw error
  } finally {
    signal.removeEventListener('abort',stop)
    fs.rmSync(cwd,{recursive:true,force:true})
  }
}

// The endpoint, transport and absence of conversation state are fixed.
// Neither project files nor the context can redirect source or credentials.
export async function openaiAnswer({model},key,{instructions,schema,context},signal) {
  const response = await fetch('https://api.openai.com/v1/responses',{
    method:'POST',redirect:'error',signal,
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
    body:JSON.stringify({model,store:false,instructions,input:JSON.stringify(context),max_output_tokens:4096,
      text:{format:{type:'json_schema',name:'invaria_answer',schema,strict:true}}})
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new InvariaError('AI_PROVIDER_FAILED','OpenAI request failed (HTTP '+response.status+')')
  }
  const body = await output(response.body,limit*2)
  let result
  try { result = strictJSON(body) } catch { throw new InvariaError('AI_INVALID_ANSWER','Invalid provider JSON') }
  const messages = Array.isArray(result?.output) ? result.output.filter(item=>item?.type!=='reasoning') : []
  const [message] = messages
  const item = message?.content?.[0]
  ensure(result?.status==='completed' && !result.error && messages.length===1 &&
    message?.type==='message' && message.role==='assistant' && message.status==='completed' &&
    Array.isArray(message.content) && message.content.length===1 && item?.type==='output_text' &&
    typeof item.text==='string','AI_INVALID_ANSWER','Expected one complete assistant response')
  ensure(Buffer.byteLength(item.text)<=limit,'AI_OUTPUT_LIMIT','AI response exceeded the size limit')
  return item.text
}
