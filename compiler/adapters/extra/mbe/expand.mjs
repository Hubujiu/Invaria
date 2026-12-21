// Deliberately no WASI imports. The only input is one array of reviewed
// operation codes and untrusted token strings. Never use paths from it.
import fs from 'node:fs'
import {createHash} from 'node:crypto'
const bytes=fs.readFileSync(new URL('./engine.wasm',import.meta.url))
const expected=fs.readFileSync(new URL('./engine.sha256',import.meta.url),'ascii').split(' ')[0]
if(createHash('sha256').update(bytes).digest('hex')!==expected)throw Error('Rust macro engine checksum mismatch')
const engine=new WebAssembly.Module(bytes)
if(WebAssembly.Module.imports(engine).length)throw Error('Macro engine must have no host imports')
let remaining=8*1024*1024
function expand([def,args,mode]) {
  const input=Buffer.from(def+args)
  if(input.length>131072 || remaining<=0)return null
  try {
    const {memory,INPUT,run}=new WebAssembly.Instance(engine,{}).exports
    new Uint8Array(memory.buffer,INPUT.value,input.length).set(input)
    const region=run(input.length,Buffer.byteLength(def),mode)
    if(!region)return null
    const length=Number(region&0xffffffffn)
    if((remaining-=length)<0)return null
    return new TextDecoder('utf-8',{fatal:true}).decode(new Uint8Array(memory.buffer,Number(region>>32n),length))
  }catch(err) {
    if(err instanceof WebAssembly.RuntimeError)return null
    throw err
  }
}
const batch=JSON.parse(fs.readFileSync(0,'utf8'))
process.stdout.write(JSON.stringify(batch.map(expand)))
