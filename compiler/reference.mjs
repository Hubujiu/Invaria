// Optional reference experiment. Runs on a source-only copy of a model. No
// output from either product can add, remove or waive an Invaria diagnostic.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { hash, safePart, sourceDirectories } from './snapshot.mjs'
import { verdict } from './verdict.mjs'

export async function reference(model, entity, entry) {
  const e = model.entities.find(e=>e.id === entity)
  const matches = e?.entries.filter(k=>k === entry || k.endsWith('#'+entry))
  if (matches?.length !== 1) throw Error('Missing or ambiguous entry for reference comparison')
  const target = e.targets[e.entries.indexOf(matches[0])]
  const member = model.facts.symbols.find(s=>s.id === target)
  if (!member || !/^[\p{L}_$][\p{L}\p{N}_$.]*$/u.test(member.name))
    throw Error('Invalid reference target')
  const work = fs.mkdtempSync(path.join(os.tmpdir(),'invaria-reference-'))
  const cwd = path.join(work,'snapshot')
  const home = path.join(work,'home')
  const cache = path.join(home,'graph')
  fs.mkdirSync(home)
  const env = { HOME:home, XDG_CACHE_HOME:home, GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1',
    LC_ALL:'C.UTF-8', PATH:process.env.PATH, AEL_NO_DAEMON:'1', CBM_CACHE_DIR:cache }
  function run(bin,...args) {
    const r = spawnSync(bin,args,{cwd,env,encoding:'utf8',timeout:120000,maxBuffer:16e6,
      stdio:['ignore','pipe','pipe']})
    if (r.status !== 0) throw Error(bin+' failed: '+(r.error?.code || r.stderr.slice(0,500) || r.status))
    return r.stdout.trim()
  }
  const ael = (...args) => run(process.env.INVARIA_AEL || 'ael','--no-daemon',...args)
  const cbm = (...args) => run(process.env.INVARIA_CBM || 'codebase-memory-mcp',...args)
  try {
    const dirs=sourceDirectories(model.sourceRoots)
    const scope=dirs.length===1?dirs[0]:'.'
    for(const [name,body] of Object.entries(model.sources)) {
      if(!dirs.some(d=>name.startsWith(d+'/')) || !name.split('/').every(safePart))
        throw Error('Unsupported reference path')
      const target = path.join(cwd,name)
      fs.mkdirSync(path.dirname(target),{recursive:true})
      fs.writeFileSync(target,body,{flag:'wx'})
    }
    run('git','init','-q')
    run('git','add','--',...dirs)
    run('git','-c','maintenance.auto=false','-c','user.name=Invaria','-c','user.email=snapshot@example.invalid','commit','-qm','snapshot')
    const scan = JSON.parse(ael('scan','--path',scope,'--git-window','0','--symbols','--json'))
    const index = JSON.parse(cbm('cli','index_repository','--repo-path',path.join(cwd,scope)))
    if(!index.project) throw Error('Codebase Memory did not return a project')
    const trace = JSON.parse(cbm('cli','trace_path','--project', index.project,
      '--function-name',member.name,'--direction','both','--format','json','--include-evidence','true'))
    const related = ({to,from}) => to === target || from === target
    return {
      mode:'reference-only', digest:model.digest, sourceHash:hash(JSON.stringify(model.sources)), target,
      invaria:{fileCount:Object.keys(model.sources).length, calls:model.facts.calls.filter(related),
        accesses:model.facts.accesses.filter(a=>a.binding===e.binding), verdict:verdict(model)},
      ael:{version:ael('--version'), languages:scan.languages, files:scan.file_count,
        groups:scan.groups, oneWay:scan.one_way_edges, symbols:scan.symbols},
      codebaseMemory:{version:cbm('--version'), indexed:index.files_indexed,
        unresolved:index.unresolved_calls_count, partial:index.parse_partial_count, unusable:index.parse_unusable_count,
        trace:JSON.parse(JSON.stringify(trace).replaceAll(index.project,'snapshot'))}
    }
  } finally {
    // CBM 0.13's one-shot CLI releases its private session before the daemon
    // finishes closing activity.db. Deleting earlier can recreate the cache.
    // Never issue a global daemon stop or interact with the user's own index.
    const log = path.join(cache,'logs/cbm-daemon.log')
    for (let n=0;n<100 && fs.existsSync(log);n++) {
      if (!fs.existsSync(path.join(cache,'activity.db-wal')) &&
          fs.readFileSync(log,'utf8').trimEnd().endsWith('msg=daemon.stop')) break
      await delay(40)
    }
    await fs.promises.rm(work,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  }
}
