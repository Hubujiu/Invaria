#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { ensure, failure } from '../util.mjs'

const commands = {
  sync: ['root','src','include','exclude','ref','profile','full'],
  find: ['limit','offset','owner','details','source'],
  slice: ['source'],
  anchors: ['limit','offset'],
  changes: ['limit','offset','since'],
  context: []
}
const help = `Invaria · Phase 1 范围兼容入口。全仓治理请使用 invaria sync
  sync [--root DIR] [--src PATHS] [--include GLOB] [--exclude GLOB] [--ref REV] [--profile ID] [--full]
  find NAME... [--owner Outer.Inner] [--details] [--source full|signature|body]
  slice ID [--source full|signature|body]
  anchors FILE
  changes --since N --g N
  context RANGE...
每次都要传 --cache DIR，使用仓库外的私有目录。只有 sync 更新索引。
查询只读已保存的源码，必须传 sync 的 --snapshot HASH。--g N 校验当前代。
find 接收 1..20 个不同名称。find、anchors、changes 支持 --offset N 和 --limit 1..50。位置从 1 开始，UTF-16 列，终点不含。
结构结果只供定位。请用 context 复读原文，由调用方分析语义。
操作成功或失败都向 stdout 输出一条 JSON。退出码 0 完成，1 引用或版本不符，2 输入或运行失败。`

async function main([command,...args]) {
  if (!command || ['help','--help','-h'].includes(command)) return console.log(help)
  if (command === '--describe') return console.log(JSON.stringify({commands,common:['cache','snapshot','g'],help}))
  const check = (ok, message) => ensure(ok, 'INVALID_INPUT', message)
  check(Object.hasOwn(commands,command), 'Unknown command. See --help')
  const options = Object.fromEntries(['cache','snapshot','g',...commands[command]].map(key =>
    [key,{type:['full','details'].includes(key) ? 'boolean' : 'string'}]))
  const {values:v,positionals:p,tokens} = parseArgs({args,options,allowPositionals:true,tokens:true})
  check(tokens.filter(t=>t.kind === 'option').length === Object.keys(v).length, 'Duplicate option')
  check(v.cache && (command === 'sync' || v.snapshot), 'Expected --cache and, for reads, --snapshot')
  for (const [key,value] of Object.entries(v)) {
    if (typeof value === 'string') check(value.trim() && value.length <= 8192, 'Invalid --' + key)
    if (['g','since','limit','offset'].includes(key)) {
      check(/^\d+$/.test(value) && Number.isSafeInteger(+value), 'Expected nonnegative integer --' + key)
      v[key] = Number(value)
    }
  }
  check(v.limit === undefined || v.limit >= 1 && v.limit <= 50, 'Expected --limit 1..50')
  check(!v.source || ['full','signature','body'].includes(v.source), 'Expected --source full|signature|body')
  check(p.every(s=>s.trim() && s.length <= 2080), 'Invalid argument')
  const single = ['slice','anchors'].includes(command)
  check(['context','find'].includes(command) ? p.length && p.length <= 20 : p.length === Number(single), 'Check arguments with --help')
  if (command === 'find') { check(new Set(p).size === p.length,'Duplicate name'); v.names = p }
  if (command === 'slice') v.id = p[0]
  if (command === 'anchors') v.file = p[0]
  if (command === 'context') v.ranges = p
  if (command === 'sync') v.root ??= process.cwd()
  if (command === 'changes') check(v.since >= 1 && v.g >= 1, 'Expected --since and --g')
  const {run} = await import('./store.mjs')
  console.log(JSON.stringify(await run(command,v)))
}

main(process.argv.slice(2)).catch(error => {
  // Older Node versions can interleave SQLite warnings with stderr.
  console.log(JSON.stringify(failure(error)))
  process.exitCode = ['STALE_SNAPSHOT','GENERATION_CHANGED','INVALID_CITATION'].includes(error.code) ? 1 : 2
})
