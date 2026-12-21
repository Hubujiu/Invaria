// Operator-only. Do not run this against code or an executable supplied by a PR.
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { inspectPolicy, policyEnvironment, reviewFlag } from './policy.mjs'

const usage = 'node scripts/github/check.mjs OWNER/REPO BRANCH --context NAME --app-id ID'
const caveat = 'Settings only. Check bypasses, CODEOWNERS coverage, reviewer independence and a real PR separately.'

function options(args) {
  const {values,positionals,tokens} = parseArgs({args,allowPositionals:true,tokens:true,
    options:{context:{type:'string'},'app-id':{type:'string'}}})
  const [repository,branch] = positionals
  const context = values.context
  const app = values['app-id']
  if (positionals.length !== 2 || tokens.filter(t => t.kind === 'option').length !== 2 ||
      !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(repository) || /^\.{1,2}$/.test(repository.split('/')[1]) ||
      !/^[\p{L}\p{N}_][\p{L}\p{N}_./-]*$/u.test(branch) || branch.includes('..') || branch.endsWith('.') ||
      branch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock')) ||
      !context || context.trim() !== context || /[\p{Cc}\p{Cf}]/u.test(context) ||
      !/^[1-9][0-9]*$/.test(app) || !Number.isSafeInteger(Number(app))) throw new Error('Invalid arguments')
  return {repository,branch,context,appId:Number(app)}
}

function readSettings({repository,branch}) {
  const responses = {}
  function get(id, path) {
    // Fixed host and HTTP method. Never print raw API bodies, headers or stderr.
    const result = spawnSync('gh',['api','--hostname','github.com','--method','GET','--include',
      '-H','Accept: application/vnd.github+json','-H','X-GitHub-Api-Version: 2022-11-28',
      'repos/'+repository+'/'+path], {
      stdio:['ignore','pipe','ignore'],encoding:'utf8',timeout:15000,maxBuffer:4*1024*1024,
      env:{...process.env,GH_PROMPT_DISABLED:'1',GH_NO_UPDATE_NOTIFIER:'1',NO_COLOR:'1'}
    })
    const raw = result.error ? '' : result.stdout.replaceAll('\r\n','\n')
    const start = raw.indexOf('\n\n')
    const headers = raw.slice(0,start)
    const code = Number(/^HTTP\/[\d.]+ (\d{3})\b/.exec(headers)?.[1])
    if (!code || start < 0) {
      responses[id] = 'unavailable'
      return {}
    }
    responses[id] = code
    if (code !== 200 || result.status !== 0) return {}
    try {
      return {data:JSON.parse(raw.slice(start+2)),next:/^link:.*\brel="?next\b/im.test(headers)}
    } catch {
      responses[id] = 'invalid'
      return {}
    }
  }
  const encoded = encodeURIComponent(branch)
  const path = 'branches/'+encoded
  const selected = get('branch',path).data
  const evidence = {}
  if (selected?.name !== branch || typeof selected?.commit?.sha !== 'string' || !/^[a-f0-9]{40}$/.test(selected.commit.sha)) return {responses,evidence}
  evidence.branch = selected
  const classic = get('classic',path+'/protection').data
  const summary = classic?.required_status_checks
  if (summary && (typeof summary.strict !== 'boolean' || !Array.isArray(summary.checks))) {
    const detail = get('classicChecks',path+'/protection/required_status_checks').data
    if (detail) classic.required_status_checks = detail
  }
  evidence.classic = classic

  // Never follow a Link URL with credentials. Rebuild each page on the fixed host.
  const rules = []
  for (let page=1;page<=10;page++) {
    const {data,next} = get('rules'+page,'rules/'+path+'?per_page=100&page='+page)
    if (!Array.isArray(data)) break
    rules.push(...data)
    if (!next) {
      evidence.rules = rules
      break
    }
  }

  const envPath = 'environments/'+policyEnvironment
  const env = get('environment',envPath).data
  if (env?.name === policyEnvironment) {
    evidence.environment = env
    const flag = get('policyFlag',envPath+'/variables/'+reviewFlag).data
    if (flag?.name === reviewFlag) evidence.flag = flag
  } else if (responses.environment === 404) {
    // GitHub can hide an existing environment behind a 404. Only a complete
    // list can establish absence. Never enumerate environment variable values.
    const {data,next} = get('environments','environments?per_page=100&page=1')
    if (!next && Array.isArray(data?.environments) && data.total_count === data.environments.length &&
        data.environments.every(e => typeof e?.name === 'string' && e.name.toLowerCase() !== policyEnvironment))
      evidence.environment = null
  }
  return {responses,evidence}
}

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--help') {
  console.log(usage+'\n'+caveat)
} else {
  let settings
  try { settings = options(args) }
  catch { console.error(usage);process.exitCode = 2 }
  if (settings) {
    const {responses,evidence} = readSettings(settings)
    const report = inspectPolicy(evidence,settings)
    console.log(JSON.stringify({...settings,sha:evidence.branch?.commit?.sha ?? null,
      ...report,responses,scope:'settings-only',manualReview:caveat},null,2))
    process.exitCode = report.exit
  }
}
