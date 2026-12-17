import {project} from './saleor.mjs';
import {graphIndex} from '../lib/flow-graph.mjs';

// Ranks and lanes only place nodes. Edges, not list positions, define all outcomes.
const paths={
  submit:'graphql/checkout/mutations/checkout_complete',done:'checkout/complete_checkout',
  wh:'warehouse/management',locks:'warehouse/lock_objects',stock:'warehouse/models',avail:'warehouse/availability',
  exc:'core/exceptions',errors:'graphql/checkout/utils',trace:'core/tracing',orders:'order/actions',productModels:'product/models',
  channels:'graphql/product/mutations/channels',cart:'checkout/utils',add:'graphql/checkout/mutations/checkout_lines_add',
  coupon:'graphql/checkout/mutations/checkout_add_promo_code',draft:'graphql/order/mutations/draft_order_complete',
  orderTypes:'graphql/order/types',valid:'graphql/order/utils',fulfill:'graphql/order/mutations/order_fulfill',
  cancel:'graphql/order/mutations/order_cancel',refund:'graphql/order/mutations/order_refund',
  promo:'discount/tasks',prices:'product/tasks',totals:'order/calculations'
};
const ref=(key,line,match,label)=>({file:'saleor/'+paths[key]+'.py',line,match,label});
const cited=(key,...rows)=>rows.map(row=>ref(key,...row));
const done=(...rows)=>cited('done',...rows);
const wh=(...rows)=>cited('wh',...rows);

export const stockOperations={
  allocate:{
    kind:'service',owner:'仓储服务',name:'allocate_stocks',module:'warehouse.management',entity:'Stock',
    title:'分配库存',fields:['quantity','quantity_allocated'],table:'warehouse_stock',
    summary:'提交订单调用仓储服务分配可用库存。写入 Allocation 并增加 Stock.quantity_allocated，实物数量 Stock.quantity 保持不变。',
    protection:'服务函数有独立的原子边界。下单调用时已有外层事务，所以这里进入保存点。按主键顺序锁候选 Stock 行，再汇总已有分配与适用的预留。保存点正常结束时锁仍由外层事务持有。',
    limit:'Stock 是被锁定的行所属实体。加锁和分配逻辑由仓储服务负责，未调用 Stock.decrease_stock()。不跟踪库存或走预购的商品另行处理。',
    refs:[
      ...done([1302,'allocate_stocks(','交易记录路径调用仓储服务'],[847,'allocate_stocks(','支付对象路径调用仓储服务']),
      ...wh([90,'@traced_atomic_transaction','分配函数的事务装饰器'],[91,'def allocate_stocks','仓储服务的分配入口']),
      ref('trace',12,'with transaction.atomic():','装饰器进入 Django 原子块'),
      ref('wh',146,'stock_select_for_update_for_existing_qs','锁定符合条件的库存行'),ref('locks',5,'select_for_update','按主键顺序取行锁'),
      ...wh([188,'_create_allocations','按订单行试算分配'],[198,'raise InsufficientStock','未分足则抛错'],[201,'Allocation.objects.bulk_create','批量写分配记录'],[211,'F("quantity_allocated")','在数据库内累加已分配量'],[213,'bulk_update','写入 Stock.quantity_allocated'])
    ]
  },
  preorder:{
    kind:'service',owner:'仓储服务',name:'allocate_preorders',module:'warehouse.management',entity:'PreorderAllocation',
    title:'分配预购额度',fields:['quantity','product_variant_channel_listing'],table:'warehouse_preorderallocation',
    summary:'按预购行检查渠道与全局额度。满足条件才批量写入 PreorderAllocation。没有预购商品时直接返回。',
    protection:'服务的事务装饰器包住本次预购分配。锁定的是商品规格在渠道中的配置行，汇总已有分配和适用预留，再核对两个上限。',
    limit:'预购额度与仓库实物数分别管理。混合订单实测中，预购超限会撤销刚写入的普通分配。此版本已移除预购配置接口，实验用 ORM 预置已有预购状态。',
    refs:[ref('productModels',372,'preorder API was removed','预购配置接口已移除'),...done([859,'allocate_preorders','支付对象路径调用'],[1314,'allocate_preorders','交易记录路径调用']),
      ...wh([810,'@traced_atomic_transaction','预购分配事务装饰器'],[811,'def allocate_preorders','仓储服务入口'],[819,'if not order_lines_info','无预购行时退出'],[826,'select_for_update','锁定规格渠道配置'],[892,'_create_preorder_allocation','检查额度'],[906,'raise InsufficientStock','汇总缺额后抛错'],[909,'bulk_create','写入预购分配'])]
  },
  decrease:{
    kind:'entity',owner:'库存实体',name:'decrease_stock',module:'Stock',entity:'Stock',title:'实体自带的减量方法',fields:['quantity'],table:'warehouse_stock',
    summary:'Stock.decrease_stock(quantity, commit=True) 给 quantity 赋一个数据库减法表达式。commit 为真时调用 save，否则仅修改当前对象上待保存的值。',
    protection:'真正执行更新时，数据库按当前列值做减法。该方法没有声明覆盖整个调用的事务，也没有先锁行再检查余量。',
    limit:'这里的 commit 参数只控制是否立即调用 save。一次更新表达式本身不能保证库存不为负。本版提交订单的分配流程没有调用此方法。',
    refs:cited('stock',[527,'class Stock','库存实体声明'],[532,'quantity =','实物数量'],[547,'def decrease_stock','减量方法'],[548,'F("quantity") - quantity','数据库减法表达式'],[549,'if commit','控制是否保存'],[550,'self.save','只保存 quantity'])
  },
  fulfill:{
    kind:'service',owner:'仓储服务',name:'decrease_stock',module:'warehouse.management',entity:'Stock',title:'履约时扣实物库存',fields:['quantity'],table:'warehouse_stock',
    summary:'自动审批的履约流程会调用批量扣库服务，写入 Stock.quantity。等待审批时跳过这里的即时扣库。',
    protection:'批量扣库服务有自己的事务装饰器。需核对履约外层上下文、库存行锁和允许超出库存的选项，不能由同名实体方法推断。',
    limit:'分配量、临时预留量和实物库存各自记录。下单成功不等于已执行发货扣库。',
    refs:[ref('orders',1316,'should_decrease_stock=auto_approved','按审批设置决定是否即时扣库'),ref('orders',1211,'decrease_stock','履约调用仓储服务'),
      ...wh([585,'@traced_atomic_transaction','批量扣库原子边界'],[586,'def decrease_stock','仓储服务的减量函数'],[610,'stock_qs_select_for_update','锁定候选实物库存'],[636,'_decrease_stocks_quantity','将数量更新交给辅助函数'],[651,'def _decrease_stocks_quantity','计算实际扣减量'],[685,'is_stock_exceeded','检查可扣数量'],[696,'stock.quantity =','计算扣减后的实物数量'],[702,'Stock.objects.bulk_update','批量写入实物数量'])]
  }
};

// The operation owns these lexical boundaries. A graph node may refer to it,
// but the scope is never inherited by an earlier or later business step.
const ownership={
  allocate:{role:'service',symbol:'saleor.warehouse.management.allocate_stocks',file:'saleor/warehouse/management.py',line:91,
    guards:[{kind:'transaction',scope:'method',line:90,end:240}]},
  preorder:{role:'service',symbol:'saleor.warehouse.management.allocate_preorders',file:'saleor/warehouse/management.py',line:811,
    guards:[{kind:'transaction',scope:'method',line:810,end:909}]},
  fulfill:{role:'service',symbol:'saleor.warehouse.management.decrease_stock',file:'saleor/warehouse/management.py',line:586,
    guards:[{kind:'transaction',scope:'method',line:585,end:648}]}
};
const stockFields={Stock:'quantity quantity_allocated product_variant warehouse',Reservation:'quantity_reserved reserved_until stock',CheckoutLine:'quantity variant'};
const quotaFields={
  ProductVariantChannelListing:'preorder_quantity_threshold channel variant',ProductVariant:'preorder_global_threshold is_preorder preorder_end_date',
  PreorderReservation:'quantity_reserved reserved_until product_variant_channel_listing',PreorderAllocation:'quantity product_variant_channel_listing order_line'
};
const reservedFields={PreorderAllocation:quotaFields.PreorderAllocation,...quotaFields,OrderLine:'quantity variant order'};
const paymentFields={Payment:'checkout is_active gateway charge_status',Transaction:'payment action_required action_required_data kind is_success'};
const checkoutEntities={
  precheck:stockFields,earlyShort:stockFields,preorderCheck:quotaFields,earlyQuota:quotaFields,
  short:{...stockFields,OrderLine:'quantity variant order'},preorderAllocate:reservedFields,quotaShort:reservedFields,writePreorder:reservedFields,
  payPhase:{...paymentFields,Reservation:'quantity_reserved reserved_until stock'},inactive:paymentFields,
  payRefresh:{Checkout:'token channel',CheckoutLine:'quantity variant'},concurrent:{Order:'checkout_token id status',Checkout:'token'},
  payAction:paymentFields,waitAction:paymentFields,refundCheck:paymentFields,refundPending:paymentFields,
  handleShort:{Order:'id status',Payment:'checkout is_active charge_status',Allocation:'quantity_allocated order_line stock',Reservation:'quantity_reserved reserved_until stock'},
  stockError:stockFields,precheckError:stockFields
};
export function builder(key){
  const c=project.chains.find(x=>x.id===key);
  const data={schema:'invaria-flow/1',id:key,title:c.title,pin:project.pin,start:c.steps[0],nodes:[],edges:[],scenarios:[]};
  const node=(id,rank,lane,label,step,kind,caption,summary,refs,extra={})=>{
    const n={id,rank,lane,label,step,kind,caption,summary,refs,...extra};
    if(key==='checkout'){
      if(checkoutEntities[id])n.entities=Object.entries(checkoutEntities[id]).map(([entity,names])=>({entity,fields:names.split(' ')}));
      if(['preorderAllocate','quotaShort','writePreorder'].includes(id))n.owner='preorder';
    }
    data.nodes.push(n);
  };
  const base=(id,rank,lane='left',extra={})=>{
    const s=project.steps[id];
    node(id,rank,lane,s.label,id,'step',s.output,s.condition||s.effect||s.output,
      [{file:s.file,line:s.line,match:s.match,label:s.label}],extra);
  };
  const edge=(from,to,when,signal='',kind='main',route='',path='')=>{
    data.edges.push({id:from+'-'+to,from,to,when,signal,kind,route,...(path?{path}:{})});
  };
  const scenario=(id,title,walk,extra={})=>data.scenarios.push({id,title,walk:walk.split(' '),...extra});
  const finish=()=>{
    data.operations=Object.fromEntries(data.nodes.filter(n=>n.owner).map(n=>[n.owner,ownership[n.owner]]));
    const ix=graphIndex(data);
    for(const id of c.steps){
      if(!ix.nodes.has(id))throw Error('Missing step '+id);
      for(const exit of project.steps[id].routes||[])if(!data.nodes.some(n=>n.step===id&&n.id===exit.id))throw Error('Missing branch '+key+'/'+exit.id);
    }
    for(const node of data.nodes)if(!c.steps.includes(node.step)||!node.refs.length)throw Error('Missing anchor '+node.id);
    return data;
  };
  return {base,node,edge,scenario,finish};
}

export {ref,cited};
export function checkoutFlow(){
  const {base,node,edge,scenario,finish}=builder('checkout');
  base('submit',0,'left',{caption:'查找结算单'});
  node('already',0,'right','返回已有订单','submit','result','复用已有订单','结算单读取失败时，按令牌检查已生成的订单。可用订单直接返回，不再建单或分配。',
    cited('submit',[265,'except ValidationError','转查已有订单'],[273,'get_by_checkout_token','用原令牌查订单'],[288,'order=SyncWebhook','返回原订单']),{terminal:true});
  base('checkoutCheck',1,'left',{caption:'邮箱、商品行与地址'});
  node('invalid',1,'right','返回校验错误','checkoutCheck','error','未进入建单','读取结算单失败且不能复用已有订单，或邮箱、商品规格、空结算单、地址校验未通过。具体字段和错误码依失败条件而定。',
    cited('submit',[275,'if not order.channel.is_active','已有订单的渠道不可用'],[292,'raise e','无法复用时重新抛出查找错误'],[302,'validate_checkout_email','校验联系邮箱'],[315,'UNAVAILABLE_VARIANT_IN_CHANNEL','规格不可用'],[325,'NO_LINES','商品行为空'],[333,'validate_checkout_addresses','校验所需地址']),{terminal:true});
  base('paymentChoice',2,'center',{caption:'按交易与渠道策略分流',kind:'decision'});
  node('transaction',3,'left','交易记录路径','paymentChoice','branch','先写入待提交订单','结算已获足额授权、仅存在交易记录、渠道允许未付建单，或零元交易路径符合条件时走此分支。建单在库存预检前已开始，失败时需要回滚。',
    done([1771,'if (','四类分流条件'],[1777,'complete_checkout_with_transaction','交易记录路径'],[1632,'transaction.atomic','进入建单事务'],[1483,'Order.objects.create','写入待提交订单'],[1508,'_create_order_lines','创建订单行时准备预检']),{path:'transaction'});
  node('payment',3,'right','支付对象路径','paymentChoice','branch','先准备结算数据','未满足交易记录路径条件时，通过支付对象结算。先准备订单数据并预检，只有后续支付状态允许时才创建订单。',
    done([1790,'complete_checkout_with_payment','支付对象路径'],[1899,'complete_checkout_pre_payment_part','准备订单数据'],[708,'_create_lines_for_order','准备商品行时预检']),{path:'payment'});
  node('precheck',4,'left','预检可用库存','checkoutTotal','decision','价格汇总前','在订单行准备阶段，区分跟踪库存的商品与预购商品。当前可用量通过检查，仍需在后续分配时锁定库存并重算。',
    [ref('done',622,'check_stock_and_preorder_quantity_bulk','批量预检'),ref('avail',172,'if stock_variants','选择普通库存分支'),ref('avail',186,'if preorder_variants','预购额度另查'),ref('avail',335,'quantity > available_quantity','比较需求和可用量')]);
  node('earlyShort',4,'right','预检库存不足','checkoutTotal','error','未调用分配服务','没有库存行或预检可用量低于请求量，直接抛出 InsufficientStock。此时没有待写入的 Allocation。交易记录路径回滚未提交的订单，支付对象路径在准备阶段终止。',
    [ref('avail',329,'if not stocks','没有候选库存'),ref('avail',339,'available_quantity=available_quantity','保留预检所得可用量'),ref('avail',344,'raise InsufficientStock','预检失败'),...done([1047,'except InsufficientStock','支付准备捕获'],[1698,'except InsufficientStock','交易建单捕获'])],{sample:'shortage'});
  node('preorderCheck',5,'left','检查预购额度','checkoutTotal','decision','按渠道与全局上限','有预购行时，检查渠道和全局的可用预购量。普通库存行足够并不能保证预购额度足够。没有预购行则直接继续。',
    [ref('productModels',372,'preorder API was removed','已有预购标记的兼容处理'),...cited('avail',[186,'if preorder_variants','判断有无预购商品'],[187,'check_preorder_threshold_bulk','检查预购额度'],[512,'quantity > available_channel_quantity','比较渠道额度'],[529,'quantity > global_availability','比较全局额度'])]);
  node('earlyQuota',5,'right','预购预检超限','checkoutTotal','error','预购额度不足','预购量超过可用的渠道或全局上限。抛出 InsufficientStock 时携带对应的剩余额度，尚未进入常规库存分配。',
    cited('avail',[516,'available_quantity=available_channel_quantity','渠道剩余额度'],[533,'available_quantity=global_availability','全局剩余额度'],[538,'raise InsufficientStock','预购预检失败']));
  node('precheckError',6,'right','返回预检错误','checkoutTotal','error','INSUFFICIENT_STOCK','普通库存预检和预购预检的异常都在建单前段映射为接口校验错误。两类预检失败均未调用分配服务。可对照普通库存不足、渠道预购超限和全局预购超限三种请求。',
    [...done([1048,'prepare_insufficient','支付准备错误转换'],[1848,'prepare_insufficient','交易路径错误转换']),ref('errors',16,'exc.code.value','向接口保留错误码')],{terminal:true});
  base('checkoutTotal',6,'left',{caption:'含税运费与商品合计'});
  node('payPhase',7,'left','处理支付','paymentChoice','branch','临时预留与网关','准备好数据后建立临时预留。存在适用的支付时调用支付网关，随后重新检查支付状态和结算单。',
    done([1909,'_reserve_stocks','临时预留'],[1932,'_process_payment','调用支付插件'],[1948,'if not payment.is_active','再次检查支付是否有效'],[1981,'complete_checkout_post_payment_part','支付后处理']),{path:'payment'});
  node('inactive',7,'right','支付已失效','paymentChoice','error','INACTIVE_PAYMENT','网关处理后刷新支付记录，若支付已停用，调用结算失败处理并抛出校验错误。是否完成资金补偿需要单独核对。',
    done([1947,'refresh_from_db','重新读取支付'],[1948,'if not payment.is_active','检查有效性'],[1949,'_complete_checkout_fail_handler','处理失败'],[1958,'INACTIVE_PAYMENT','支付失效错误码']),{terminal:true,path:'payment'});
  node('payRefresh',8,'left','复查结算单','paymentChoice','decision','付款后重新读取','完成支付处理或无需调用网关后，再次按令牌核对结算单和当前商品行。并发请求可能已处理完同一结算单。',
    done([1961,'transaction_with_commit_on_errors','进入支付后处理'],[1963,'select_for_update','重读当前结算单'],[1967,'if not checkout','是否已经消失'],[1973,'fetch_checkout_lines','重读商品行']),{path:'payment'});
  node('concurrent',8,'right','按令牌查订单','paymentChoice','result','结算单已消失','付款前重读或支付后复查时，结算单可能已经消失。直接返回通过令牌查到的订单和无需确认的标记。这里的查找可能没有结果。不会再次执行后面的库存分配。',
    done([1927,'if not checkout','付款前重读为空'],[1929,'return order','付款前提前返回'],[1968,'get_by_checkout_token','付款后按令牌查找'],[1969,'return order','付款后提前返回']),{terminal:true,path:'payment'});
  node('payAction',9,'left','检查确认要求','paymentChoice','decision','读取网关结果','检查支付记录和网关交易。只有需要额外确认时才携带确认数据返回。',
    done([1172,'action_required = False','默认无需确认'],[1175,'if payment and txn','检查支付和网关交易'],[1179,'txn.action_required','读取确认要求']),{path:'payment'});
  node('refundCheck',10,'left','检查退款状态','paymentChoice','decision','是否正在退款','检查是否存在成功登记的 REFUND_ONGOING 交易。没有支付对象时此条件为假。',
    done([1191,'_is_refund_ongoing','建单前判断'],[1235,'def _is_refund_ongoing','退款判定函数'],[1239,'REFUND_ONGOING','筛选成功登记的退款交易']),{path:'payment'});
  node('refundPending',10,'right','退款处理中','paymentChoice','wait','暂停建单','无需额外支付动作，但正在退款。本次跳过建单，order 仍为空，confirmationNeeded 为假。后续如何恢复需继续检查调用方。',
    [...done([1190,'order = None','初始值为空'],[1191,'if not action_required','退款时跳过创建'],[1232,'return order','返回状态']),ref('submit',380,'if order else None','没有订单就返回空值')],{terminal:true,path:'payment'});
  node('readyOrder',11,'left','准备分配商品行','allocate','step','订单行已就绪','两条路径都在准备好订单行之后调用仓储服务。交易记录路径沿用刚创建的订单，支付对象路径在确认无需后续支付动作且退款未进行时才进入建单。',
    done([1191,'if not action_required','支付对象的建单条件'],[1193,'_create_order','支付后建单'],[1544,'_handle_allocations','交易记录路径交给分配服务'],[847,'allocate_stocks','支付对象路径调用分配']));
  node('waitAction',9,'right','等待支付确认','paymentChoice','wait','confirmationNeeded','支付网关返回 action_required 时，本次请求不建单，返回后续确认信息。客户端如何完成确认需另行核对。',
    [...done([1179,'txn.action_required','检查支付动作'],[1191,'if not action_required','额外确认时跳过建单'],[1232,'return order','返回支付动作']),ref('submit',381,'confirmation_needed','转成接口字段')],{terminal:true,path:'payment'});
  base('allocate',12,'left',{caption:'仓储服务 · 按仓分配',owner:'allocate',refs:stockOperations.allocate.refs.slice(0,4)});
  node('short',12,'right','库存不足','allocate','error','InsufficientStock','加锁后逐个仓库试算，仍无法满足本行请求量。_create_allocations 返回不足明细和空分配列表。allocate_stocks 收集各行缺额后抛出 InsufficientStock，写入步骤被跳过。',
    [...wh([326,'for stock_data in stocks','逐仓尝试'],[331,'min(','只分配所需与可用的较小值'],[347,'if not quantity_allocated','未能分足'],[352,'available_quantity=0','分配失败的明细写入 0'],[355,'return insufficient_stock, []','返回不足清单与空列表'],[198,'raise InsufficientStock','由外层服务抛出异常']),ref('exc',50,'INSUFFICIENT_STOCK','异常携带结算错误码')],{owner:'allocate',sample:'race'});
  node('writeAllocation',13,'left','写入库存分配','allocate','step','增加已分配量','所有需跟踪的行都分足后才批量创建 Allocation。Stock.quantity_allocated 增加，Stock.quantity 保持原值。最后还需完成其他建单操作。',
    wh([345,'return insufficient_stock, allocations','本行分足'],[201,'bulk_create','写入分配记录'],[211,'quantity_allocated =','累加已分配量'],[213,'bulk_update','批量更新 Stock']),{owner:'allocate',sample:'success'});
  node('preorderAllocate',14,'left','分配预购额度','allocate','decision','allocate_preorders','两条建单路径都在常规库存分配之后调用预购服务。无预购行则立即返回。存在预购时锁定对应规格的渠道配置，按渠道及全局额度重新计算。',
    [...done([859,'allocate_preorders','支付对象路径调用'],[1314,'allocate_preorders','交易路径调用']),...wh([811,'def allocate_preorders','仓储服务的预购入口'],[819,'if not order_lines_info','没有预购行提前返回'],[826,'select_for_update','锁定规格渠道配置'],[892,'_create_preorder_allocation','逐行检查预购量'])]);
  node('quotaShort',14,'right','预购分配超限','allocate','error','InsufficientStock','预购辅助函数返回空记录和缺额明细，仓储服务汇总后抛出异常。混合订单实测中，普通分配已写入。预购失败后建单事务或保存点将其一并撤销。',
    wh([941,'quantity > channel_availability','渠道限额不足'],[942,'return None, InsufficientStockData','返回渠道缺额'],[954,'quantity > global_availability','全局余量不足'],[955,'return None, InsufficientStockData','返回全局缺额'],[906,'raise InsufficientStock','分配服务抛出异常']));
  node('writePreorder',15,'left','写入预购分配','allocate','step','PreorderAllocation','所有预购商品都能满足数量要求时，批量写入预购分配。该记录独立于普通库存分配。',
    wh([959,'return (','成功返回预购记录'],[960,'PreorderAllocation(','构造分配'],[909,'PreorderAllocation.objects.bulk_create','批量保存']));
  node('handleShort',15,'right','撤销未完成建单','allocate','error','按支付路径清理','分配保存点回滚。交易记录路径回滚外层建单事务。支付对象路径撤销建单保存点，外层仍能提交失败处理，可能请求退款或撤销支付。不可假定所有预留已被清空。',
    done([1698,'except InsufficientStock','交易路径捕获'],[1208,'except InsufficientStock','支付路径捕获'],[1209,'_complete_checkout_fail_handler','处理建单失败'],[2059,'if voucher','按需归还优惠券用量'],[2072,'payment_refund_or_void','有支付则发出补偿请求']),{sample:'race'});
  base('orderResult',16,'left',{terminal:true,kind:'result',caption:'返回新订单'});
  node('stockError',16,'right','返回库存错误','allocate','error','INSUFFICIENT_STOCK','两种失败都被转成 ValidationError。GraphQL 返回 errors，order 为空。错误码相同，必须看调用阶段和写入情况才能区分原因。',
    [...done([1848,'prepare_insufficient','交易记录路径包装错误'],[1216,'prepare_insufficient','支付后分配失败']),ref('errors',14,'return ValidationError','创建校验错误'),ref('errors',16,'exc.code.value','保留库存错误码'),ref('errors',17,'variants','携带受影响的规格标识')],{terminal:true});
  edge('submit','already','已建单','结算单读取失败，按令牌找到可用订单','branch');
  edge('submit','invalid','查找失败','没有可复用的订单，或已有订单渠道已停用','failure');
  edge('submit','checkoutCheck','找到结算单','正常读取 Checkout');
  edge('checkoutCheck','invalid','未通过','邮箱、空结算单、可售商品或地址校验失败','failure');
  edge('checkoutCheck','paymentChoice','校验通过','允许结算');
  edge('paymentChoice','transaction','交易记录','足额授权、允许未付下单等条件至少满足一项','branch');
  edge('paymentChoice','payment','支付对象','未进入交易记录路径','branch');
  edge('transaction','precheck','建单中','准备订单行时执行库存预检');
  edge('payment','precheck','准备中','支付前检查商品行和库存','join');
  edge('precheck','earlyShort','量不足','无库存行或 quantity > available_quantity','failure');
  edge('earlyShort','precheckError','预检失败','InsufficientStock → ValidationError，未执行 allocate_stocks','failure','outerRight');
  edge('precheck','preorderCheck','继续','没有需要常规预检的商品，或其可用量足够');
  edge('preorderCheck','earlyQuota','超限','预购量大于渠道或全局余量','failure');
  edge('earlyQuota','precheckError','抛出异常','预购预检抛出 InsufficientStock','failure');
  edge('preorderCheck','checkoutTotal','预检通过','无预购商品或额度足够');
  edge('checkoutTotal','payPhase','支付对象','走支付对象路径，可能需要调用网关','branch','','payment');
  edge('checkoutTotal','readyOrder','交易记录','交易记录路径直接进入分配准备','main','outerLeft','transaction');
  edge('payPhase','inactive','已失效','网关返回后 payment.is_active 为假','failure');
  edge('payPhase','concurrent','重读为空','调用网关前已找不到结算单，按令牌查订单','branch');
  edge('payPhase','payRefresh','继续','没有适用支付对象，或支付处理后仍有效');
  edge('payRefresh','concurrent','已消失','支付后重读结算单为空','branch');
  edge('payRefresh','payAction','仍存在','读取最新行并调用支付后处理函数');
  edge('payAction','waitAction','需确认','txn.action_required 为真','branch');
  edge('payAction','refundCheck','无需确认','action_required 为假');
  edge('refundCheck','refundPending','退款中','_is_refund_ongoing(payment) 返回 True','branch');
  edge('refundCheck','readyOrder','可建单','无需额外动作，且没有正在进行的退款','join');
  edge('readyOrder','allocate','提交分配','调用 warehouse.management.allocate_stocks');
  edge('allocate','short','未分足','不足清单非空 → raise InsufficientStock(insufficient_stock)','failure');
  edge('allocate','writeAllocation','已分足','有需跟踪的行，所有行分足，缺额清单为空','success');
  edge('allocate','preorderAllocate','无需分配','没有需要常规库存分配的订单行，提前 return。继续判断预购。','skip','outerLeft');
  edge('short','handleShort','异常上抛','分配保存点回滚，异常交给建单调用方','failure','outerRight');
  edge('handleShort','stockError','映射错误','prepare_insufficient_stock_checkout_validation_error(exc)','failure');
  edge('writeAllocation','preorderAllocate','继续','普通分配完成，接着检查预购行');
  edge('preorderAllocate','quotaShort','超限','预购缺额清单非空 → raise InsufficientStock','failure');
  edge('quotaShort','handleShort','异常上抛','预购保存点回滚，由建单调用方处理失败','failure');
  edge('preorderAllocate','orderResult','无预购','无预购行，且后续建单操作成功','skip','outerLeft');
  edge('preorderAllocate','writePreorder','可分配','所有预购行都满足限额要求','success');
  edge('writePreorder','orderResult','完成建单','后续检查和写入均成功才返回订单','success');
  const routes=[['transaction','交易记录'],['payment','支付对象']];
  const start=path=>'submit checkoutCheck paymentChoice '+path+' precheck ';
  const prepare=path=>start(path)+'preorderCheck checkoutTotal ';
  const allocate=path=>prepare(path)+(path==='payment'?'payPhase payRefresh payAction refundCheck ':'')+'readyOrder allocate ';
  const measured=(path,branch,family,title,walk,focus)=>{
    const id=path+'-'+branch;
    scenario(id,title,walk,{path,branch,family,focus,proof:id});
  };
  for(const [path,title] of routes){
    for(const [branch,label,walk,focus] of [
      ['success','成功分配',allocate(path)+'writeAllocation preorderAllocate orderResult','writeAllocation'],
      ['shortage','预检库存不足',start(path)+'earlyShort precheckError','earlyShort'],
      ['race','分配时库存不足',allocate(path)+'short handleShort stockError','short']
    ])measured(path,branch,'stock',title+' · '+label,walk,focus);
  }
  for(const [branch,label,tail] of [
    ['inactive','网关返回后支付失效','inactive'],
    ['confirm','等待支付确认','payRefresh payAction waitAction'],
    ['refunding','退款处理中','payRefresh payAction refundCheck refundPending'],
    ['missing-before','网关调用前结算单消失','concurrent'],
    ['missing-after','网关返回后结算单消失','payRefresh concurrent']
  ])measured('payment',branch,'payment',label,prepare('payment')+'payPhase '+tail,tail.split(' ').at(-1));

  measured('transaction','preorder','preorder','仅预购 · 跳过普通分配',
    allocate('transaction')+'preorderAllocate writePreorder orderResult','writePreorder');
  for(const [branch,label] of [['channel-limit','渠道'],['global-limit','全局']]){
    measured('transaction',branch,'preorder','预检 · '+label+'额度不足',
      start('transaction')+'preorderCheck earlyQuota precheckError','earlyQuota');
  }
  for(const [path,title] of routes){
    const mixed=allocate(path)+'writeAllocation preorderAllocate ';
    measured(path,'mixed','preorder',title+' · 混合订单成功',mixed+'writePreorder orderResult','writePreorder');
    measured(path,'quota-race','preorder',title+' · 预购分配超限',mixed+'quotaShort handleShort stockError','quotaShort');
  }
  // These requests finish before the transaction/payment split.
  for(const [branch,title,walk] of [
    ['retry','再次提交 · 返回原订单','submit already'],
    ['channel','已有订单 · 渠道停用','submit invalid'],
    ['missing','找不到结算单和订单','submit invalid'],
    ['empty','结算单没有商品行','submit checkoutCheck invalid']
  ]){
    const id='entry-'+branch;
    scenario(id,title,walk,{branch,family:'entry',focus:walk.split(' ').at(-1),proof:id});
  }
  return finish();
}
