#!/usr/bin/env node
import path from 'node:path'
import { existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { json, snapshot } from './snapshot.mjs'
import { verdict, readModel, release, selectVariant } from './verdict.mjs'
import { route, routeData } from './route.mjs'

const readerOnly = !existsSync(new URL('./model.mjs',import.meta.url))
const queries=['find','search','refs','impact','changes','trace','deps','coverage','findings','explain','read']
const readerCommands=new Set([...queries,'route','index','contracts','notes','verify'])
const help = readerOnly ? `Invaria reader · node cli.mjs <command> [--model FILE] [--sha256 HEX]
  route ENTITY [ENTRY]       --caller FILE[#SYMBOL] --locations --format json
  find [QUERY]               entries, notes, identifiers and literal text
  search TEXT                --module NAME --locations --index DIR
  refs TARGET                --direction in|out --kind call|reference|read|write|unknown --module PEER
  index                      --index DIR builds a private literal-search index
  deps [MODULE]              direct dependencies
  changes                    PR changes and affected tests, --policy for declaration changes
  coverage                   unresolved evidence and inactive ranges
  trace START END            confirmed path to a symbol or entity
  impact TARGET              --depth 1..12 --possible
  findings [ENTITY]          --group-callbacks --related ID
  explain FINDING_ID         diagnostic evidence
  read FILE LINE             --lines 1..12 --column N
  contracts                  all build signatures and verification subjects
  notes                      commentary fingerprints and freshness
  verify DIR                 verify a report directory without --model
Queries accept --limit and --offset. Use --variant NAME to select one build.
Exit 0 pass, 1 blocked, 2 input/tool error, 3 separate policy review required.
` : `invaria <command> [--root DIR] [--head REV]
  --sources DIR[,DIR...]     trusted relative source directories (default src)
  --variant NAME             select one build for navigation, keep the aggregate verdict
  languages                  list registered source extensions and analysis backends
  doctor [--root DIR]        probe installed analyzers on trusted examples, optionally only those in DIR
  scan                       inspect neutral source facts, no policy required
  draft                      propose ownership for review on stdout only
  contracts [--base REV]     inspect signatures and verification subjects, optionally from --model FILE
  index --model FILE --index DIR  build a private literal-search index
  check [--out DIR]          compile and enforce invaria.json
  pr --base REV [--full]     compare under the base policy, flag edits, optionally disable reuse
  verify DIR [--sha256 HEX]  verify all reports (optionally pin the manifest) and return their exit code
  route ENTITY [ENTRY]       minimal context, optionally --model FILE or --caller FILE[#SYMBOL]
                             --locations omits snippets, --format json returns structured evidence
  find [QUERY]               find entries, notes, identifiers or literal text in --model FILE
  search TEXT                literal source locations, optionally --locations to omit snippets
                             both accept --module NAME and a private --index DIR
  refs TARGET                each use of a symbol, entity binding or file, --direction in|out
                             --kind call|reference|read|write|unknown --module PEER
  impact TARGET              affected readers and callers, --depth 1..12, with --model FILE
                             --possible shows only unresolved alternatives
  changes                    file impact before and after a PR, --policy for declaration changes
  trace START END            confirmed path from a function ID to a symbol or entity, --depth 1..64
  deps [MODULE]              observed direct dependencies, including imports
  coverage                   analysis coverage, unresolved evidence and inactive ranges
  findings [ENTITY]          locations of trusted and proposed findings in --model FILE
                             --group-callbacks summarizes repeated contracts, --related ID expands one
  explain FINDING_ID         page a diagnostic witness without copying source, with --model FILE
  read FILE LINE             source in --model FILE, --lines 1..12 [--column N]
  notes                      show commentary fingerprints, optionally from --model FILE
  map --model FILE --out DIR render an existing model
  reference ENTITY ENTRY     optional offline AEL + Codebase Memory comparison (--model FILE)
Without --head the current working tree is used. check, pr and map accept --out DIR,
--format json|sarif|text and --prefix REPO_SUBDIR for CI report paths.
Use --sha256 HEX with --model to verify the exact file against a trusted digest.
Exit 0 pass, 1 blocked, 2 input/tool error, 3 separate policy review required.
`

async function run() {
  if(process.argv.length===3 && ['--version','-V','version'].includes(process.argv[2])){
    process.stdout.write('Invaria '+release+'\n')
    return 0
  }
  const { values: v, positionals: [cmd, ...args], tokens } = parseArgs({
    allowPositionals: true, tokens:true,
    options: { ...Object.fromEntries(['root','head','base','out','model','sha256','format','prefix','limit','offset','lines','depth','column','caller','sources','variant','index','module'].map(k => [k, { type: 'string' }])),
      locations:{type:'boolean'},'group-callbacks':{type:'boolean'},related:{type:'string'},
      direction:{type:'string'},kind:{type:'string'},policy:{type:'boolean'},
      possible:{type:'boolean'},full:{type:'boolean'}, help: { type: 'boolean', short: 'h' } }
  })
  if (v.help) { process.stdout.write(help); return 0 }
  if(readerOnly && (!readerCommands.has(cmd) || cmd!=='verify'&&!v.model))
    throw Error('Source analysis requires the full compiler. Use a supported reader command with --model FILE.\n'+help)
  const seen = new Set()
  for (const token of tokens) if (token.kind==='option') {
    if (token.value === '' || seen.has(token.name)) throw Error('Empty or repeated --'+token.name)
    seen.add(token.name)
  }
  if (cmd==='index') {
    if(args.length || !v.model || !v.index ||
       [...seen].some(k=>!['model','sha256','index'].includes(k)))
      throw Error('index --model FILE --index DIR [--sha256 HEX]')
    const { updateIndex }=await import('./text-index.mjs')
    const graph=readModel(v.model,v.sha256)
    const {exit,status}=verdict(graph)
    process.stdout.write(json({exit,status,...updateIndex(graph,v.index)}))
    return exit
  }
  if (cmd === 'verify') {
    if (args.length!==1 || [...seen].some(key=>key!=='sha256')) throw Error('verify DIR [--sha256 HEX]')
    const {verifyOutput}=await import('./publish.mjs')
    const result=verifyOutput(args[0],v.sha256)
    process.stdout.write(json(result))
    return result.exit
  }
  if (cmd === 'doctor') {
    if(args.length || [...seen].some(k=>!['root','sources'].includes(k)) || (v.sources&&!v.root))
      throw Error('doctor [--root DIR [--sources DIR[,DIR...]]]')
    const {doctor}=await import('./doctor.mjs')
    const result=doctor(v.root?snapshot(path.resolve(v.root),undefined,v.sources):undefined)
    process.stdout.write(json(result))
    return result.exit
  }
  const report = ['check','pr','map'].includes(cmd)
  const query = queries.includes(cmd)
  if(v.index && !['find','search'].includes(cmd))throw Error('Use --index with find or search')
  if(v.module && !['find','search','refs'].includes(cmd))throw Error('Use --module with find, search or refs')
  if((v.direction || v.kind) && cmd!=='refs')throw Error('Use --direction and --kind with refs')
  if(v.variant && !query && cmd!=='route')throw Error('--variant is only valid for navigation')
  if (!report && (v.out || v.prefix || v.format && cmd!=='route')) throw Error('Invalid output options')
  if (v.format && !['json','sarif','text'].includes(v.format)) throw Error('Invalid --format')
  if (cmd==='route' && v.format==='sarif' || v.locations && !['route','search'].includes(cmd))
    throw Error('Use route [--format json] [--locations]')
  if (((v.limit||v.offset) && (!query || cmd==='read')) ||
      ((v['group-callbacks']||v.related) && cmd!=='findings') || (v.policy && cmd!=='changes') ||
      (v.depth && !['impact','trace'].includes(cmd)) || (v.possible && cmd!=='impact') ||
      (v.caller && (cmd!=='route'||args.length!==2)) ||
      ((v.lines||v.column) && cmd!=='read')) throw Error('Invalid query options')
  if(cmd==='read' && !/^\d+$/.test(args[1])) throw Error('Expected a line number')
  for(const k of ['limit','offset','lines','depth','column']) if(v[k]!==undefined) {
    if(!/^\d+$/.test(v[k])) throw Error('Expected integer --'+k)
    v[k]=Number(v[k])
  }
  if (v.full && cmd!=='pr') throw Error('--full is only valid for pr')
  if (cmd === 'languages' && !args.length && !Object.keys(v).length) {
    const { adapters } = await import('./facts.mjs')
    process.stdout.write(json(adapters))
    return 0
  }
  const [min,max]=new Map([['route',[1,2]],['reference',[2,2]],['read',[2,2]],
    ['find',[0,1]],['search',[1,1]],['refs',[1,1]],['trace',[2,2]],['deps',[0,1]],
    ['findings',[0,1]],['explain',[1,1]],['impact',[1,1]]]).get(cmd)??[0,0]
  if(args.length<min || args.length>max) throw Error(help)
  if (v.base !== undefined && !['pr','contracts'].includes(cmd)) throw Error('--base requires pr or contracts')
  if (v.sha256 !== undefined && !v.model) throw Error('--sha256 requires --model FILE')
  if(v.sources && v.model && !v.root) throw Error('Supply --root DIR to compare the source directories with a model')
  if (v.head === '' || v.base === '' || v.root === '') throw Error('Empty revision or root')
  if (query && !v.model) throw Error('Query requires --model FILE')
  if (v.model && ((!query && !['route','map','reference','contracts','notes'].includes(cmd)) || v.head || v.base ||
      (v.root && !query && cmd !== 'route'))) throw Error('Use --model with queries, map or reference, without --head')
  if (cmd === 'reference' && (!v.model || v.out)) throw Error('reference requires --model FILE, prints JSON to stdout')
  if (cmd === 'map' && !(v.model && v.out)) throw Error('map requires --model FILE --out DIR')
  if (cmd === 'pr' && !v.base) throw Error('pr requires --base REV')
  if (!query && !['scan','draft','check','pr','notes','contracts','route','map','reference'].includes(cmd)) throw Error(help)
  const root = path.resolve(v.root ?? '.')
  const input = v.model ? undefined : snapshot(root,v.head,v.sources)
  if (cmd === 'scan' || cmd === 'draft') {
    const { extract } = await import('./facts.mjs')
    const { draft } = await import('./architecture.mjs')
    const facts = extract(input.sources,input.analysis,input.sourceRoots)
    const proposal=g=>draft(g,input.sources,input.sourceRoots)
    const result=cmd==='scan'?facts:proposal(facts)
    if(cmd==='draft' && facts.variants?.some(v=>json(proposal(v.facts))!==json(result)))
      throw Error('Builds yield different proposals. Review scan --root DIR before drafting.')
    process.stdout.write(json(result))
    return facts.problems.length || facts.variants?.some(v=>v.facts.problems.length) ? 1 : 0
  }
  // A precompiled route needs only Node and the reader, even without node_modules.
  let model
  if (v.model) model = readModel(v.model, v.sha256)
  else if (cmd === 'pr' || cmd==='contracts'&&v.base) {
    const { review } = await import('./pr.mjs')
    model = review(snapshot(root,v.base,v.sources),input,{incremental:!v.full})
  } else {
    const { compile } = await import('./model.mjs')
    model = compile(input)
  }
  if (cmd === 'reference') {
    const { reference } = await import('./reference.mjs')
    process.stdout.write(json(await reference(model, ...args)))
    return verdict(model).exit
  }
  if (cmd === 'route' || query) {
    model=selectVariant(model,v.variant)
    if (v.model && v.root && snapshot(root,undefined,v.sources).digest !== model.digest)
      throw Error('Stale model: source, policy or commentary changed. Recompile before editing.')
    if(query) {
      const {navigatorFor}=await import('./query.mjs')
      let index
      if(v.index) {
        const {openIndex}=await import('./text-index.mjs')
        index=openIndex(model,v.index)
      }
      const q=navigatorFor(model,{textIndex:index})
      const opts={limit:v.limit,offset:v.offset}
      const request={
        find:{...opts,query:args[0],module:v.module},
        search:{...opts,query:args[0],module:v.module,includeSource:!v.locations},
        refs:{...opts,target:args[0],direction:v.direction,kind:v.kind,module:v.module},
        deps:{...opts,module:args[0]},changes:{...opts,policy:v.policy},coverage:opts,
        trace:{...opts,start:args[0],end:args[1],depth:v.depth},
        findings:{...opts,entity:args[0],groupCallbacks:v['group-callbacks'],related:v.related},
        explain:{...opts,id:args[0]},
        impact:{...opts,target:args[0],depth:v.depth,possible:v.possible},read:{file:args[0],line:Number(args[1]),lines:v.lines,column:v.column}
      }
      try { process.stdout.write(json(q[cmd](request[cmd]))) } finally { index?.close?.() }
    } else if (v.format==='json') process.stdout.write(json(routeData(model,args[0],args[1],!v.locations,v.caller)))
    else process.stdout.write(route(model,args[0],args[1],v.caller,!v.locations))
    return verdict(model).exit
  }
  if (cmd === 'notes') {
    process.stdout.write(json(model.modules.map(({ id, digest, note }) => ({ id, digest, state: note.state }))))
    return verdict(model).exit
  }
  if (cmd==='contracts') {
    const {contractManifest}=await import('./contracts.mjs')
    process.stdout.write(json(contractManifest(model)))
    return verdict(model).exit
  }
  if (v.out) {
    const { render } = await import('./render.mjs')
    const { publish } = await import('./publish.mjs')
    const dir=path.resolve(v.out)
    const protectedDirs=(model.sourceRoots??['src']).map(p=>path.join(root,p))
    if (dir===root || protectedDirs.some(p=>dir===p || dir.startsWith(p+path.sep)))
      throw Error('Choose a separate output directory outside the source tree')
    publish(dir,model,render(model),v.prefix)
  }
  const result = verdict(model)
  if (v.format==='sarif' || v.format==='text') {
    const {sarif,plain}=await import('./report.mjs')
    process.stdout.write(v.format==='sarif'?json(sarif(model,v.prefix)):plain(model))
  } else process.stdout.write(json(result))
  return result.exit
}

try { process.exitCode = await run() } catch (error) {
  process.stderr.write(json({ exit: 2, status: 'error', message: error.message }))
  process.exitCode = 2
}
