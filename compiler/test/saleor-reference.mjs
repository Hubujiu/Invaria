import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { parseArgs } from 'node:util'
import { effects, scoreReferences, writes } from './write-score.mjs'
export { scoreReferences } from './write-score.mjs'

// The benchmark is independent of the analyzer. Never select the test cohort
// from the predictions (in particular, a missing site must stay in the count).
const sha = data => createHash('sha256').update(data).digest('hex')
const fixture = name => fs.readFileSync(new URL('./saleor/'+name,import.meta.url))
const reviewFile = fixture('may-write-review.json')
const review = JSON.parse(reviewFile)
const positions = fixture('may-write-sites.json')
assert.equal(sha(reviewFile),'c2d210038d80bd9dc57cdf7e9da2bfca3d0c55d63853b19b9a1d843ce43a9b54')
assert.equal(sha(positions),review.sitesSha256)

function freeze(value) {
  if (value && typeof value==='object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

function reference() {
  const input = JSON.parse(positions)
  const count = input.sites.length
  assert.equal(count,223)
  assert.equal(new Set(input.sites.map(row=>row.id)).size,count)
  // The two independent indexes prevent a method name or the old inferred
  // target from becoming the answer. Ordinals are 1-based in the frozen file.
  function expand(groups) {
    const rows = new Map()
    for (const group of groups) for (const n of group.sites) {
      assert(Number.isInteger(n) && n>0 && n<=count && !rows.has(n))
      rows.set(n,group)
    }
    assert.equal(rows.size,count)
    return rows
  }
  const reviews = expand(review.reviews), receivers = expand(review.receivers)
  const targets = Array.from({length:count},()=>[])
  for (const [symbol,indices] of Object.entries(review.writeTargets)) for (const n of indices) {
    assert(targets[n-1] && !targets[n-1].includes(symbol))
    targets[n-1].push(symbol)
  }
  const sites = input.sites.map((row,index)=>{
    const ordinal = index+1
    const {symbol,line} = receivers.get(ordinal)
    const {method,effect,reason,evidence,externalWrites=[],targetsComplete=true} = reviews.get(ordinal)
    assert.equal(row.method,method)
    assert(effects.includes(effect) && reason && evidence.length)
    const writeTargets = targets[index]
    if (targetsComplete) assert.equal(writes(effect),writeTargets.length>0)
    const assignment = review.receiverAssignments[ordinal]
    return {...row,ordinal,receiver:symbol,receiverLine:line,...(assignment && {assignment}),
      effect,writeTargets,targetsComplete,externalWrites,reason,evidence}
  })
  return freeze({...input,sites,sitesSha256:review.sitesSha256,reviewSha256:sha(reviewFile),
    commonEvidence:review.commonEvidence,django:review.django})
}

export const saleorReference = reference()

export const scoreSaleor = predictions => scoreReferences(saleorReference.sites,predictions)

// Keep the original model-only scorer for archived runs. The independent
// reference already enumerated external writes. Resolve that vocabulary to
// the annotated logical object in the pinned source, never a deployment URI.
const resources = saleorReference.sites.map(row=>({...row,
  writeTargets:[...row.writeTargets,...row.externalWrites.map(name=>{
    assert.equal(name,'private-storage')
    return 'saleor/core/__init__.py#private_storage'
  })]
}))
assert.equal(resources.flatMap(row=>row.writeTargets).length,29)
export const scoreSaleorResources = predictions => scoreReferences(resources,predictions)

// Optional independent check against the upstream Git object. The isolated
// Python process parses source as data. It never imports Saleor or Django.
export function verifySaleorReference(checkout) {
  const files = new Set(saleorReference.sites.map(row=>row.site.file))
  for (const {symbol} of review.receivers) files.add(symbol.split('#')[0])
  for (const ref of [...review.commonEvidence,...review.reviews.flatMap(r=>r.evidence)])
    if (!ref.startsWith('django/')) files.add(ref.split(':')[0])
  const digest = createHash('sha256')
  const sources = {}
  for (const file of [...files].sort()) {
    const bytes = execFileSync('git',['--no-replace-objects','-C',checkout,'show',saleorReference.saleor+':'+file],
      {env:{...process.env,GIT_NO_LAZY_FETCH:'1'},maxBuffer:8*1024*1024})
    digest.update(sha(bytes)+'  '+file+'\n')
    if (file.endsWith('.py')) sources[file] = bytes.toString('utf8')
    if (file==='uv.lock') assert(bytes.includes(review.django.wheelSha256))
  }
  const sourceTreeSha256 = digest.digest('hex')
  assert.equal(sourceTreeSha256,review.sourceTreeSha256)
  execFileSync('python3',['-I','-B','-c',String.raw`
import ast, json, sys
from importlib.util import resolve_name
data = json.load(sys.stdin)
calls, classes, assignments = {}, set(), {}
for file, text in data["sources"].items():
    tree = ast.parse(text, filename=file)
    classes.update((file+"#"+n.name, n.lineno) for n in tree.body if isinstance(n, ast.ClassDef))
    parents = {child: n for n in ast.walk(tree) for child in ast.iter_child_nodes(n)}
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name):
            assignments[(file, node.lineno, node.targets[0].id)] = node.value
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            key = (file, node.lineno, node.col_offset+1, node.end_lineno, node.func.attr)
            calls.setdefault(key, []).append((node, parents))
for row in data["sites"]:
    site = row["site"]
    file = site["file"]
    key = (file, site["line"], site["column"], site["end"], row["method"])
    [(node, parents)] = calls[key]
    expression = ast.get_source_segment(data["sources"][file], node)
    assert " ".join(expression.split()) == row["expression"], row["id"]
    receiver = node.func.value
    if "assignment" in row:
        receiver = assignments[file, row["assignment"], receiver.id]
    while isinstance(receiver, ast.Call):
        receiver = receiver.func.value
    assert receiver.attr == "objects", row["id"]
    local, *suffix = ast.unparse(receiver.value).split(".")
    package = file.rsplit("/", 1)[0].replace("/", ".")
    imported = None
    scope = []
    while node in parents:
        node = parents[node]
        if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            scope.append(node.name)
        if not imported and isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef)):
            for statement in node.body:
                if not isinstance(statement, ast.ImportFrom):
                    continue
                for alias in statement.names:
                    if (alias.asname or alias.name) == local:
                        module = resolve_name("."*statement.level+(statement.module or ""), package)
                        imported = module+"."+alias.name
    assert file+"#"+".".join(reversed(scope)) == row["enclosing"], row["id"]
    module, symbol = ".".join([imported, *suffix]).rsplit(".",1)
    assert module.replace(".","/")+".py#"+symbol == row["receiver"], row["id"]
    assert (row["receiver"], row["receiverLine"]) in classes, row["id"]
    assert all(any(symbol==target for symbol, _ in classes) for target in row["writeTargets"]), row["id"]

# Cross-check the external label against the same independently hashed
# sources as the model labels. The class implementing the proxy is not the
# resource, and the backend selected at deployment remains unknown.
core = ast.parse(data["sources"]["saleor/core/__init__.py"])
[decl] = [d for d in core.body if isinstance(d, ast.AnnAssign) and ast.unparse(d.target) == "private_storage"]
assert ast.unparse(decl.annotation) == "Storage" and ast.unparse(decl.value) == "PrivateStorage()"
models = ast.parse(data["sources"]["saleor/core/models.py"])
assert any(isinstance(d, ast.ImportFrom) and d.level == 1 and d.module is None
           and any(a.name == "private_storage" and not a.asname for a in d.names) for d in models.body)
[model] = [d for d in models.body if isinstance(d, ast.ClassDef) and d.name == "EventPayload"]
[field] = [d.value for d in model.body if isinstance(d, ast.Assign) and ast.unparse(d.targets[0]) == "payload_file"]
assert ast.unparse(field.func) == "models.FileField"
assert [ast.unparse(k.value) for k in field.keywords if k.arg == "storage"] == ["private_storage"]
[writer] = [d for d in model.body if isinstance(d, ast.FunctionDef) and d.name == "save_payload_file"]
assert any(isinstance(d, ast.Call) and ast.unparse(d.func) == "self.payload_file.save" for d in ast.walk(writer))
`],{input:JSON.stringify({sources,sites:saleorReference.sites}),stdio:['pipe','pipe','pipe']})
  return {sourceTreeSha256,files:files.size,checked:saleorReference.sites.length}
}

if (import.meta.main) {
  const {values} = parseArgs({options:{saleor:{type:'string'},input:{type:'string'},predictions:{type:'string'},resources:{type:'boolean'}}})
  const {saleor,sitesSha256,reviewSha256,sourceSha256} = saleorReference
  if (values.input) assert.equal(sha(fs.readFileSync(values.input)),sourceSha256)
  const verified = values.saleor && verifySaleorReference(values.saleor)
  const scorer = values.resources ? scoreSaleorResources : scoreSaleor
  const score = values.predictions && scorer(JSON.parse(fs.readFileSync(values.predictions,'utf8')))
  console.log(JSON.stringify({saleor,sitesSha256,reviewSha256,verified,score},null,2))
}
