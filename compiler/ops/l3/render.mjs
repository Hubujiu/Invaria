import path from 'node:path'
import { stage } from '../../core/stage.mjs'
import { record,object,string,list } from '../../core/schema.mjs'
import { ensure, json } from '../../core/util.mjs'
import { destination, publish } from '../../core/publish.mjs'
import { safePart } from '../../core/snapshot.mjs'
import { html } from '../../web/embed.mjs'
import { markdown, sarif } from '../../web/reports.mjs'

const formats = { html:['index.html',html],json:['model.json',json],sarif:['report.sarif',sarif],markdown:['report.md',markdown] }
const bySuffix = { '.html':'html','.md':'markdown','.json':'json','.sarif':'sarif' }

export const current = stage('l3.loadProjection',(_,{store,args})=>{
  const variants = args.variant ? [args.variant] : store.variants()
  ensure(variants.length,'NO_GENERATION','Run sync before exporting')
  return { ...store.latest(), sources:store.sources(),builds:variants.map(variant=>({projection:store.view('projection',variant)})) }
},{inputSchema:record})

function render(id,optional) {
  return stage(id,(work,{args,root,store})=>{
    if (optional && !args.out) return work
    const out = args.out ?? 'output/invaria'
    const suffix = bySuffix[path.extname(out).toLowerCase()]
    const format = args.format ?? suffix ?? 'all'
    ensure(!suffix || suffix===format,'INVALID_OUTPUT','File extension and format do not match')
    const prefix = args.prefix === '.' ? undefined : args.prefix
    ensure(!prefix || prefix.split('/').every(safePart),'INVALID_OUTPUT','Expected a project-relative SARIF prefix')
    const data = {schema:3,project:path.basename(path.resolve(root)),snapshotSha:work.snapshotSha,...(prefix && {prefix}),
      ...(work.review ? { review:work.review,baseSources:work.baseSources } : {generationId:store.latest().generationId}),
      projections:work.builds.map(b=>b.projection),sources:work.sources}
    const names = format==='all' ? Object.keys(formats) : [format]
    const files = names.map(name=>{
      const [filename,generate] = formats[name]
      const file = destination(root,suffix ? out : path.join(out,filename))
      const relative = path.relative(root,file).split(path.sep).join('/')
      ensure(!work.roots.some(r=>relative.startsWith(r+'/')) && !['invaria.json','invaria.analysis.json'].includes(relative),
        'INVALID_OUTPUT','Reports must be outside the source and policy paths')
      return [file,generate(data)]
    })
    work.artifacts = publish(files)
    return work
  },{mode:'write'})
}
export const renderOptional = render('l3.publishOptional',true)
export const renderAll = render('l3.publishAtomic',false)
export const exported = stage('l3.exported',work=>({snapshotSha:work.snapshotSha,artifacts:work.artifacts,
  variants:work.builds.map(b=>b.projection.variant)}),{outputSchema:object({snapshotSha:string,artifacts:list(string),variants:list(string)},['snapshotSha','artifacts','variants'])})
