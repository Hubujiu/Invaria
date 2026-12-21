import { hash } from './snapshot.mjs'
import fs from 'node:fs'

export const release='0.6.0'

// The embedded checksum detects broken transfers and accidental edits.
// Authenticating a model from another trust domain requires a separate pin.
export function seal(model) {
  const {integrity, ...payload} = model
  return { ...payload, integrity: hash(JSON.stringify(payload)) }
}

export function readModel(file, expectedHash) {
  const info=fs.statSync(file)
  if (!info.isFile() || info.size > 256*1024*1024) throw Error('Invalid model file or size exceeds 256 MiB')
  const bytes=fs.readFileSync(file)
  if (expectedHash !== undefined && (!/^[0-9a-f]{64}$/.test(expectedHash) || hash(bytes)!==expectedHash))
    throw Error('Model SHA-256 does not match the trusted pin')
  const model=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes))
  if (model?.schema===1 && expectedHash) return model
  if (model?.schema!==2) throw Error('Unsupported model. Recompile or pin a legacy v1 model with --sha256')
  if (!model.integrity || seal(model).integrity!==model.integrity)
    throw Error('Stale model: integrity mismatch. Recompile from a trusted snapshot.')
  return model
}

// Retain the initial view for explanations of default-build diagnostics
// after a switch. Do not serialize a second copy of the graph.
const defaults=new WeakMap()
export function selectVariant(model,id) {
  if(id===undefined || id===model.variant)return model
  model=defaults.get(model)??model
  if(id===model.variant)return model
  const view=model.variants?.find(v=>v.variant===id)
  if(!view)throw Error('Unknown build variant: '+id)
  const selected={...model,...view}
  defaults.set(selected,model)
  return selected
}

// Pure decision over a compiled model. Consumers do not load the analysis toolchains.
export function verdict(model) {
  const { diagnostics, pr } = model
  const blocked = diagnostics.length || pr?.policy.error || pr?.policy.candidate?.length
  const exit = blocked ? 1 : pr?.policy.requiresApproval ? 3 : 0
  return { exit, status: ['pass', 'blocked', 'error', 'review'][exit], compiler:model.compiler, revision: model.revision,
    digest: model.digest, policyHash: model.policyHash, ...(model.analysisHash && {analysisHash:model.analysisHash}),
    engine: model.facts.engine, counts: model.counts,
    ...(model.checks?{variant:model.variant,checks:model.checks}:{}),
    ...(model.facts.skipped?{skipped:model.facts.skipped.length}:{}),
    ...(model.contracts?{contracts:model.contracts}:{}),
    diagnostics, ...(pr && { pr: { base: pr.base, head: pr.head, added: pr.added.map(x => x.id),
      retained: pr.retained.map(x => x.id), fixed: pr.fixed, policy: pr.policy } }) }
}
