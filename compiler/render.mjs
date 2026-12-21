import fs from 'node:fs'
import { createHash } from 'node:crypto'
import dagre from '@dagrejs/dagre'
import { verdict } from './verdict.mjs'

function layout(model, portrait = false) {
  // Large graphs are explored from a module index and its directed neighbours.
  // Avoid quadratic layout work and tiny, illegible all-to-all diagrams.
  if (model.modules.length>12 || model.edges.length>24) return null
  const graph = new dagre.graphlib.Graph()
  const spread = model.modules.some(m=>model.edges.filter(e=>e.from===m.id || e.to===m.id).length >= 4)
  graph.setGraph(portrait ? { rankdir: 'TB', nodesep: 52, ranksep: 72, marginx: 15, marginy: 24 } :
    { rankdir: 'LR', nodesep: spread ? 38 : 88, ranksep: spread ? 152 : 130, marginx: 28, marginy: 34 })
  for (const m of model.modules) graph.setNode(m.id, { width: 168, height: 100 })
  for (const e of model.edges) graph.setEdge(e.from, e.to, { weight: e.evidence.some(x => x.kind === 'call') ? 3 : 1 })
  dagre.layout(graph)
  return { size: graph.graph(), nodes: model.modules.map(m => graph.node(m.id)),
    paths: model.edges.map(e => graph.edge(e.from, e.to).points) }
}

export function render(model) {
  const read = file => fs.readFileSync(new URL('./web/' + file, import.meta.url), 'utf8').replace(/\r\n?/g,'\n')
  const icons = JSON.parse(read('../../vendor/icons.json'))
  const license = read('../../vendor/LUCIDE-LICENSE')
  const script = read('builds.js')+'\nfunction mount(data,mode,issue,filter,listen) {\n'+
    ['map.js','neighborhood.js','review.js','source.js'].map(read).join('\n')+'\n}'
  const pin = createHash('sha256').update(script).digest('base64')
  const layouts=model.variants?.map(view=>({variant:view.variant,landscape:layout(view),portrait:layout(view,true)}))
  const data = JSON.stringify({ model, icons, landscape: layout(model), portrait: layout(model, true), layouts, status: verdict(model).status }).replaceAll('<', '\\u003c')
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${pin}'; base-uri 'none'; form-action 'none'">
<!-- ${license} -->
<title>Invaria · 架构地图</title><style>${read('map.css')}</style>
<body><main id="app"></main><script type="application/json" id="data">${data}</script>
<script>${script}</script></body></html>\n`
}
