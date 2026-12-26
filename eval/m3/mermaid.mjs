// Optional independent reader. Install mermaid and jsdom outside the project.
import { createRequire } from 'node:module'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2],'package.json'))
const {JSDOM} = req('jsdom')
const {window} = new JSDOM('<body></body>')
Object.assign(globalThis,{window,document:window.document})
const {default:mermaid}=await import(pathToFileURL(req.resolve('mermaid')).href)
mermaid.initialize({startOnLoad:false,securityLevel:'strict'})
const counts=[]
for (const file of process.argv.slice(3)) {
  const text=fs.readFileSync(file,'utf8')
  const blocks=file.endsWith('.md')?[...text.matchAll(/^```mermaid\n([^]*?)^```/gm)].map(m=>m[1]):[text]
  if (!blocks.length) throw Error('No Mermaid block')
  for (const diagram of blocks) {
    if (!(await mermaid.parse(diagram))) throw Error('Not a diagram')
  }
  counts.push(blocks.length)
}
console.log(JSON.stringify(counts))
