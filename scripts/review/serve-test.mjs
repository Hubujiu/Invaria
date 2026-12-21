import assert from 'node:assert/strict'
import {once} from 'node:events'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {request} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {serveReview} from './serve.mjs'

test('serve one frozen review on IPv4 loopback without exposing adjacent files',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'review-viewer-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'Invaria-review.html')
  const html=`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<title>Invaria · 库存写入验收</title><p>订单绕写</p>`
  const other=join(dir,'another.html')
  writeFileSync(other,'private')
  await assert.rejects(serveReview(other),/Invaria-review/)
  writeFileSync(file,html)
  const {url,close}=await serveReview(file)
  t.after(close)
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/$/)
  writeFileSync(file,'changed')
  async function read(path,method='GET',headers={}){
    const req=request(url,{path,method,headers,agent:false})
    const ready=once(req,'response')
    req.end()
    const [res]=await ready
    let body=''
    for await (const chunk of res.setEncoding('utf8')) body+=chunk
    return {status:res.statusCode,headers:res.headers,body}
  }
  const main=await read('/')
  assert.equal(main.status,200)
  assert.equal(main.body,html)
  assert.equal(main.headers['content-type'],'text/html; charset=utf-8')
  assert.equal(main.headers['cache-control'],'no-store')
  const head=await read('/','HEAD')
  assert.equal(head.status,200)
  assert.equal(+head.headers['content-length'],Buffer.byteLength(html))
  assert.equal(head.body,'')
  for(const [expected,...options] of [
    [204,'/favicon.ico'],[404,'/another.html'],[404,'/?file=another.html'],
    [404,'/../another.html'],[405,'/','POST'],[400,'/','GET',{Host:'example.invalid'}]
  ]){
    const res=await read(...options)
    assert.equal(res.status,expected)
    assert.equal(res.body,'')
  }
})
