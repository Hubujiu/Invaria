import fs from 'node:fs'
import { singleFile } from '../web/embed.mjs'

const asset = file=>fs.readFileSync(new URL(file,import.meta.url),'utf8')
export function dashboard(report) {
  const script = asset('../web/dom.js')+'\n'+asset('dashboard.js')
  return singleFile('Invaria · 验收报告',report,asset('../web/map.css')+'\n'+asset('dashboard.css'),
    "(()=>{\n'use strict'\n"+script+'\n})()')
}
