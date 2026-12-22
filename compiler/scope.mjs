
// CI control, separate from business verdicts. Identify code or build inputs
// added outside the trusted analysis roots of the projects covered by this job.
import { execFileSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { posix } from 'node:path'
import { builtin } from './plugins/builtin/index.mjs'
import { safePart, sourceDirectories } from './core/snapshot.mjs'

const [base, merge, ...projects] = process.argv.slice(2)
if(!projects.length || new Set(projects).size!==projects.length) throw Error('Expected distinct analysis projects')
for(const project of projects){
  if(project==='.')continue
  const parts=project.split('/')
  if(!parts.every(safePart) || project.startsWith('-')) throw Error('Invalid project path')
  let dir='.'
  for(const part of parts) {
    dir=posix.join(dir,part)
    if(!lstatSync(dir).isDirectory()) throw Error('Expected directory without symbolic links: '+dir)
  }
}
const suffixes=new Set(builtin.flatMap(p=>p.manifest.extensions ?? []))
const directories=sourceDirectories(process.env.INVARIA_SOURCES||'src')
const projectsWithPrefix=projects.map(p=>p==='.'?'':p+'/')
const selected=projectsWithPrefix.flatMap(p=>directories.map(d=>p+d+'/'))
const raw=execFileSync('git',['diff','--raw','-z','--no-ext-diff','--no-textconv','--no-renames',
  '--diff-filter=ACMRT',base,merge,'--'],{timeout:60000,maxBuffer:32*1024*1024})
const parts=new TextDecoder('utf-8',{fatal:true}).decode(raw).split('\0')
if(parts.pop()!=='' || parts.length%2) throw Error('Incomplete Git change list')
for(let i=0;i<parts.length;i+=2){
  const file=parts[i+1]
  if(file.split('/').includes('.invaria')) throw Error('Do not commit local analyzer state (.invaria)')
  if(!projectsWithPrefix.some(p=>file.startsWith(p)) || selected.some(d=>file.startsWith(d))) continue
  const mode=/^:\d{6} (\d{6}) /.exec(parts[i])?.[1]
  if(!mode) throw Error('Unknown Git change record')
  const name=posix.basename(file)
  const build=/^(?:CMakeLists\.txt|(?:GNU)?[Mm]akefile|Dockerfile(?:\..*)?|go\.(?:mod|work|sum)|Cargo\.(?:toml|lock)|pyproject\.toml|setup\.cfg|(?:ts|js)config(?:\..*)?\.json|package(?:-lock)?\.json|pom\.xml|requirements.*\.txt|Gemfile(?:\.lock)?|\.npmrc|\.gitmodules|compile_commands\.json)$/i
  if(mode!=='100644' || suffixes.has(posix.extname(name).toLowerCase()) || build.test(name) ||
     /\.(?:sh|ps1|cmd|bat|gradle|kts|csproj|sln|cmake|bazel|zig|vue|svelte|asm|s|inc|proto|pyx|cts|wasm)$/i.test(name)){
    // Preserve unusual paths without allowing them to add records or step commands.
    process.stdout.write(JSON.stringify(file).replace(/[\p{Bidi_Control}\u2028\u2029]/gu,
      c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))+'\n')
  }
}
