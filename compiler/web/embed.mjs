import {lineIndex} from '../core/snapshot.mjs'
import { candidateIds, staticCandidates } from '../core/facts.mjs'
import { compare, ensure, group, InvariaError, siteOf, unique } from '../core/util.mjs'
import { pending } from '../model/projection.mjs'
import { ids, pathConclusion } from '../model/reasoning.mjs'
import { page } from '../model/navigation.mjs'
import { effectKernel } from '../model/effects.mjs'
import fs from 'node:fs'
import { createHash } from 'node:crypto'

const asset = name => fs.readFileSync(new URL(name,import.meta.url),'utf8')
const escape = value => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g,
  c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))
const icons = JSON.parse(asset('assets/icons.json'))
const names = ['git-branch','git-compare','git-pull-request','layers','blocks','layout-grid','network','route','workflow','shield-check',
  'shield-alert','history','activity','search','command','circle-check','circle-help','circle-alert','arrow-right','arrow-left',
  'chevron-right','chevron-down','zoom-in','zoom-out','expand','list-filter','code-xml','file-code','files','x','triangle-alert',
  'database','copy','check','book-open','panel-left','scan','eye','arrow-up-right','terminal','refresh-cw','plus','minus','braces']
const sprite = names.map(name=>'<symbol id="i-'+name+'" viewBox="0 0 24 24">'+icons[name]+'</symbol>').join('')

export function singleFile(title,body,css,js) {
  const hash = createHash('sha256').update(js).digest('base64')
  const csp = "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-"+hash+"'; img-src data:; base-uri 'none'; form-action 'none'; object-src 'none'"
  return '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<meta http-equiv="Content-Security-Policy" content="'+csp+'"><title>'+title+'</title><style>'+css+'</style></head><body>'+
    '<svg aria-hidden="true" width="0" height="0" style="position:absolute">'+sprite+'</svg>'+
    '<div id="app"></div><script type="application/json" id="data">'+escape(body)+'</script>'+
    '<script>'+js+'</script><!-- '+asset('assets/LUCIDE-LICENSE').replaceAll('--','—')+' --></body></html>\n'
}
// Only trusted compiler functions enter the hashed script. Snapshot data
// stays in the separate JSON block, including all target names and sources.
const shared = {compare,unique,group,siteOf,InvariaError,ensure,staticCandidates,candidateIds,pending,ids,pathConclusion,page,...effectKernel}
const query = 'const offlineEffects = (()=>{\n'+
  Object.entries(shared).map(([key,fn])=>'const '+key+' = '+fn.toString()).join('\n')+
  '\nreturn (p,g,args)=>effectQuery(p,g,args,page,e=>e)\n})()'

export function html(data) {
  const script = ['dom.js','map.js','graph.js','details.js','effects.js','panels.js'].map(asset).join('\n')
  const css = asset('map.css')+'\n'+asset('effects.css')
  return singleFile('Invaria · 架构地图',data,css,"(()=>{\n'use strict'\n"+lineIndex.toString()+'\n'+query+'\n'+script+'\nrender()\n})()')
}
