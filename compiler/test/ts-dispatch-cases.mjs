// The trusted runtime and offline compiler receive these exact modules.
// Public factories return objects. Their operations are not public entries.
import {hash,json} from '../snapshot.mjs'

export const dispatchGroups=['','Patterns','Parameters']
export function dispatchFixture(ext,suite=''){
  const ts=ext==='ts'
  const file='src/orders/checkout.'+ext,api='src/inventory/api.'+ext,ledger='src/ledger/data.'+ext
  const n=ts?'n:number':'n=3',value=ts?'n:number':'n'
  const erase=s=>ts?'('+s+' as any)':'/** @type {any} */ ('+s+')'
  const owner=`import {Stock} from '../ledger/data.js'
function debit(${n}){Stock.set('tea',(Stock.get('tea')??0)-n)}
export function Reserve(${n}){if(n>0)debit(n)}
class Base {
  take(${n}){void n}
  inherited(${n}){debit(n)}
  get units(){return Stock.get('tea')??0}
  set units(${value}){Stock.set('tea',Number(n))}
  get charged(){debit(1);return 1}
}
class Writer extends Base {take(${n}){debit(n)}}
export function Open(){return new Writer()}
export function Panel(){return {
  withdraw(${n}){debit(n)},
  inspect(){return Stock.get('tea')},
  get units(){return Stock.get('tea')??0},
  set units(${value}){Stock.set('tea',Number(n))},
  get charged(){debit(1);return 1}
}}
export function Nested(){return {box:{take(${n}){debit(n)}}}}
export function Locked(){return Object.freeze({take(${n}){debit(n)}})}
`
  const p='const p=Open()',o='const p=Panel()'
  const fee='let fee=0;',cart='const cart={writer:Open()}'
  const typed=(spec,type='{charged:number}',fallback='')=>
    (ts?'':'/** @param {'+type+'} '+(fallback?'[row]':'row')+' */ ')+
    'function collect('+spec+(ts?':'+type:'')+fallback+'){return 1}'
  const param=typed('{charged:fee}'),nested=typed('{writer:{charged:fee}}','{writer:{charged:number}}')
  const defaultParam=typed('{charged:fee}','{charged:number}','=Open()')
  const rest=typed('{...copy}')
  const forward=ts?'function route(row:{charged:number}){const alias=row;return collect(alias)}':
    '/** @param {{charged:number}} row */ function route(row){const alias=row;return collect(alias)}'
  const rows=suite==='Parameters'?[
    ['paramDirect','get charged','charge',param,'collect(Open())'],
    ['paramShorthand','get charged','charge',typed('{charged}'),'collect(Panel())'],
    ['paramAlias','get charged','charge',param,'const read=collect',p,'const same=p','read(same)'],
    ['paramLater','get charged','charge','collect(Open())',param],
    ['paramFieldDefault','get charged','charge',typed('{charged:fee=0}'),'collect(Panel())'],
    ['paramOmitted','get charged','charge',defaultParam,'collect()'],
    ['paramUndefined','get charged','charge',defaultParam,'collect(undefined)'],
    ['paramVoid','get charged','charge',defaultParam,'collect(void 0)'],
    ['paramOverride','plain','read',defaultParam,'collect({charged:n})'],
    ['paramNested','get charged','charge',nested,'collect({writer:Open()})'],
    ['paramNestedAlias','get charged','charge',nested,'const writer=Panel()','const cart={writer}','collect(cart)'],
    ['paramNestedDefault','get charged','charge',typed('{writer:{charged:fee}=Open()}','{writer?:{charged:number}}'),'collect({writer:void 0})'],
    ['paramNestedPlain','plain','read',nested,'collect({writer:{charged:n}})'],
    ['paramErased','get charged','charge',param,'const p='+erase('Open()'),'collect(p)'],
    ['paramArrow','get charged','charge',ts?'const collect=({charged:fee}:{charged:number})=>fee':
      '/** @param {{charged:number}} row */ const collect=({charged:fee})=>fee','collect(Open())'],
    ['paramSecond','get charged','charge',ts?'function collect(tag:number,{charged:fee}:{charged:number}){return fee}':
      '/** @param {number} tag @param {{charged:number}} row */ function collect(tag,{charged:fee}){return fee}','collect(n,Open())'],
    ['paramApply','get charged','charge',param,'Reflect.apply(collect,null,[Panel()])'],
    ['paramBound','get charged','charge',param,'const send=collect.bind(null,Open())','send()'],
    ['paramForward','get charged','charge',param,forward,'route(Open())'],
    ['paramForwardPlain','plain','read',param,forward,'route({charged:n})'],
    ['paramRepeat','get charged','twiceCharge',param,'collect(Open())','collect(Open())'],
    ['paramDifferent','review','twiceCharge',param,'collect(Open())','collect(Panel())'],
    ['paramMixed','review','charge',param,'collect({charged:n})','collect(Open())'],
    ['paramChoice','review','maybe',param,'collect(n>0?Open():{charged:n})'],
    ['paramMaybeDefault','review','maybe',defaultParam,'collect(n>0?undefined:{charged:n})'],
    ['paramNestedChoice','review','maybe',nested,'collect({writer:n>0?Open():{charged:n}})'],
    ['paramRest','rest','charge',rest,'collect(Panel())'],
    ['paramRestClass','plain','read',rest,'collect(Open())'],
    ['paramPlain','plain','read',param,'collect({charged:n})'],
    ['paramFirstPlain','plain','read',param,'const p={charged:n}','collect(p)']
  ]:suite?[
    ['bindingDefault','get charged','charge',p,'const {charged:fee=7}=p'],
    ['assignmentNamed','get charged','charge',p,fee,'({charged:fee}=p)'],
    ['assignmentShort','get charged','charge',p,'let charged=0;','({charged}=p)'],
    ['assignmentDefault','get charged','charge',p,fee,'({charged:fee=7}=p)'],
    ['shortDefault','get charged','charge',o,'let charged=0;','({charged=0}=p)'],
    ['computedAssignment','get charged','charge',o,'const key="charged"',fee,'({[key]:fee}=p)'],
    ['erasedAssignment','get charged','charge','const p='+erase('Open()'),fee,'({charged:fee}=p)'],
    ['nestedBinding','get charged','charge',cart,'const {writer:{charged:fee}}=cart'],
    ['nestedAssignment','get charged','charge',cart,fee,'({writer:{charged:fee}}=cart)'],
    ['nestedShorthand','get charged','charge','const writer=Open()','const cart={writer}',fee,'({writer:{charged:fee}}=cart)'],
    ['nestedDefault','get charged','charge','const cart={writer:void 0}',fee,'({writer:{charged:fee}=Open()}=cart)'],
    ['nestedChoice','review','maybe','const cart={writer:n>0?Open():{charged:0}}',fee,'({writer:{charged:fee}}=cart)'],
    ['nestedFallback','review','charge','const cart={writer:n>0?Open():void 0}',fee,'({writer:{charged:fee}=Open()}=cart)'],
    ['restBinding','rest','charge',o,'const {...rest}=p'],
    ['restAssignment','rest','charge',o,'let rest={};','({...rest}=p)'],
    ['restExcluded','rest','charge',o,'const {charged:fee,...tail}=p'],
    ['restClass','plain','read',p,'const {...rest}=p'],
    ['restClassAssignment','plain','read',p,'let rest={};','({...rest}=p)'],
    ['plainAssignment','plain','read',fee,'({charged:fee}={charged:n})'],
    ['plainBinding','plain','read','const {charged:fee=0}={charged:n}'],
    ['ordinaryLiteral','plain','read',p,'const receipt={charged:p}','void receipt'],
    ['ordinaryDefault','plain','read','const cart={writer:{charged:n}}','const {writer:{charged:fee}=Open()}=cart'],
    ['writeTarget','set units','assign',p+';','({units:p.units}={units:n})'],
    ['dynamicName','review','maybe',o,'const key=n>0?"charged":"units"',fee,'({[key]:fee}=p)']
  ]:[
    ['entry','public','guard','Reserve(n)'],
    ['entryBind','public','guard','const f=Reserve.bind(null)','f(n)'],
    ['entryWrapped','public','guard','const f=Reserve.bind(null)','const run=()=>f(n)','run()'],
    ['direct','take','debit',p,'p.take(n)'],
    ['optional','take','debit',p,'p?.take?.(n)'],
    ['reflected','take','debit',p,'Reflect.apply(Reflect.get(p,"take"),p,[n])'],
    ['aliasReceiver','take','debit',p,'const same=p','Reflect.apply(p.take,same,[n])'],
    ['aliasMethod','take','debit',p,'const send=p.take','Reflect.apply(send,p,[n])'],
    ['lookup','take','debit',p,'const send=Reflect.get(p,"take")','send.call(p,n)'],
    ['bind','take','debit',p,'const send=p.take.bind(p)','send(n)'],
    ['bindOptional','take','debit',p,'const send=p?.take?.bind(p)','send?.(n)'],
    ['bindNow','take','debit',p,'p.take.bind(p,n)()'],
    ['bindLookup','take','debit',p,'const send=Reflect.get(p,"take").bind(p)','send(n)'],
    ['bindAlias','take','debit',p,'const send=p.take.bind(p)','const run=send','run(n)'],
    ['bindClosure','take','debit',p,'const send=p.take.bind(p)','const run=()=>send(n)','run()'],
    ['bindInherited','inherited','debit',p,'const send=p.inherited.bind(p)','send(n)'],
    ['boundObject','withdraw','debit',o,'const send=p.withdraw.bind(p)','send(n)'],
    ['objectMethod','withdraw','debit',o,'Reflect.apply(Reflect.get(p,"withdraw"),p,[n])'],
    ['objectOptional','withdraw','debit',o,'Reflect.get(p,"withdraw")?.(n)'],
    ['objectErased','withdraw','debit','const p='+erase('Panel()'),'p.withdraw(n)'],
    ['objectLookupErased','withdraw','debit','const p='+erase('Panel()'),'Reflect.get(p,"withdraw")(n)'],
    ['nested','take','debit','const x=Nested()','Reflect.apply(Reflect.get(x.box,"take"),x.box,[n])'],
    ['setter','set units','assign',p,'p.units=n'],
    ['reflectSetter','set units','assign',p,'Reflect.set(p,"units",n)'],
    ['erasedSetter','set units','assign','const p='+erase('Open()'),'p["units"]=n'],
    ['objectSetter','set units','assign',o,'Reflect.set(p,"units",n)'],
    ['getter','get charged','charge',p,'void p.charged'],
    ['getterOptional','get charged','charge',p,'void p?.charged'],
    ['getterReflect','get charged','charge',p,'Reflect.get(p,"charged")'],
    ['erasedGetter','get charged','charge','const p='+erase('Open()'),'void p.charged'],
    ['objectGetter','get charged','charge',o,'Reflect.get(p,"charged")'],
    ['readModifyWrite','compound','add',p,'p.units+=n'],
    ['mapBound','set','assign','const send=Stock.set.bind(Stock)','send("tea",n)'],
    ['mapPartial','set','assign','const send=Stock.set.bind(Stock,"tea")','const run=send','run(n)'],
    ['mapPrototype','set','assign','const send=Map.prototype.set.bind(Stock)','send("tea",n)'],
    ['mapLookup','set','assign','const send=Reflect.get(Stock,"set")','Reflect.apply(send,Stock,["tea",n])'],
    ['mapRead','get','read','const read=Stock.get.bind(Stock)','read("tea")'],
    ['mapReadLookup','get','read','const read=Reflect.get(Stock,"get")','Reflect.apply(read,Stock,["tea"])'],
    ['otherReceiver','review','debit',p,'const send=p.take.bind(Open())','send(n)'],
    ['mutable','review','debit',p,'let send=p.take.bind(p)','send(n)'],
    ['detached','review','debit',p,'const send=p.take','send(n)'],
    ['selector','review','guard',o,'Reflect.get(p,n>0?"withdraw":"inspect")(n)'],
    ['unknownGetter','review','maybe',p,'Reflect.get(p,n>0?"charged":"units")'],
    ['destructure','get charged','charge',p,'const {charged:value}=p'],
    ['destructuredMethod','take','debit',p,'const {take:send}=p','send.call(p,n)'],
    ['reflectAlias','get charged','charge',p,'const read=Reflect.get','read(p,"charged")'],
    ['reflectOwner','set units','assign',p,'const r=Reflect','r.set(p,"units",n)'],
    ['reflectBuiltin','get charged','charge',o,'const {get:read}=Reflect','read(p,"charged")'],
    ['applyAlias','take','debit',p,'const apply=Reflect.apply','apply(p.take,p,[n])'],
    ['assign','set units','assign',o,'Object.assign(p,{units:n})'],
    ['frozen','take','debit','const p=Locked()','Reflect.apply(Reflect.get(p,"take"),p,[n])'],
    ['spread','review','charge',o,'const copy={...p}'],
    ['repeatLookup','review','twice','const p='+erase('Panel()'),'const send=Reflect.get(p,"withdraw")','send(n)','send(n)'],
    ['repeatBound','review','twice','const p='+erase('Panel()'),'const send=p.withdraw.bind(p)','send(n)','send(n)'],
    ['repeatMethod','review','twice','const p='+erase('Panel()'),'const send=p.withdraw','send(n)','send(n)'],
    ['thirdReceiver','review','debit','const p='+erase('Panel()'),'Reflect.get(p,"withdraw",{}).call(p,n)'],
    ['conditionalSetter','review','some','const p='+erase('n>0?Open():{units:0}'),'p.units=n'],
    ['conditionalRead','review','maybe','const p='+erase('n>0?Panel():{}'),'Reflect.get(p,"charged")']
  ]
  const lines=["import {Reserve,Open,Panel,Nested,Locked} from '../inventory/api.js'","import {Stock} from '../ledger/data.js'"]
  const probes=rows.map(([id,expect,result,...body])=>{
    const start=lines.length+1
    lines.push('export function '+id+'('+n+'){',...body.map(line=>'  '+line),'}')
    return {id:ext+'-'+id,name:id,expect,result,start,end:lines.length}
  })
  const sources={[api]:owner,[file]:lines.join('\n')+'\n',[ledger]:"export const Stock = new Map([['tea',12]])\n"}
  const policy=json({modules:{orders:'src/orders',inventory:'src/inventory',ledger:'src/ledger'},
    entities:{stock:{binding:'ledger#Stock',owner:'inventory',public:['Reserve','Open','Panel','Nested','Locked']}}})
  return {input:{sources,policy},probes,file,api,ledger,sourceSHA256:hash(json(sources))}
}
