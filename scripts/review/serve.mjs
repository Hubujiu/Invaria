// View a trusted review on this machine if the browser cannot open local files.
// Snapshot one document before listening. Never map request URLs to files.
import {readFileSync,realpathSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {createServer} from 'node:http'
import {once} from 'node:events'

export async function serveReview(file){
  const html=readFileSync(file)
  const head=html.subarray(0,4096).toString()
  if(!head.includes('<title>Invaria · 库存写入验收</title>') || !head.includes("default-src 'none'"))
    throw new Error('请选择可信的 Invaria-review.html 文件')
  const server=createServer((req,res)=>{
    const reply=(code,headers={},data)=>res.writeHead(code,{
      'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
      'X-Frame-Options':'DENY','Cross-Origin-Resource-Policy':'same-origin',
      ...headers
    }).end(data)
    if(req.headers.host!==host) return reply(400)
    if(!['GET','HEAD'].includes(req.method)) return reply(405,{Allow:'GET, HEAD'})
    if(req.url==='/favicon.ico') return reply(204)
    if(req.url!=='/') return reply(404)
    reply(200,{'Content-Type':'text/html; charset=utf-8','Content-Length':html.length},
      req.method==='HEAD'?undefined:html)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const host='127.0.0.1:'+server.address().port
  return {url:'http://'+host+'/',close:()=>new Promise(resolve=>server.close(resolve))}
}

if(process.argv[1] && fileURLToPath(import.meta.url)===realpathSync(process.argv[1])){
  try{
    if(process.argv.length>3) throw new Error('请运行 node serve.mjs [Invaria-review.html]')
    const {url}=await serveReview(process.argv[2]??'Invaria-review.html')
    console.log(url)
    console.log('仅供本机浏览。按 Ctrl+C 停止。')
  }catch(e){
    console.error(e.message)
    process.exitCode=2
  }
}
