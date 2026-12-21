import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const trusted = fileURLToPath(new URL('.', import.meta.url))

// Keep adapters on the compiler side of the trust boundary. The project is
// stdin data, never a search path, a working directory or an executable.
function invoke(variable, fallback, args, input, extra = {}) {
  const env = { LC_ALL:'C.UTF-8', ...extra }
  for (const key of ['HOME','PATH','TMPDIR','TEMP','TMP','SystemRoot','USERPROFILE','LOCALAPPDATA','XDG_CACHE_HOME'])
    if (process.env[key]) env[key] = process.env[key]
  const run = argv => spawnSync(process.env[variable] || fallback, argv, {
    input, env, cwd: trusted, timeout: 120000, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024
  })
  let p = run(args)
  // Some non-HotSpot VMs lack this startup option. Retry only a rejection
  // by the launcher, before the trusted adapter or javac can have run.
  if (variable==='INVARIA_JAVA' && args[0]===tier1 && !p.error && p.status===1 &&
      !p.stdout && /^(?:Unrecognized VM option 'TieredStopAtLevel=1'|Unrecognized option: -XX:TieredStopAtLevel=1)\r?(?:\n|$)/.test(p.stderr))
    p = run(args.slice(1))
  if (p.status !== 0 && p.stderr?.trim().endsWith('RuntimeError: Unverified SQLite C API header'))
    throw Error('Unverified SQLite C API header')
  if (p.status !== 0)
    throw Error(fallback + ' adapter failed (' + variable + '): ' + (p.error?.code || p.stderr?.trim().slice(-600) || p.signal || p.status))
  try { return JSON.parse(p.stdout) }
  catch { throw Error(fallback + ' adapter did not produce a JSON object') }
}

export const python = {
  id:'python', extensions:['.py'], resolver:'CPython AST + lexical scopes + explicit ctypes + Django + SQLAlchemy + sqlite3',
  extract: sources => invoke('INVARIA_PYTHON','python3',['-I','-S','-B','-X','utf8','python_adapter.py'], JSON.stringify(sources))
}

// This is a single-use Java source launcher. For small inputs, optimizing
// the launcher and the compiler itself costs more than the saved work.
const tier1 = '-XX:TieredStopAtLevel=1'
const javaArgs = ['-Duser.language=en','-Dfile.encoding=UTF-8','JavaAdapter.java']
export const java = {
  id:'java', extensions:['.java'], resolver:'JavacTask + Trees + JDBC / SQLite',
  // One Base64 line per virtual file avoids a JSON parser dependency on the JDK.
  extract(sources) {
    let bytes=0
    const input=Object.entries(sources).map(([name, body])=>{
      const code=Buffer.from(body)
      bytes+=code.length
      return name+'\t'+code.toString('base64')
    }).join('\n')
    return invoke('INVARIA_JAVA','java', bytes<=256*1024 ? [tier1,...javaArgs] : javaArgs, input)
  }
}

const localGo = fileURLToPath(new URL('../../.invaria/go/bin/go', import.meta.url))
export const goExecutable = () => process.env.INVARIA_GO || (existsSync(localGo) ? localGo : 'go')
function analyzeGo(sources,options) {
  const run=(input,phase='')=>invoke('INVARIA_GO',goExecutable(),['run','-buildvcs=false','./go'],JSON.stringify(input), {
    INVARIA_CGO_PHASE:phase,
    INVARIA_MODULE:options?.module??'',
    GOTOOLCHAIN:'local', GOPROXY:'off', GOSUMDB:'off', GOENV:'off', GOWORK:'off', CGO_ENABLED:'0', GO111MODULE:'off'
  })
  // Only the Go parser may identify an actual import. Never invoke cgo or
  // pass target build flags to an SDK, compiler or linker.
  if(Object.values(sources).some(body=>body.includes('"C"') || body.includes('`C`'))) {
    const preambles=run(sources,'collect')
    if(Object.keys(preambles).length) {
      const foreign=invoke('INVARIA_PYTHON','python3',['-I','-S','-B','-X','utf8','extra/adapter.py','cgo'],
        JSON.stringify(preambles))
      return run({sources,foreign},'resolve')
    }
  }
  return run(sources)
}
export const go = {id:'go',extensions:['.go'],resolver:'go/parser + go/types + explicit cgo prototypes + database/sql',extract:analyzeGo}

const sqlRun=(mode,source)=>invoke('INVARIA_PYTHON','python3',
  ['-I','-S','-B','-X','utf8','extra/adapter.py',mode],JSON.stringify(source))
export const sql={
  id:'sql',languages:['SQL (SQLite)'],extensions:['.sql'],resolver:'SQLGlot SQLite AST + table identity',
  extract:sources=>sqlRun('sql',sources)
}
export const sqlStatements=batch=>sqlRun('sql-batch',batch)

// Only a snapshot containing one of these languages loads its pinned analyzer.
export const additional = Object.entries({
  clang: ['.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hxx', '.hh'],
  rust: ['.rs'], csharp: ['.cs'], kotlin: ['.kt'], scala: ['.scala'],
  swift: ['.swift'], ruby: ['.rb'], php: ['.php'], lua: ['.lua'], dart: ['.dart']
}).map(([id, extensions]) => ({
  id, extensions,
  languages: ({clang:['C','C++'],csharp:['C#'],php:['PHP']})[id],
  resolver: id === 'clang' ? 'libclang AST + USR' : 'Tree-sitter CST + source bindings' +
    (id === 'csharp' ? ' + explicit P/Invoke' : id === 'rust' ? ' + rust-analyzer macro_rules + rusqlite' : ''),
  extract: (sources,options) => invoke('INVARIA_PYTHON','python3',
    ['-I','-S','-B','-X','utf8','extra/adapter.py',id], JSON.stringify(sources),
    {...(options ? {INVARIA_PROFILE:JSON.stringify(options)} : {}),...(id==='rust'?{INVARIA_NODE:process.execPath}:{})})
}))
