import assert from 'node:assert/strict'
import fs from 'node:fs'
import { parseArgs } from 'node:util'
import { bus } from '../commands/index.mjs'
import { analysisProtocol } from '../ai/analysts.mjs'
import { gitFiles } from '../core/snapshot.mjs'
import { digest, group, hash, json, siteOf, stable, strictJSON } from '../core/util.mjs'
import { fixture } from './helpers.mjs'
import { sources } from './validate-saleor-ai.mjs'
import { decisionsFor, replay, updateVotes } from './write-evaluation.mjs'

const {ref:saleor} = JSON.parse(fs.readFileSync(new URL('./saleor/sources.json',import.meta.url)))
const models = 'saleor/warehouse/models.py', stock = models+'#Stock'
const mutation = {file:models,from:'StockManager = models.Manager.from_queryset(StockQuerySet)',
  to:'StockManager = models.Manager.from_queryset(WarehouseQueryset)'}
// Only paths are needed to build the small fixture. All predictions come
// from the actual Git blobs, without reading the historical drift report.
const subset = [
  'saleor/checkout/complete_checkout.py',
  'saleor/core/development/random_data.py',
  'saleor/graphql/order/bulk_mutations/order_bulk_create.py',
  'saleor/graphql/product/bulk_mutations/product_variant_bulk_create.py',
  'saleor/graphql/product/bulk_mutations/product_variant_bulk_update.py',
  'saleor/graphql/product/bulk_mutations/product_variant_stocks_delete.py',
  'saleor/graphql/product/bulk_mutations/product_variant_stocks_update.py',
  'saleor/graphql/product/utils.py',
  'saleor/graphql/warehouse/bulk_mutations/stock_bulk_update.py',
  'saleor/graphql/warehouse/dataloaders.py',
  'saleor/graphql/warehouse/resolvers.py',
  'saleor/order/actions.py',
  'saleor/warehouse/availability.py',
  'saleor/warehouse/channel_stock_availability.py',
  'saleor/warehouse/management.py',
  models,
  'saleor/warehouse/tasks.py'
]
const key = row=>stable([row.site,row.enclosing,row.expression,row.method])
const operation = row=>stable([siteOf(row.memberSite ?? row),row.enclosing ?? row.from,row.kind,row.method])
const count = (rows,by)=>Object.fromEntries([...group(rows,by)].map(([k,v])=>[k,v.length]))
const accesses = facts=>facts.accesses.filter(a=>a.binding===stock && a.provenance==='static')
const decisions = facts=>decisionsFor(facts).filter(d=>d.target===stock)

export function stockAnswers() {
  const text = fs.readFileSync(new URL('./saleor/stock-answers.json',import.meta.url),'utf8')
  const answersSha256 = hash(text)
  assert.equal(answersSha256,'9a568d7970b80782991ba8f93def3fdeff4c2b0abbe765ff702832094982c056')
  return {answers:strictJSON(text),answersSha256}
}

// Preserve the historical round. Additional caller evidence changed one
// input, so only that pair needs new independent judgments.
export function currentStockAnswers() {
  const prior = stockAnswers()
  const text = fs.readFileSync(new URL('./saleor/stock-context-answers.json',import.meta.url),'utf8')
  const current = hash(text)
  assert.equal(current,'c7569915f2470533f14798b12fb814f5e89bda94a4df7b16c48d6bda32b9d54d')
  const {answers,protocolDigest} = strictJSON(text)
  assert.equal(protocolDigest,digest(['proposer','reviewer'].map(analysisProtocol)))
  assert.equal(answers.length,1)
  return {answers:updateVotes(prior.answers,answers),answersSha256:{prior:prior.answersSha256,current}}
}

// These evaluations now have their own review inputs. An abstention
// cannot restore the original read, nor decide the preceding method call.
async function reviewEvaluations(root,rows,generationId) {
  const ids = rows.filter(r=>r.reason==='unverified-queryset-return').map(r=>r.id)
  const {answers,answersSha256} = currentStockAnswers()
  const playback = replay(answers,ids,'stock')
  const {items,counts,written} = await bus.dispatch('bindings generate',{ids,dryRun:true,generationId},
    {root,analysts:playback.analysts})
  playback.verify()
  assert(!written)
  assert.deepEqual(counts,{abstained:7})
  assert.deepEqual(items.map(i=>i.id).sort(),[...ids].sort())
  assert(items.every(i=>!i.rule && i.proposal.effect==='unknown' && i.review.effect==='unknown'))
  assert.equal((await bus.dispatch('status',{},{root})).generationId,generationId)
  return {ids,answersSha256,verifiedContexts:ids.length,dryRun:true,results:counts,
    votesDigest:digest(items.map(i=>[i.id,i.proposal,i.review]))}
}

function original(facts) {
  assert.deepEqual(facts.parseErrors,[])
  const rows = decisions(facts).filter(d=>d.kind==='write' || d.kind==='read')
  assert.deepEqual(count(rows,d=>d.kind),{read:16,write:17})
  assert.equal(new Set(rows.map(key)).size,33)
  assert.deepEqual(rows.map(operation).sort(),accesses(facts).map(operation).sort())
  // Freeze the original 33 sites, not merely the number of operations.
  const sitesSha = digest(rows.map(d=>stable([d.site,d.method,d.enclosing,d.expression,d.kind])).sort())
  assert.equal(sitesSha,'76945b1a8347d60cbe075ecbeb9a2c1ffb333af5f889e356a98e240dc0b93b92')
  return {rows,sitesSha}
}

function compare(before,facts,model) {
  assert.deepEqual(facts.parseErrors,[])
  assert.deepEqual(accesses(facts),[])
  const after = group(decisions(facts),key)
  const pending = model.uncertainties.filter(u=>u.plugin==='fw-django-orm' && u.subject.targetSymbol===stock)
  const rows = before.map(d=>{
    const matches = after.get(key(d))
    assert.equal(matches?.length,1,'Lost or ambiguous site '+key(d))
    const [current] = matches
    assert.equal(current.kind,'uncertain')
    const evaluation = d.reason==='queryset-evaluation' ? d.method : undefined
    // An inline call and its consuming loop can have identical spans.
    const issues = pending.filter(u=>u.subject.evaluation===evaluation && u.enclosing===d.enclosing &&
      u.reason.expression===d.expression && stable(u.site)===stable(d.site))
    assert.equal(issues.length,1,'Lost or ambiguous review '+key(d))
    const [u] = issues
    assert.equal(u.subject.effectBound,'may-write')
    assert.equal(u.status,'pending')
    assert.equal(u.staticTruth,'unknown')
    assert.notEqual(u.action,'none')
    if (evaluation) {
      assert.equal(u.reason.code,'DJANGO_QUERYSET_EVALUATION')
      assert.equal(u.subject.receiverSymbol,models+'#WarehouseQueryset')
    }
    return {site:d.site,method:d.method,from:d.enclosing,expression:d.expression,before:d.kind,
      after:current.kind,reason:current.reason,id:u.id,effect:u.subject.effectBound,scope:u.scope,action:u.action}
  })
  assert.equal(new Set(rows.map(r=>r.id)).size,33)
  const reasons = count(rows,r=>r.reason)
  assert.deepEqual(reasons,{'overridden-hook':19,'overridden-evaluation':7,'unverified-queryset-return':7})
  return {reasons,rows}
}

export async function validateSaleorStock(checkout,full=false) {
  assert(checkout,'Pass --saleor PATH to a local Git repository containing '+saleor)
  const files = full ? sources(checkout).files : Object.fromEntries(
    gitFiles(checkout,saleor,subset,file=>file.endsWith('.py')).entries.map(([file,body])=>[file,body.toString()]))
  assert.equal(Object.keys(files).length,full?1145:subset.length)
  assert.equal(files[models].split(mutation.from).length,2)
  return fixture(files,async(root,put)=>{
    const run = (name,args={})=>bus.dispatch(name,args,{root})
    const baseline = await run('sync',{src:'saleor'})
    const {rows,sitesSha} = original((await run('facts')).facts)
    put({[models]:files[models].replace(mutation.from,mutation.to)})
    const edited = await run('sync')
    const result = compare(rows,(await run('facts')).facts,(await run('model')).model)
    assert.notEqual(edited.factsSha,baseline.factsSha)
    // A reduced checkout lacks the same callers, helpers and source
    // budgets. Never borrow full-project votes for a different context.
    if (full) result.evaluationReview = await reviewEvaluations(root,result.rows,edited.generationId)
    assert.equal(edited.factsSha,(await run('sync',{full:true})).factsSha)
    put({[models]:files[models]})
    assert.equal((await run('sync')).factsSha,baseline.factsSha)
    return {saleor,files:Object.keys(files).length,mutation,sitesSha,originalFactsSha:baseline.factsSha,
      editedFactsSha:edited.factsSha,incrementalMatchesFull:true,restored:true,...result}
  })
}

if (import.meta.main) {
  const {values} = parseArgs({options:{saleor:{type:'string'},full:{type:'boolean'},out:{type:'string'}}})
  const report = await validateSaleorStock(values.saleor,values.full)
  if (values.out) fs.writeFileSync(values.out,json(report))
  process.stdout.write(json(report))
}
