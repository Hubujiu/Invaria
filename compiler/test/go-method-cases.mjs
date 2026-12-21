// The compiler and the test driver consume exactly these reviewed Go files.
export const client='src/orders/methods.go',api='src/inventory/api.go'
const guard='var p Port=inventory.Guard{}',writer='var p Port=&inventory.Writer{}'
const direct='return Port.Take(p,k,n)'
const args='r.ValueOf(k),r.ValueOf(n)'
const invoke=(fn,list=args,method='Call')=>`return r.ValueOf(${fn}).${method}([]r.Value{${list}})[0].Bool()`
const bound=invoke('p.Take'),expr=invoke('Port.Take','r.ValueOf(p),'+args)
const choose='p:=choose(safe)'
const packed='r.ValueOf(k),r.ValueOf([]int{n})'
const cases=[
  ['Direct','Guard',guard,direct],
  ['Bypass','Writer',writer,direct],
  ['Alias','Writer',writer,'send:=Port.Take','invoke:=send','return invoke(p,k,n)'],
  ['Promoted','Guard','p:=promoted(safe)',direct],
  ['Conditional','mixed',choose,direct],
  ['Bound','Guard',guard,bound],
  ['BoundPrivate','Writer',writer,bound],
  ['BoundAlias','Guard',guard,'handle:=r.ValueOf(p.Take)','args:=[]r.Value{'+args+'}','return handle.Call(args)[0].Bool()'],
  ['BoundConditional','mixed',choose,bound],
  ['Reflected','Guard',guard,expr],
  ['ReflectedPrivate','Writer',writer,expr],
  ['ReflectedAlias','Writer',writer,'send:=Port.Take','handle:=r.ValueOf(send)','receiver:=r.ValueOf(p)',
    'args:=[]r.Value{receiver,'+args+'}','return handle.Call(args)[0].Bool()'],
  ['ReflectedConditional','mixed',choose,expr],
  ['ReflectedPromoted','Guard','p:=promoted(safe)',expr],
  ['ConcreteArgument','Guard',invoke('Port.Take','r.ValueOf(inventory.Guard{}),'+args)],
  ['Injected','open','p:=incoming',direct],
  ['InjectedBound','open','p:=incoming',bound],
  ['InjectedReflected','open','p:=incoming',expr],
  ['Reassigned','open',guard,'if !safe {p=&inventory.Writer{}}',direct],
  ['AddressTaken','open',guard,'ptr:=&p','if !safe {*ptr=&inventory.Writer{}}',expr],
  ['WrongReceiver','panic',invoke('Port.Take','r.ValueOf(3),'+args)],
  ['MissingArgument','panic',guard,invoke('Port.Take','r.ValueOf(p),r.ValueOf(k)')],
  ['WrongArgument','panic',guard,invoke('p.Take','r.ValueOf(n),r.ValueOf(k)')],
  ['MutatedList','open',guard,'args:=[]r.Value{r.ValueOf(p),'+args+'}',
    'if !safe {args[0]=r.ValueOf(&inventory.Writer{})}','return r.ValueOf(Port.Take).Call(args)[0].Bool()'],
  ['Captured','open',guard,'send:=Port.Take','return func()bool{if !safe {p=&inventory.Writer{}};return send(p,k,n)}()'],
  ['Escaped','open',guard,'send:=Port.Take','if !safe {p=&inventory.Writer{}}','return pass(send,p,k,n)'],
  ['MissingContract','panic',guard,invoke('Audited.Take','r.ValueOf(p),'+args)],
  ['MissingPointer','panic',invoke('Port.Take','r.ValueOf(inventory.Writer{}),'+args)],
  ['BoundLocal','Guard',guard,'fn:=p.Take',invoke('fn')],
  ['BoundMixedAlias','mixed',choose,'fn:=p.Take',invoke('fn')],
  ['AliasedConditional','mixed',choose,'fn:=Port.Take','return fn(p,k,n)'],
  ['BatchGuard','Guard',guard,invoke('p.Batch')],
  ['BatchExtra','Writer',writer,invoke('Port.Batch','r.ValueOf(p),'+args+',r.ValueOf(0)')],
  ['BatchSlice','Guard',guard,invoke('p.Batch',packed,'CallSlice')],
  ['BatchSliceBypass','Writer',writer,invoke('Port.Batch','r.ValueOf(p),'+packed,'CallSlice')],
  ['SliceOnFixed','panic',guard,invoke('p.Take',args,'CallSlice')],
  ['BadBatchSlice','panic',guard,invoke('p.Batch','r.ValueOf(k),r.ValueOf([]int32{int32(n)})','CallSlice')],
  ['BadBatchExtra','panic',guard,invoke('p.Batch',args+',r.ValueOf("bad")')]
]

export function goMethodFixture(){
  const policy={modules:{orders:'src/orders',inventory:'src/inventory',ledger:'src/ledger'},
    entities:{stock:{binding:'ledger#Stock',owner:'inventory',public:['Guard.Take','Guard.Batch']}}}
  const sources={
    'src/ledger/stock.go':'package ledger\nvar Stock=map[string]int{"tea":12}\n',
    [api]:`package inventory
import "ledger"
type Guard struct{}
type Writer struct{}
func (Guard) Take(k string,n int) bool {return n>0 && (&Writer{}).Take(k,n)}
func (*Writer) Take(k string,n int) bool {
  if ledger.Stock[k]<n {return false}
  ledger.Stock[k]-=n
  return true
}
func (g Guard) Batch(k string,items ...int)bool{
  n:=0;for _,item:=range items {n+=item}
  return g.Take(k,n)
}
func (w *Writer) Batch(k string,items ...int)bool{
  n:=0;for _,item:=range items {n+=item}
  return w.Take(k,n)
}
`}
  const lines=`package orders
import ("inventory";r "reflect")
type Port interface{Take(string,int)bool;Batch(string,...int)bool}
type Audited interface{Port;Audit()}
type Backup struct{ inventory.Guard }
func choose(safe bool)Port{if safe{return inventory.Guard{}};return &inventory.Writer{}}
func promoted(safe bool)Port{if safe{return inventory.Guard{}};return Backup{}}
func pass(fn func(Port,string,int)bool,p Port,k string,n int)bool{return fn(p,k,n)}
`.split('\n')
  const probes=cases.map(([id,expect,...body])=>{
    const start=lines.length+1
    lines.push(`func ${id}(k string,n int,incoming Port,safe bool)bool{`,...body.map(s=>'  '+s),'}')
    return {id,expect,start,end:lines.length}
  })
  sources[client]=lines.join('\n')+'\n'
  return {sources,policy:JSON.stringify(policy),probes}
}
