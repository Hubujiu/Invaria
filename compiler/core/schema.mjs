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
export const statuses = ['pending','resolved','partial','dismissed','escalated','confirmed-risk','stale']
export const layer = choice('language','framework','linker')
export const actor = choice('ai', 'human')
export const confidence = choice('low', 'medium', 'high')
const subject = fields({
  kind: choice('call','access','import','resource','symbol','range'),
  effectBound: choice('may-call','may-read','may-write','may-escape','unknown-effect'),
  targetSymbol: string, resourceName: string, targetFile:string, parameter:boolean,
  evaluation:string, receiverSymbol:string, viaModule:string,propertyOperation:choice('read','write'),
  possibleTargets:{...list(string),uniqueItems:true},dispatchFiles:{...list(string),uniqueItems:true}
}, ['targetSymbol','resourceName','targetFile','possibleTargets','dispatchFiles','parameter','evaluation','receiverSymbol','viaModule','propertyOperation'])
const reason = fields({ code: string, summary: string, expression: { type: 'string' },expressionHash:sha },
  ['expression','expressionHash'])
const candidate = fields({ ...point, name: string, symbolId: string }, ['symbolId','end'])
// Value transfers are syntax, not calls. A parameter belongs to the declaring
// function even when a nested closure uses it. Import keys are rebound after
// linking. A missing selector means the key is not statically known.
const slot = {type:'integer',minimum:0}
const selector = {anyOf:[{type:'string'},{type:'number'}]}
const channel = choice('entry','property','iterator','await')
export const resumptions = ['sync','async','enter','async-enter']
const resourceKind = choice('file','directory')
// The operation object and its path's origin need not have the same kind.
// A lexical projection never establishes physical containment.
const operand = object({object:choice('file','directory','path'),
  action:choice('node','contents','entries','subtree','ancestors','unknown'),role:choice('source','destination','backup')},
  ['object','action'])
const pathRelation = choice('child','parent','derived','outside','reset')
const evaluatedPath = choice('self','child','parent','derived','outside','reset')
const flowValue = {oneOf:[
  object({unknown:{const:true}},['unknown']),
  object({literal:{const:true}},['literal']),
  object({invocation:sha},['invocation']),
  object({protocol:string},['protocol']),
  object({symbol:string,imported:boolean,declared:boolean,resourceKind,pathRelation,pathOnly:{const:true}},['symbol']),
  object({owner:string,index:{anyOf:[slot,string]},keyword:string,resourceKind,pathRelation,awaited:{const:true},stable:{const:true}},['owner','index']),
  object({registry:string,imported:boolean,key:selector,channel:choice('entry','property'),requiresMethod:string,resourceKind,pathRelation,
    awaited:{const:true}},['registry']),
  object({result:string,imported:boolean,resourceKind,pathRelation,awaited:{const:true}},['result'])
]}
const transfer = choice('argument','default','store','result','invoke','receiver','decorate','replace')
const transferFields = {...point,from:string,kind:transfer,to:string,index:{anyOf:[slot,string]},declared:boolean}
// An operand is distinct from the object that implements the operation.
// A result denotes a consumed observation of pre-mutation state. It is
// never inferred from the spelling of a method by the host.
const resultKind = choice('previous','membership')
const accessContract = object({
  basis:choice('field','index','intrinsic','protocol'),role:choice('receiver','source','destination'),result:resultKind
},['basis','role'])
const valueOperation = object({kind:choice('read','write'),method:string,certainty:choice('direct','open'),
  contract:accessContract,
  previous:object({...point,expression:{...string,maxLength:360}},[...Object.keys(point),'expression']),
  expression:{type:'string',maxLength:360},scopeDigest:sha,argumentSite:Site,
  resourceKind:choice('file','directory','path'),operand,transfersEntry:{const:true}},['kind','method','certainty'])
const memberGuard = object({owner:string,imported:{const:true},operator:string,protocol:string,
  members:{...list(string),minItems:1,maxItems:16,uniqueItems:true}},['owner','members'])
const guardsOfMember = {...list(memberGuard),minItems:1,maxItems:16,uniqueItems:true}
const dispatchRange = object({...point,endColumn:integer},[...Object.keys(point),'endColumn'])
const dispatchRanges = {...list(dispatchRange),minItems:1,maxItems:16}
const callbackUse = object({
  method:string,argumentSite:object(point,Object.keys(point)),ranges:dispatchRanges,
  receiver:{oneOf:[object({symbol:string,imported:{const:true}},['symbol']),object({protocol:string},['protocol'])]}
},['method','argumentSite','receiver'])
const flowInput = object({...transferFields,value:flowValue,key:selector,channel,requiresMethod:string,method:string,
  callback:callbackUse,resultUsed:{const:true},
  memberView:choice('type','instance','own','project'),
  baseDepth:{...integer,maximum:12},
  consumerProtocol:object({protocol:string,member:string},['protocol','member']),
  producerSite:object(point,Object.keys(point)),singleReturn:{const:true},
  guards:guardsOfMember,sourceGuards:guardsOfMember,shadow:{const:true},preservedBy:string,operator:string,
  alternatives:{...list(flowValue),minItems:1,maxItems:15,uniqueItems:true},
  expression:{type:'string',maxLength:360},scopeDigest:sha,
  imported:boolean,direct:{const:true},expressionHash:sha,operation:valueOperation},
  ['file','line','column','from','kind','value'])
const flowStep = object({...transferFields,source:string,sourceIndex:transferFields.index,formalIndex:transferFields.index,conditional:{const:true},
  resourceKind,pathRelation,pathOnly:{const:true},selected:boolean,channel,viaResult:{const:true}},['file','line','column','from','kind'])
const inputGap = {...point,from:string,owner:string}
const inputGaps = {...list({oneOf:[
  object({...inputGap,kind:choice('argument','external','source'),index:transferFields.index},
    [...Object.keys(inputGap),'kind','index']),
  object({...inputGap,kind:choice('result','path')},[...Object.keys(inputGap),'kind'])
]}),minItems:1,maxItems:16}
const flow = object({
  activation:{...list(object({...point,from:string,to:string,conditional:{const:true}},
    [...Object.keys(point),'from','to'])),minItems:1,maxItems:64},
  role:choice('invoke','receiver'),open:{const:true},digest:sha,truncated:boolean,previewOnly:{const:true},declared:boolean,
  contract:object({...accessContract.properties,method:string},['basis','role','method']),
  callback:object({protocol:string,method:string,index:slot,receiver:string,call:object(point,Object.keys(point))},
    ['protocol','method','index','call']),
  consumption:choice(...resumptions,'any','await'),resourceKind,operand,pathRelation,
  pathReview:{...list(string),minItems:1,maxItems:256,uniqueItems:true},
  pathUses:{...list(object({...point,from:string,method:string,object:resourceKind},
    [...Object.keys(point),'from','method','object'])),maxItems:16},pathUseCount:integer,
  paths:{...list(object({target:string,relation:evaluatedPath},['target','relation'])),maxItems:384,uniqueItems:true},
  parameter:object({owner:string,index:transferFields.index,resourceKind},['owner','index']),unboundInputs:{const:true},
  argumentOrigins:{...list(string),uniqueItems:true,minItems:1,maxItems:128},
  inputGaps,inputGapCount:integer,
  effects:{...list(object({kind:choice('read','write'),target:string,method:string,result:resultKind},['kind','target','method'])),maxItems:128},
  targets:{...list(string),uniqueItems:true,maxItems:64},
  origins:{...list(string),uniqueItems:true,maxItems:128},steps:{...list(flowStep),maxItems:64}
},['role','open','digest','targets','origins','steps'])
const dispatchWindow = object({target:string,ranges:dispatchRanges},['target','ranges'])
const dispatchGuards = {...object({
  imports:{...list(string),minItems:1,maxItems:64,uniqueItems:true},members:guardsOfMember
}),minProperties:1}
// Only probes inside the same lexical function may reference its formal
// slots. A message selector is a different namespace from a parameter.
const argument = {...point,from:string,index:{anyOf:[slot,{type:'string',pattern:'^message:[0-9a-f]{64}$'}]}}
const branch = {...argument,endColumn:integer,when:boolean}
// A list is a complete finite domain, never a preview. A singleton retains
// the original v3 wire format. A forwarded slot is a third, exclusive case.
const literals = {literal:sha,literals:{...list(sha),minItems:2,maxItems:16,uniqueItems:true}}
const exclusive = keys=>keys.map(key=>({properties:{[key]:{}},required:[key]}))
// Only the host can attach an uncertainty after matching a target to
// independent dispatch evidence at the same operation.
const guards = metadata=>list({...object({...branch,...literals,target:string,...metadata},Object.keys(branch)),
  oneOf:exclusive(['literal','literals'])})
const actuals = metadata=>list({...object({...argument,to:string,...literals,sourceIndex:slot,...metadata},
  [...Object.keys(argument),'to']),oneOf:exclusive(['literal','literals','sourceIndex'])})
const evidence = fields({
  candidates: { ...list(candidate), uniqueItems: true, maxItems: 16 },
  dispatchWindows:{...list(dispatchWindow),minItems:1,maxItems:16},dispatchBlocked:{const:true},
  dispatchGuards,dispatchInvalidated:{...list(string),minItems:1,maxItems:16,uniqueItems:true},
  flow,missingLinkKey:string,argumentSite:Site,implicit:choice('previous-value','result-value'),update:string,
  inputGaps,inputGapCount:integer,inputGapDigest:sha,
  symbolHints:list(object({provider:string,symbolId:string},['provider','symbolId'])),
  candidateSetClosed: boolean, origin: Site, spelling: Site, expansionDigest:sha, setDigest: sha, candidateCount:{type:'integer',minimum:0}
}, ['origin','spelling','expansionDigest','setDigest','candidateCount','symbolHints','flow','missingLinkKey','argumentSite',
  'dispatchWindows','dispatchBlocked','dispatchGuards','dispatchInvalidated','implicit','update','inputGaps','inputGapCount','inputGapDigest'])
export const Uncertainty = fields({
  id: { type:'string', pattern:'^unc_[0-9a-f]{16,64}$' }, layer, plugin: string, kind: choice(...kinds),
  site: Site, enclosing: string, codeDigest: sha, astDigest:sha, dependencyDigest:sha, subject, reason, evidence,
  relatedResources:{...list(string),uniqueItems:true},providerSymbols:{...list(string),uniqueItems:true},
  storageUses:list(object({from:string,method:string,storage:{anyOf:[string,{type:'null'}]},incomplete:boolean},
    ['from','method','storage'])),
  providerWrites:{...list(string),uniqueItems:true},providerModules:{...list(string),uniqueItems:true},
  evaluationProviders:{...list(string),uniqueItems:true},classReceiver:boolean,returnedCall:{const:true}
}, ['astDigest','dependencyDigest','relatedResources','storageUses','providerSymbols','providerWrites','providerModules',
  'evaluationProviders','classReceiver','returnedCall'])
export const ParseError = object({
  plugin: string, site: Site, code: choice('SYNTAX','TYPE','TOOL','ENCODING'), message: string
}, ['site','code','message'])
export const supplementalFacts = object({
  calls: list(object({ from:string, to:string }, ['from','to'])),
  accesses: list(object({ from:string, binding:string, kind:choice('read','write'), method:string }, ['from','binding','kind']))
})
// Declarations contain only data. A condition documents a reviewer's premise,
// it is never evaluated as code or used to infer that a set is complete.
const bindingId = {type:'string',pattern:'^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,95}$'}
const ref = {...string,maxLength:2048}
const refs = {...list(ref),uniqueItems:true,minItems:1,maxItems:64}
const condition = {type:'object',minProperties:1,maxProperties:32,propertyNames:ref,
  additionalProperties:{anyOf:[ref,boolean,{type:'number'}]}}
const analysis = object({
  proposer:bindingId,reviewer:bindingId,reviewRationale:{...string,maxLength:4096},
  answersDigest:sha,basisDigest:sha,declarationDigest:sha
},['proposer','reviewer','reviewRationale','answersDigest','basisDigest','declarationDigest'])
const binding = object({
  id:bindingId,variant:ref,from:{anyOf:[ref,refs]},uncertaintyId:Uncertainty.properties.id,
  expression:{...string,maxLength:4096},kind:choice('call','read','write'),target:ref,targets:refs,
  complete:boolean,condition,evidence:refs,rationale:{...string,maxLength:4096},analysis
},['id','from','kind','evidence','rationale'])
const requires = key=>({properties:{[key]:{}},required:[key]})
binding.oneOf = ['target','targets'].map(requires)
binding.anyOf = ['expression','uncertaintyId'].map(requires)
const reviewFiles = object({variant:ref,symbol:ref,files:refs},['symbol','files'])
export const BusinessBindings = object({version:{const:1},bindings:{...list(binding),maxItems:512},
  reviewFiles:{...list(reviewFiles),maxItems:512}},['version','bindings'])
const business = object({
  id:bindingId,complete:boolean,condition,evidence:refs,declarationDigest:sha,evidenceDigest:sha,analysis
},['id','complete','evidence','declarationDigest','evidenceDigest'])
export const Resolution = fields({
  uncertaintyId: string, status: choice(...statuses),
  provenance: fields({ actor, actorId: string, confidence, updatedAt: string }, ['actorId','confidence']),
  boundCodeDigest: sha, boundAstDigest:sha, boundDependencyDigest:sha, boundEvidenceDigest: sha, rationale: string, supplementalFacts, business, claimDigest:sha
}, ['boundAstDigest','boundDependencyDigest','business','claimDigest'])
const located = (extra, required = Object.keys(extra)) =>
  object({ ...point, ...extra }, ['file','line','column',...required], true)
// A field whose storage cannot be bound remains visible with a null target.
// These optional descriptors are evidence, never additional accesses.
const nullableName = {anyOf:[string,{type:'null'}]}
const operations = {...list(object({method:string,kind:choice('read','write'),invokes:slot,result:resultKind},['method','kind'])),uniqueItems:true}
const resourceDetails = {
  location:object({kind:resourceKind,via:string},['kind','via']),
  fileFields:list(object({name:string,storage:nullableName,incomplete:boolean},['name','storage'])),
  inherited:boolean,storageClass:string,storageType:string,storageBasis:sha,
  storageInputs:list(string),storageInputsIncomplete:boolean,
  storageProviders:list(object({id:string,bases:list(nullableName),methods:list(string)},['id','bases','methods'])),
  storageConfig:object({
    key:nullableName, selectors:list(string), settingsFiles:list(string), incomplete:boolean,
    defaults:list(located({module:string})),
    assignments:list(located({path:string,symbol:string},['path']))
  },['key','selectors','settingsFiles','incomplete','defaults','assignments'])
}
export const SymbolFact = located({
  id: string, name: string, kind: choice('function','value','state','type','resource'),
  protocol:string, operations, inlineIn:string,
  possibleAliases:{...list(string),minItems:1,maxItems:15,uniqueItems:true},
  valueKind:choice('number','boolean','null','collection'),execution:{const:'await'},
  slot:object({owner:string,member:string,kind:choice('value','collection','file'),provisional:{const:true},basis:sha},
    ['owner','member','kind']),
  doc: { type:'string' }, signature: string, astDigest:sha, declarationDigest:sha,
  declarationInputs:{...list(string),uniqueItems:true}, ...resourceDetails
}, ['id','name','kind','end'])
export const Resource = located({id:string,name:string,kind:string,...resourceDetails},['id','name','kind'])
export const Call = located({ from: string, to: string })
export const Access = located({ from: string, binding: string, kind: choice('read','write'), argumentSite:Site,operand,contract:accessContract,
  resultUsed:{const:true},
  previous:object(point,Object.keys(point)) },['from','binding','kind'])
const tuple = (...items)=>({type:'array',items,minItems:items.length,maxItems:items.length})
const memberPath = list({type:'string'})
export const Anchor = located({
  id: string, kind: choice('import-anchor','call-anchor','decl-anchor','foreign-anchor','access-anchor'),
  from: string,
  mutates:list(string),memberMutations:list(tuple(string,memberPath)),
  parameterWrites:list(object({index:{anyOf:[slot,{type:'null'}]},name:string,path:memberPath},['index','name','path'])),
  forwardedImports:object({target:string,origins:list(tuple({anyOf:[slot,string]},string))},['target','origins'])
},['id','kind','from'])
const common = {
  calls: list(Call), accesses: list(Access), references: list(located({ from:string, to:string })),
  uncertainties: list(Uncertainty), parseErrors: list(ParseError),
  providers: list(located({ key:string, id:string, operations, protocol:string },['key','id'])),
  consumers: list(located({ key:string, from:string, requiresOperation:boolean, resultUsed:{const:true},
    operationProtocols:{...list(string),minItems:1,maxItems:32,uniqueItems:true} },['key','from']))
}
export const LanguageIR = object({
  ...common, symbols: list(SymbolFact), imports: list(located({ target:string, names:list(string) })),
  exports: dictionary(string),
  reexports: list(located({target:string,name:string,imported:string,exclude:list(string)},['target','name','imported'])),
  anchors: list(Anchor), dependencies: list(string),
  skipped: list(Site), surface: {}, engine: string,
  syntax: object({scopes:dictionary(sha),dependencies:dictionary(list(string)),flow:list(flowInput),
    guardInputs:{...dictionary(object({from:string,inputs:{...list(string),uniqueItems:true,minItems:1,maxItems:64}},
      ['from','inputs'])),minProperties:1,maxProperties:4096},
    bindingWrites:{...object({
      sites:{...list(object({from:string,target:string,index:slot,method:string,digest:sha,
        captures:{...list(object({from:string,inputs:{...list(string),uniqueItems:true,minItems:1,maxItems:64}},
          ['from'])),uniqueItems:true,minItems:1,maxItems:32},
        inputs:{...list(string),uniqueItems:true,maxItems:64}},['from','target','digest'])),minItems:1,maxItems:65536},
      possible:{...dictionary({...list(string),uniqueItems:true,minItems:1,maxItems:32}),minProperties:1,maxProperties:4096}
    },[]),minProperties:1},
    untrackedReturns:list(object({...point,from:string},[...Object.keys(point),'from'])),
    callShapes:list(object({...point,from:string,to:string,imported:{const:true},positional:slot,
      keywords:{...list(string),minItems:1,uniqueItems:true},absent:{...list(slot),minItems:1,uniqueItems:true}},
      [...Object.keys(point),'from','to','positional'])),
    bases:list(object({...point,owner:string,base:string,imported:{const:true},protocol:string,
      except:{...list(string),uniqueItems:true},slots:{...list(string),minItems:1,uniqueItems:true}},
      [...Object.keys(point),'owner','base','except'])),
    guards:guards(),actuals:actuals({imported:{const:true}})},['scopes'])
}, ['symbols','anchors'])
export const FrameworkIR = object({
  ...common, resources: list(Resource),
  operations: list(located({ from:string, kind:string })), consumedAnchorIds: list(string)
}, ['consumedAnchorIds'])
export const LinkedFacts = object({
  calls: common.calls, accesses: common.accesses, references: common.references,
  uncertainties: common.uncertainties, parseErrors: common.parseErrors
})
export const SymbolHints = object({
  hints:list(object({site:Site,definition:Site},['site','definition'])),skipped:list(string)
},['hints'])
const pattern = object({
  match:object({kind:Anchor.properties.kind,module:string,root:string,name:string,annotation:string,
    method:string,chain:{...list(string),minItems:1},query:string},['kind']),
  emit:object({kind:choice('resource','read','write','uncertainty'),domain:{type:'string',pattern:'^[a-z][a-z0-9_-]*$'},
    name:{type:'string',pattern:'^(?:[^$].*|\\$(?:name|method|(?:[0-9]+\\.)?arg[0-9]+))$'},
    issueKind:choice(...kinds),message:string},['kind'])
},['match','emit'])
const pluginId = {type:'string',pattern:'^[a-z][a-z0-9._-]{0,95}$'}
export const Manifest = object({
  rules:{...list(pattern),minItems:1,maxItems:256},
  id:pluginId, kind:choice('language','framework','linker','symbol-provider'), version:string,
  runtimeGroup:pluginId,
  provider:choice('lsp','scip'),index:string,digests:string,languageId:string,
  description:string, extensions:{...list({type:'string',pattern:'^\\.[\\w-]+$'}),minItems:1,uniqueItems:true},
  languages:list(string), imports:list(string), annotations:list(string), domains:list(string),
  granularity:choice('file','group'), optionsKey:string, sample:record, configSchema:record,
  transport:choice('oneshot','jsonrpc'), timeoutMs:{...integer,maximum:600000},
  maxRssMb:{...integer,maximum:32768}, maxRequests:{...integer,maximum:1000000},
  runtime:string, entry:string, args:list({type:'string'}), virtualStubs:boolean, batch:boolean, variantKey:string
}, ['id','kind','version'])
export const truth = choice('true','false','unknown')
const count = {type:'integer',minimum:0}
const Conclusion = fields({rule:string,truth,staticTruth:truth,assumptions:list(string),findings:list(string),
  entity:string,id:string},['entity','id'])
export const Reasoning = fields({
  truth,staticTruth:truth,summary:fields({ai:count,human:count,unresolved:count,blindSpots:count,inactive:count}),
  rules:list(Conclusion),
  assumptions:list(fields({id:string,kind:choice('decision','blind-spot','unresolved'),reason:string,actor},['actor']))
})
export const L1Model = fields({
  schema:{ const:3 }, variant:string, reasoning:Reasoning, modules:list(record), entities:list(record), diagnostics:list(record),
  verdict:choice('blocked','review','pass'), uncertainties:list(Uncertainty), calls:list(Call), accesses:list(Access)
})
const functionInput = object({...point,from:string,kind:choice('argument','decorate'),
  target:string,index:{anyOf:[slot,string]},callee:string,declared:boolean},['file','line','column','end','from','kind','target'])
export const L3Projection = fields({
  schema:{const:3}, variant:string, reasoning:Reasoning, verdict:choice('blocked','review','pass'), topology:record,
  capabilities:list(record), uncertainties:list(Uncertainty), coverage:record, diagnostics:list(record),
  branches:object({guards:guards({uncertaintyId:string}),actuals:actuals({uncertaintyId:string,deferred:{const:true}}),
    captures:list(object({from:string,to:string,index:slot},['from','to','index']))},['guards','actuals']),
  functionInputs:list(functionInput),
  deferredResults:list(object({...point,from:string,to:string,uncertaintyId:string,consumption:choice(...resumptions,'await','forward')},
    ['file','line','column','end','from','to','consumption']))
},['functionInputs','deferredResults','branches'])
export const schemas = { Site, Uncertainty, ParseError, Resolution, BusinessBindings, LanguageIR, FrameworkIR, LinkedFacts,
  Manifest, SymbolHints, Reasoning, L1Model, L3Projection }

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
  ensure(!value.runtimeGroup || value.kind==='language','PLUGIN_CONTRACT','Only a language can declare a shared runtime')
  ensure(value.kind!=='symbol-provider' || value.languages?.length,'PLUGIN_CONTRACT','Missing language plugin IDs')
  ensure(!value.provider || value.kind==='symbol-provider' && !value.rules,'PLUGIN_CONTRACT','Invalid symbol provider')
  ensure(!value.rules || value.kind==='framework','PLUGIN_CONTRACT','Invalid pattern pack')
  if (value.configSchema) {
    ensure(isObject(value.configSchema), 'PLUGIN_CONTRACT', 'Invalid config schema')
    try { ajv.compile(value.configSchema) } catch (e) { ensure(false, 'PLUGIN_CONTRACT', e.message) }
  }
  return value
}
