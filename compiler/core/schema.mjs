import Ajv from 'ajv'
import { ensure, isObject } from './util.mjs'

const ajv = new Ajv({ strict: true, ownProperties: true, addUsedSchema:false, allErrors: false })
export const string = { type: 'string', minLength: 1, pattern: '\\S' }
export const integer = { type: 'integer', minimum: 1 }
export const boolean = { type: 'boolean' }
export const record = { type: 'object' }
export const list = items => ({ type: 'array', items })
export const choice = (...values) => ({ type: 'string', enum: values })
export const object = (properties = {}, required = [], additionalProperties = false) =>
  ({ type: 'object', properties, required, additionalProperties })
const fields = (properties, optional = []) =>
  object(properties, Object.keys(properties).filter(k => !optional.includes(k)), true)
const dictionary = value => ({ type: 'object', additionalProperties: value })
const sha = { type: 'string', pattern: '^[0-9a-f]{64}$' }
const point = { file: string, line: integer, column: integer, end: integer }
export const Site = object(point, ['file','line','column'], true)
export const kinds = ['dynamic-dispatch','reflection','dynamic-key','dynamic-query','callback-escape',
  'mutable-alias','macro-boundary','unbound-client','framework-lifecycle','ambiguous-link',
  'conditional-inactive','unmodeled-boundary']
export const scopes = ['CRITICAL_PROTECTED','CROSS_BOUNDARY','INTERNAL_CONTAINED','INACTIVE_OR_UNMODELED']
export const statuses = ['pending','resolved','dismissed','escalated','confirmed-risk','stale']
export const layer = choice('language','framework','linker')
export const actor = choice('ai', 'human')
export const confidence = choice('low', 'medium', 'high')
const subject = fields({
  kind: choice('call','access','import','resource','symbol','range'),
  effectBound: choice('may-call','may-read','may-write','may-escape','unknown-effect'),
  targetSymbol: string, resourceName: string, targetFile:string, parameter:boolean,
  possibleTargets:{...list(string),uniqueItems:true}
}, ['targetSymbol','resourceName','targetFile','possibleTargets','parameter'])
const reason = fields({ code: string, summary: string, expression: { type: 'string' } }, ['expression'])
const candidate = fields({ ...point, name: string, symbolId: string }, ['symbolId','end'])
const evidence = fields({
  candidates: { ...list(candidate), uniqueItems: true, maxItems: 16 },
  candidateSetClosed: boolean, origin: Site, spelling: Site, setDigest: sha, candidateCount:{type:'integer',minimum:0}
}, ['origin','spelling','setDigest','candidateCount'])
export const Uncertainty = fields({
  id: { type:'string', pattern:'^unc_[0-9a-f]{16,64}$' }, layer, plugin: string, kind: choice(...kinds),
  site: Site, enclosing: string, codeDigest: sha, subject, reason, evidence
})
export const ParseError = object({
  plugin: string, site: Site, code: choice('SYNTAX','TYPE','TOOL','ENCODING'), message: string
}, ['site','code','message'])
export const supplementalFacts = object({
  calls: list(object({ from:string, to:string }, ['from','to'])),
  accesses: list(object({ from:string, binding:string, kind:choice('read','write'), method:string }, ['from','binding','kind']))
})
export const Resolution = fields({
  uncertaintyId: string, status: choice(...statuses),
  provenance: fields({ actor, actorId: string, confidence, updatedAt: string }, ['actorId','confidence']),
  boundCodeDigest: sha, boundEvidenceDigest: sha, rationale: string, supplementalFacts
})
const located = (extra, required = Object.keys(extra)) =>
  object({ ...point, ...extra }, ['file','line','column',...required], true)
export const SymbolFact = located({
  id: string, name: string, kind: choice('function','value','state','type','resource'),
  doc: { type:'string' }, signature: string
}, ['id','name','kind','end'])
export const Call = located({ from: string, to: string })
export const Access = located({ from: string, binding: string, kind: choice('read','write') })
export const Anchor = located({
  id: string, kind: choice('import-anchor','call-anchor','decl-anchor','foreign-anchor','access-anchor'),
  from: string
})
const common = {
  calls: list(Call), accesses: list(Access), references: list(located({ from:string, to:string })),
  uncertainties: list(Uncertainty), parseErrors: list(ParseError),
  providers: list(located({ key:string, id:string })), consumers: list(located({ key:string, from:string }))
}
export const LanguageIR = object({
  ...common, symbols: list(SymbolFact), imports: list(located({ target:string, names:list(string) })),
  exports: dictionary(string),
  reexports: list(located({target:string,name:string,imported:string,exclude:list(string)},['target','name','imported'])),
  anchors: list(Anchor), dependencies: list(string),
  skipped: list(Site), surface: {}, engine: string
}, ['symbols','anchors'])
export const FrameworkIR = object({
  ...common, resources: list(located({ id:string, name:string, kind:string })),
  operations: list(located({ from:string, kind:string })), consumedAnchorIds: list(string)
}, ['consumedAnchorIds'])
export const LinkedFacts = object({
  calls: common.calls, accesses: common.accesses, references: common.references,
  uncertainties: common.uncertainties, parseErrors: common.parseErrors
})
export const Manifest = object({
  id: {type:'string',pattern:'^[a-z][a-z0-9._-]{0,95}$'}, kind:layer, version:string,
  description:string, extensions:{...list({type:'string',pattern:'^\\.[\\w-]+$'}),minItems:1,uniqueItems:true},
  languages:list(string), imports:list(string), annotations:list(string), domains:list(string),
  granularity:choice('file','group'), optionsKey:string, sample:record, configSchema:record,
  runtime:string, entry:string, args:list({type:'string'}), virtualStubs:boolean, batch:boolean, variantKey:string
}, ['id','kind','version'])
export const L1Model = fields({
  schema:{ const:3 }, variant:string, modules:list(record), entities:list(record), diagnostics:list(record),
  verdict:choice('blocked','review','pass'), uncertainties:list(Uncertainty), calls:list(Call), accesses:list(Access)
})
export const L3Projection = fields({
  schema:{const:3}, variant:string, verdict:choice('blocked','review','pass'), topology:record,
  capabilities:list(record), uncertainties:list(Uncertainty), coverage:record, diagnostics:list(record)
})
export const schemas = { Site, Uncertainty, ParseError, Resolution, LanguageIR, FrameworkIR, LinkedFacts,
  Manifest, L1Model, L3Projection }

export function validate(schema, value, label = 'input', code = 'INVALID_INPUT') {
  const check = ajv.compile(schema)
  ensure(check(value), code, label + ' — ' + ajv.errorsText(check.errors, { dataVar: '' }))
  if (schema === Uncertainty) {
    const seen = new Set()
    for (const c of value.evidence.candidates) {
      const key = [c.file,c.line,c.column].join(':')
      ensure(!seen.has(key), code, label + ' — duplicate candidate ' + key)
      seen.add(key)
    }
  }
  return value
}

export function validateManifest(value) {
  validate(Manifest, value, 'manifest', 'PLUGIN_CONTRACT')
  ensure(value.kind !== 'language' || value.extensions?.length, 'PLUGIN_CONTRACT', 'Missing language extensions')
  if (value.configSchema) {
    ensure(isObject(value.configSchema), 'PLUGIN_CONTRACT', 'Invalid config schema')
    try { ajv.compile(value.configSchema) } catch (e) { ensure(false, 'PLUGIN_CONTRACT', e.message) }
  }
  return value
}
