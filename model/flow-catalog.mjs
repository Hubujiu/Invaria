import {project} from './saleor.mjs';
import {builder,checkoutFlow,cited,ref,stockOperations} from './flows.mjs';

// A side node is a real target. Whether it rejoins, ends this request,
// starts another task or repeats is a separate, explicit edge choice.
const catalog={
  publish:{
    productInput:['资料有效','clean_input 接受输入'],
    channelCheck:['允许发布','分类和渠道设置符合要求'],
    sides:[
      ['productInput','badInput','无效','字段校验拒绝输入','资料校验失败','error','REQUIRED / INVALID','例如省略商品名称，或名称超过字段上限。请求失败时不会继续保存商品。',[{file:project.steps.productInput.file,line:145,match:'def clean_input',label:'商品输入清洗入口'}, {file:'saleor/product/models.py',line:187,match:'name = models.CharField',label:'名称的长度上限'}]],
      ['channelCheck','category','缺分类','无分类且要求上架或开放购买','无法发布商品','error','缺少商品分类','拒绝更新渠道并指出受影响的渠道。第一次请求中已保存的商品不会因此一起撤销。',
        cited('channels',[221,'if is_published','检查发布或开放购买'],[229,'PRODUCT_WITHOUT_CATEGORY','返回分类错误码'],[386,'raise ValidationError','拒绝本次请求'])]
    ]
  },
  cart:{
    lock:['重新读取','锁内找到结算单'],
    rematch:['唯一匹配','未指定行且未强制新建，锁内存在唯一匹配'],
    sides:[
      ['lock','missing','已消失','重新加锁读取时找不到结算单','终止加购','error','NOT_FOUND','锁定时结算单已被删除。内部异常 NonExistingCheckout 由接口层转成 id 字段的 NOT_FOUND。',
        [ref('cart',217,'raise NonExistingCheckout','加锁失败时抛错'),ref('add',140,'except NonExistingCheckout','接口捕获'),ref('add',146,'NOT_FOUND','返回结算单未找到')]],
      ['rematch','keep','不改写','明确指定行、强制新建，或无法唯一匹配','保留原请求','branch','不补写商品行 ID','明确指向某行时沿用原行号。没有行号且无法唯一匹配时走创建逻辑。',cited('cart',[322,'line_data.force_new_line','检查请求意图'],[327,'len(matching_lines) == 1','仅一个匹配才补行号'],[259,'_append_line_to_create','创建新行']),'persist','按原行号']
    ]
  },
  coupon:{
    couponInput:['继续使用','未触发旧版售卖校验错误'],
    sides:[['couponInput','unavailable','不可售','含不可售规格且启用旧版错误处理','拒绝使用优惠码','error','商品不可售','返回 UNAVAILABLE_VARIANT_IN_CHANNEL，停止本次优惠码应用。',
      cited('coupon',[85,'use_legacy_error_flow','仅旧版错误处理分支'],[95,'UNAVAILABLE_VARIANT_IN_CHANNEL','规格不可售错误码'])]]
  },
  fulfill:{
    fulfillCheck:['通过','数量和支付状态满足履约规则'],
    package:['写入成功','履约行写入成功'],
    fulfillStatus:['自动批准','auto_approved 为真'],
    sides:[
      ['fulfillCheck','blocked','不通过','数量非正或未付款且渠道拒绝履约','拒绝履约','error','数量或付款错误','输入检查失败，尚未进入写入阶段。',cited('fulfill',[185,'ZERO_QUANTITY','数量必须大于零'],[200,'CANNOT_FULFILL_UNPAID_ORDER','未付款的履约限制'])],
      ['package','fulfillShort','缺货','实际扣库时抛出 InsufficientStock','无法完成扣库','error','返回库存错误','自动审批时可能因可用库存不足而抛错。捕获异常后在 stocks 字段返回具体错误。',[ref('wh',700,'raise InsufficientStock','扣库前检查失败'),ref('fulfill',297,'raise ValidationError','转为接口库存错误')]],
      ['fulfillStatus','approval','需审批','auto_approved 为假','等待人工批准','wait','暂不扣减库存','先创建待审批履约单。此时不会立即扣减实物库存。',cited('orders',[1316,'should_decrease_stock=auto_approved','只有自动审批才立即扣库'],[1339,'order_awaits_fulfillment_approval','等待审批'])],
      ['fulfillStatus','approved','已批准','自动审批且履约写入完成','完成自动履约','result','更新履约状态','通知订单履约完成。',cited('orders',[1326,'if auto_approved','自动批准'],[1327,'order_fulfilled','履约完成']),null,null,'below']
    ]
  },
  cancel:{
    canCancel:['可取消','order.can_cancel() 为真'],
    sides:[['canCancel','reject','不可取消','order 不存在或 order.can_cancel() 为假','拒绝取消','error','CANNOT_CANCEL_ORDER','返回订单状态错误，跳过释放分配和取消写入。',cited('cancel',[22,'not order.can_cancel','判断可否取消'],[27,'CANNOT_CANCEL_ORDER','错误码'])]]
  },
  refund:{
    refundInput:['请求有效','退款金额和商品行检查通过'],refundCheck:['允许退款','payment.can_refund() 为真'],
    refundEvent:['已确认','transaction.kind == TransactionKind.REFUND'],
    sides:[
      ['refundInput','gift','含礼品卡','order_has_gift_card_lines(order) 为真','不支持此退款','error','CANNOT_REFUND','带礼品卡行的订单不可走此接口。',cited('refund',[40,'order_has_gift_card_lines','检查礼品卡商品行'],[45,'CANNOT_REFUND','拒绝该订单'])],
      ['refundCheck','cannotRefund','不允许','payment.can_refund() 为假','拒绝付款退款','error','CANNOT_REFUND','支付不符合退款条件，不会请求网关。',cited('refund',[27,'not payment.can_refund','判断付款可退状态'],[32,'CANNOT_REFUND','拒绝付款退款'])],
      ['refundEvent','later','未确认','transaction.kind 不等于 REFUND','等待异步通知','wait','跳过即时退款事件','当前调用不会立即发送 order_refunded。仍会写入退款履约明细，异步确认是否送达需另查。',
        cited('refund',[103,'TransactionKind.REFUND','识别同步成功的退款'],[105,'order_refunded','仅在确认分支发送事件'],[114,'order.fulfillments.create','两条路径继续记录退款']),'refundSave','继续记录']
    ]
  },
  promotion:{
    promoEvent:['继续处理','通知处理后标记促销规则，后台清理独立执行'],
    sides:[['promoEvent','clearVariants','有结束','ending_promotions 非空','异步清理规格','task','提交清理任务','有结束的促销时投递清理任务。投递后当前调用继续标记规则，不等待清理完成。',cited('promo',[97,'if ending_promotions','存在到期活动'],[98,'clear_promotion_rule_variants_task.delay','异步投递清理任务'],[100,'mark_catalogue','继续标记规则'])]]
  },
  prices:{
    priceBatch:['有待处理项','products_ids 非空'],
    priceEvent:['继续调度','本批商品计算、通知和清理标记完成'],
    sides:[
      ['priceBatch','empty','无数据','没有需要刷新的商品编号','结束本轮刷新','result','不再投递任务','本轮没有待处理商品，任务结束。',cited('prices',[262,'if products_ids','只有非空批次才继续'],[280,'recalculate_discounted_price_for_products_task.delay','调度位于非空分支内部'])],
      ['priceEvent','nextBatch','本批完成','清除这一批渠道记录的待刷新标记','投递下一批','task','Celery · delay()','投递新的异步任务，从选取批次重新开始。每次执行都会重新查库，空批次退出。各批次分开提交。',
        cited('prices',[270,'transaction.atomic','本批清除标记的原子块'],[278,'discounted_price_dirty=False','清除本批待刷新标记'],[280,'recalculate_discounted_price_for_products_task.delay','异步调用同一任务']),'priceBatch','重新取批','below']
    ]
  },
  reprice:{
    pluginLines:['规格有效','当前订单行具有关联规格'],
    pluginSubtotal:['行已处理完','不再有待处理的订单行'],
    sides:[
      ['pluginLines','noVariant','无规格','not variant','跳过该行','branch','continue','当前商品行缺少规格时不调用计价插件。循环继续，若已结束则计算运费。',cited('totals',[494,'for line in lines','遍历商品行'],[496,'if not variant','规格为空'],[497,'continue','跳过本行'])],
      ['pluginSubtotal','nextLine','还有行','for 循环仍有下一行','继续处理下一行','branch','循环迭代','处理下一行时重新判断是否存在商品规格。',cited('totals',[494,'for line in lines','进入下一次迭代'],[536,'undiscounted_subtotal +=','累加本行后继续循环']),'pluginLines','下一行']
    ]
  }
};
function draftSpec(check){
  const result=check?'checkAnswer':'draftSave';
  return {
    ...(check?{checkDraft:['仍是草稿','order.status == DRAFT']}:{draftInput:['草稿有效','仍为草稿且税费检查通过']}),
    validateLines:['常规库存','普通跟踪库存商品，按仓库核算可用量'],
    stock:['可用量足够','通过当前库存检查且其余校验也通过'],
    draftAllocate:['完成分配','库存和预购额度均通过'],
    sides:[
      check?['checkDraft','skip','非草稿','订单状态不是 DRAFT','直接返回可完成','result','canFinalize = true','跳过草稿校验，直接返回真。',cited('orderTypes',[2610,'OrderStatus.DRAFT','按订单状态选择'],[2634,'return True','非草稿直接返回'])]:
        ['draftInput','notDraft','非草稿','not order.is_draft()','拒绝重复转单','error','INVALID','已转单的订单不能再次通过草稿转单接口提交。',cited('draft',[88,'if not order.is_draft','必须仍是草稿'],[92,'INVALID','返回状态错误'])],
      ['validateLines','preorder','属预购','variant.is_preorder_active()','检查预购上限','branch','不汇总普通库存','对当前预购行检查预购额度。其他行仍按各自规则校验。',cited('avail',[78,'is_preorder_active','识别预购商品'],[79,'check_preorder_threshold_in_orders','检查预购上限']),result,'额度通过','skipRow'],
      ['stock','low','量不足','quantity > available_quantity 或预购额度不足','库存不足','error',check?'canFinalize = false':'返回商品行错误',check?'校验拒绝时 canFinalize 返回假，未执行写入。':'将库存异常转成商品行错误，停止转单。',
        [ref('avail',138,'raise InsufficientStock','数量不足抛出异常'),ref('valid',202,'except InsufficientStock','翻译为商品行错误'),check?ref('orderTypes',2629,'.catch','校验失败返回假'):ref('draft',168,'validate_draft_order','转单前校验')]],
      ...(!check?[['draftAllocate','race','未分足','实际分配时抛出 InsufficientStock','分配失败并回滚','error','停止本次转单','预检后库存或预购额度仍可变化。实际分配失败向外抛出校验错误，回滚本次转单写入。',cited('draft',[235,'with traced_atomic_transaction','逐行分配的保存点'],[236,'allocate_stocks','调用仓库分配'],[254,'except InsufficientStock','捕获缺货异常'],[256,'raise ValidationError','回滚本次转单'])]]:[])
    ]
  };
}
function standardGraph(c){
  const {base,node,edge,scenario,finish}=builder(c.id);
  const cfg=catalog[c.id]||draftSpec(c.id==='draftCheck');
  c.steps.forEach((id,i)=>{
    const next=c.steps[i+1],added=cfg.sides.some(v=>v[0]===id);
    const extra={terminal:!next&&!added};
    if(['package','draftAllocate'].includes(id))extra.owner=id==='package'?'fulfill':'allocate';
    if(id==='pluginLines')extra.caption='逐行检查规格并计价';
    if(id==='fulfillStatus')extra.caption='按照审批配置分流';
    if(id==='checkAnswer')extra.caption='可完成转单';
    if(id==='refundEvent')extra.caption='核对网关交易类型';
    base(id,i,'left',extra);
    if(next)edge(id,next,...(cfg[id]||['继续','完成上一步处理']));
  });
  for(const [from,id,guard,signal,title,kind,caption,summary,refs,to,join,layout] of cfg.sides){
    const below=layout==='below',back=to&&c.steps.indexOf(to)<c.steps.indexOf(from);
    const more=c.id==='reprice'&&id==='noVariant';
    node(id,c.steps.indexOf(from)+(below?1:0),below?'left':'right',title,from,kind,caption,summary,refs,{terminal:!to&&!more});
    edge(from,id,guard,signal,kind==='error'?'failure':kind==='result'?'success':kind==='task'?'event':'branch');
    if(to)edge(id,to,join,summary,back?'loop':'join',back?'outerLeft':layout==='skipRow'?'detour':'');
  }
  if(c.id==='reprice'){
    edge('noVariant','nextLine','还有行','循环未结束','branch');
    edge('noVariant','shipping','行已耗尽','已跳过最后一行，退出循环','join','detour');
  }
  if(c.id==='draft'||c.id==='draftCheck')edge('preorder','low','超过上限','预购额度校验失败','failure');
  if(c.id==='prices'){
    const round=c.steps.join(' ')+' nextBatch ';
    scenario('two-batches','示意 · 处理两批后退出',round+round+'priceBatch empty',{illustration:true,focus:'nextBatch'});
  }
  return finish();
}
export const businessFlows=Object.fromEntries(project.chains.map(c=>[c.id,c.id==='checkout'?checkoutFlow():standardGraph(c)]));
export {stockOperations};
