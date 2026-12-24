import { posix } from 'node:path'
import { hash } from '../util.mjs'

const extensions = ['.ts','.tsx','.js','.jsx','.mjs','.cjs','.mts','.cts','.json']

// A local edge denotes a unique lexical dependency under this profile. It does
// not assert runtime dispatch, execute project configuration or consult packages.
export function resolveImport(file, input, paths) {
  const {request, kind, span, digest, uncertain} = input
  const base = {kind,file,request,span,digest}
  const gap = reason => ({...base,gap:reason})
  if (!request || /[\\\0?#]/.test(request)) return gap('dynamic')
  if (uncertain) return gap('unbound-loader')
  if (/^node:[a-z0-9_/.-]+$/i.test(request) && !file.endsWith('.py')) return {...base,target:request}
  const dir = posix.dirname(file)
  let options
  if (file.endsWith('.py')) {
    const dots = request.match(/^\.+/)?.[0].length
    if (!dots) return gap('python-path')
    const tail = request.slice(dots).replaceAll('.','/')
    if (!tail) return gap('from-list')
    const path = posix.join(dir, '../'.repeat(dots-1),tail)
    options = [path+'.py',path+'/__init__.py']
    if (input.fromList && paths.has(options[1])) return gap('python-reexport')
  } else {
    if (!request.startsWith('./') && !request.startsWith('../')) return gap('package-or-alias')
    if (request.includes('%')) return gap('encoded-path')
    const path = posix.join(dir,request)
    options = [path]
    if (!posix.extname(path)) {
      for (const ext of extensions) options.push(path+ext,path+'/index'+ext)
    } else if (/\.[cm]?tsx?$/.test(file) && /\.[cm]?jsx?$/.test(path)) {
      options.push(path.replace(/\.([cm]?)js(x?)$/,'.$1ts$2'))
      if (path.endsWith('.js')) options.push(path.slice(0,-3)+'.tsx')
    }
  }
  const matched = [...new Set(options)].filter(p=>paths.has(p))
  if (matched.length !== 1) return {...gap(matched.length ? 'ambiguous' : 'missing'),candidates:matched}
  const target = matched[0]
  if (paths.get(target)) return {...gap('target-gap'),candidates:matched}
  return {...base,target}
}

export const relationId = edge => 'e_'+hash(JSON.stringify([edge.kind,edge.from,edge.to,edge.file,edge.span,edge.digest,edge.claim]),'base64url')
