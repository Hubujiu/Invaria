import {componentDigests} from './component-digests.mjs'
import {guardWrites} from './guard-writes.mjs'
import {digest,ensure,unique} from './util.mjs'

const dependencies = (syntax,id)=>syntax?.dependencies && Object.hasOwn(syntax.dependencies,id)
  ? syntax.dependencies[id] : []
const inside = (type,s)=>type?.kind==='type' && s?.kind==='function' && s.file===type.file &&
  type.line<=s.line && type.end>=s.end && (type.line!==s.line || type.column<=s.column)

// A direct argument's ordinary guard already covers its method value.
// A guarded destination needs its own guard, separate from the source.
// Exclude declaration stores for type registries and iterator bodies.
export function guardSource({value,kind,channel,declared}) {
  if (value.imported || kind==='replace') return
  if (value.result) return value.result
  if (value.declared && (kind==='argument' && declared || kind==='result' || kind==='default' ||
      kind==='store' && (channel==='property' || channel==='entry'))) return value.symbol
}

// Only a declaration-site store establishes a type/member pair. A later
// transfer can carry its guard but cannot invent that original declaration.
export function guardedMembers(syntax,symbols,plugin,files) {
  const members = new Map(), operators = new Set(), producers = new Map()
  for (const row of syntax?.flow ?? []) {
    if (row.kind!=='store' || row.imported || row.channel || !row.value.declared || row.value.imported ||
        !row.guards) continue
    const s = symbols.get(row.value.symbol), type = symbols.get(row.to)
    if (!inside(type,s) || row.file!==s.file || row.line!==s.line || row.column!==s.column || row.end!==s.end) continue
    const member = row.guards.find(g=>!g.imported && !g.protocol && !g.operator &&
      g.owner===type.id && g.members.length===1 && g.members[0]===row.key)
    if (!member) continue
    producers.set(s.id,producers.has(s.id) ? null : row.guards)
    if (!row.guards.some(g=>g.operator)) continue
    members.set(s.id,members.has(s.id) ? null : member)
    for (const guard of row.guards) if (guard.operator && guard.owner===type.id && !guard.imported &&
        guard.members.length===1 && guard.members[0]===row.key &&
        row.guards.some(p=>p.protocol && p.owner===s.id && p.members.includes(guard.operator))) {
      operators.add(JSON.stringify([type.id,guard.operator,row.key]))
      operators.add(JSON.stringify([type.id,guard.operator,null]))
    }
  }
  const sources = new Map()
  const linked=syntax?.bindingWrites?.sites && new Set(Object.values(syntax.dependencies ?? {}).flat())
  for (const target of Object.keys(syntax?.bindingWrites?.possible ?? {}))
    ensure(symbols.get(target)?.kind==='value' && Object.hasOwn(syntax.scopes,target) &&
      Object.hasOwn(files,symbols.get(target).file),
      'PLUGIN_CONTRACT',plugin+': invalid potential binding mutation')
  for (const {from,target,index,inputs,captures} of syntax?.bindingWrites?.sites ?? []) {
    const owner=symbols.get(from), declaration=symbols.get(target)
    const file=owner?.file ?? (from.endsWith('#<module>') && from.slice(0,-'#<module>'.length))
    if (!sources.has(from)) sources.set(from,new Set(dependencies(syntax,from)))
    const local=target.startsWith(file+'#')
    ensure(file && Object.hasOwn(files,file) && Object.hasOwn(syntax.scopes,from) && (index!==undefined ?
      declaration?.kind==='function' && declaration.file===file && owner?.kind==='function' &&
        declaration.line<=owner.line && declaration.end>=owner.end :
      linked.has(target) && (local ? ['value','state'].includes(declaration?.kind) &&
        declaration.file===file : target.includes('#'))) &&
      (!inputs || inputs.every(id=>sources.get(from).has(id))),
      'PLUGIN_CONTRACT',plugin+': invalid binding write')
    const outer=new Set()
    for (const capture of captures ?? []) {
      const scope=symbols.get(capture.from)
      if (!sources.has(capture.from)) sources.set(capture.from,new Set(dependencies(syntax,capture.from)))
      ensure(scope?.kind==='function' && owner?.kind==='function' && scope.file===file &&
        Object.hasOwn(syntax.scopes,scope.id) && !outer.has(scope.id) &&
        (scope.line<owner.line || scope.line===owner.line && scope.column<owner.column) && scope.end>=owner.end &&
        (!capture.inputs || capture.inputs.every(id=>sources.get(scope.id).has(id))),
        'PLUGIN_CONTRACT',plugin+': invalid binding capture')
      outer.add(scope.id)
    }
  }
  for (const [to,{from,inputs}] of Object.entries(syntax?.guardInputs ?? {})) {
    const declaration = members.get(to), source = symbols.get(from)
    if (!sources.has(from)) sources.set(from,new Set(dependencies(syntax,from)))
    ensure(declaration && to!==from && inside(symbols.get(declaration.owner),source) &&
      dependencies(syntax,to).includes(from) && inputs.every(id=>sources.get(from).has(id)),
    'PLUGIN_CONTRACT',plugin+': invalid member guard dependencies')
  }
  return {members,operators,producers}
}

// A binding can depend on a key from an imported constant or a provider
// behind it. Follow only lexical dependencies of those named inputs. Do not
// change dependency depth for ordinary declarations or traverse approvals.
export function guardDependencies(facts,language,direct,resolve) {
  const guards = new Map()
  for (const {ir} of language.values())
    for (const [id,inputs] of Object.entries(ir.syntax?.guardInputs ?? {})) guards.set(id,inputs)
  if (!guards.size) return direct
  const symbols = new Map(facts.symbols.map(s=>[s.id,s])), nodes = new Map(), sealed = new Map()
  const changes=guardWrites(facts,language,symbols,resolve)
  const seal = componentDigests(id=>{
    if (!nodes.has(id)) {
      const s = symbols.get(id), file = s?.file
      const names = dependencies(language.get(file)?.ir.syntax,id)
      const edits=changes(id)
      const targets = unique([...names.map(name=>resolve(facts,file,name)),...edits.flatMap(e=>e.inputs)])
      nodes.set(id,{targets,local:s && [s.kind,s.astDigest,s.signature,direct(id,file),...edits]})
    }
    return nodes.get(id)
  })
  return (id,file)=>{
    const row = guards.get(id)
    if (!row) return direct(id,file)
    if (!sealed.has(id)) sealed.set(id,digest([direct(id,file),row.from,row.inputs.map(name=>{
      const target = resolve(facts,file,name)
      return [name,target,seal(target)]
    })]))
    return sealed.get(id)
  }
}
