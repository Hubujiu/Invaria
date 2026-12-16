// Business vocabulary is authored, not inferred from import paths. Each step
// has a revision-specific citation. Changes to that citation fail the build.
const files={
  product:'graphql/product/mutations/product/product_create',
  channels:'graphql/product/mutations/channels',
  add:'graphql/checkout/mutations/checkout_lines_add',
  addData:'graphql/checkout/mutations/utils',
  cart:'checkout/utils', coupon:'graphql/checkout/mutations/checkout_add_promo_code',
  submit:'graphql/checkout/mutations/checkout_complete', complete:'checkout/complete_checkout',
  draft:'graphql/order/mutations/draft_order_complete', orderTypes:'graphql/order/types',
  validation:'graphql/order/utils', warehouse:'warehouse/availability', allocation:'warehouse/management',
  order:'order/actions', staff:'order/notifications', totals:'order/calculations',
  cancel:'graphql/order/mutations/order_cancel', fulfill:'graphql/order/mutations/order_fulfill',
  refund:'graphql/order/mutations/order_refund', promo:'discount/tasks', price:'product/utils/variant_prices',
  jobs:'product/tasks'
};
const source=key=>'saleor/'+files[key]+'.py';
const step=(label,key,line,match,input,output,extra={})=>({
  label,file:source(key),module:files[key].split('/')[0],line,match,input,output,...extra
});
const exit=(id,guard,target,mode='exit')=>({id,guard,target,mode});
const chain=(id,title,icon,actor,summary,steps,next=[])=>({id,title,icon,actor,summary,steps:steps.split(' '),next});
export const project={
  id:'saleor',name:'Saleor',pin:'b53cd6818e1bfa31037f27285a248bd89aa1dd06',
  chains:[
    chain('publish','发布商品','package','商家','创建商品资料，设置销售渠道与上架状态。','productInput productSave channelCheck channelPublish productEvent',['cart','promotion']),
    chain('cart','加入购物车','shopping-cart','顾客','把选中的商品和数量写入购物车，合并相同商品行。','cartInput group lock rematch persist cartEvent',['coupon','checkout']),
    chain('checkout','提交订单','shopping-bag','顾客','检查结算信息，选择支付路径，生成订单并分配库存。','submit checkoutCheck paymentChoice checkoutTotal allocate orderResult',['fulfill','cancel','refund','reprice']),
    chain('fulfill','发货履约','truck','商家','按仓库和商品行创建履约单，处理扣库与审批。','fulfillInput fulfillCheck fulfillLock package fulfillStatus',['refund']),
    chain('promotion','启停促销','tag','系统','识别到期或生效的促销，通知订阅方并标记待更新的规则。','promoScan variants promoEvent dirtyRules',['prices']),
    chain('prices','刷新折扣价','receipt','系统','找出需要更新的渠道，重算商品与规格的折扣价。','priceBatch priceScope priceCalc priceSave priceEvent',['publish']),
    chain('coupon','使用优惠码','badge-check','顾客','校验优惠码，更新结算与配送信息。','couponInput applyCode invalidate saveCoupon',['checkout']),
    chain('draftCheck','检查订单草稿','file-check-2','商家','查询草稿能否转单，返回可用性和错误原因。','checkDraft validateLines stock checkAnswer',['draft']),
    chain('draft','草稿转订单','clipboard-list','商家','验证草稿与库存，生成正式订单，按配置通知员工。','draftInput validateLines stock draftSave draftAllocate draftEvent notify',['fulfill','cancel']),
    chain('reprice','订单重新计价','receipt-text','系统','通过税费插件重新计算商品、运费和订单总额。','pluginLines pluginSubtotal shipping pluginTotal finalPrice',['refund']),
    chain('cancel','取消订单','undo-2','商家','检查订单能否取消，释放已分配的库存并记录状态。','cancelInput canCancel release cancelSave giftCards',['refund']),
    chain('refund','订单退款','wallet','商家','检查支付状态，向支付网关请求退款并记录结果。','refundInput refundCheck gateway refundEvent refundSave')
  ],
  steps:{
    productInput:step('填写商品资料','product',145,'def clean_input','商品类型、名称、属性','完成校验的商品字段'),
    productSave:step('保存商品与属性','product',178,'instance.save()','商品字段与属性值','商品编号',{effect:'写入商品记录和属性关联。'}),
    channelCheck:step('校验销售渠道','channels',363,'def perform_mutation','商品编号、渠道、发布时间','可更新的渠道配置',{condition:'上架或开放购买前需要有效的商品分类。',routes:[exit('category','商品缺少分类','返回发布错误')]}),
    channelPublish:step('设置上架状态','channels',253,'update_or_create','商品与渠道配置','渠道商品记录',{effect:'创建或更新渠道的可见性、上架时间与可售时间。'}),
    productEvent:step('通知商品更新','channels',360,'manager.product_updated','更新后的商品','商品更新事件',{mode:'event'}),
    cartInput:step('选择商品和数量','add',214,'def perform_mutation','购物车编号、商品规格、数量','待校验的加购请求'),
    group:step('匹配已有商品行','add',291,'group_lines_input_on_add','请求与当时的购物车快照','候选行编号与商品规格',{condition:'未指定商品行时，先用读到的购物车内容匹配。',exception:'读完到加锁之间，另一个请求仍可能写入。',extraSource:[['graphql/checkout/mutations/utils',328,'force_new_line=True']]}),
    lock:step('锁定购物车','cart',214,'checkout_qs_select_for_update','购物车标识','锁内最新的购物车与商品行',{effect:'锁定购物车并重读当前行，直到本次写入事务结束。',routes:[exit('missing','购物车已不存在','终止加购')]}),
    rematch:step('重新匹配商品行','cart',227,'_match_lines_data_to_locked_lines','请求与锁内最新商品行','补上唯一匹配的商品行编号',{condition:'未指定行、未要求强制新建，且同一规格恰好有一行。',exception:'指定行、强制新建或已有多行时保留原意。',extraSource:[['checkout/utils',309,'_match_lines_data_to_locked_lines']]}),
    persist:step('写入商品数量','cart',253,'line = lines_by_id.get','行编号、商品规格和数量','更新已有行或新建一行',{condition:'找到指定行则更新，否则按创建路径处理。',effect:'批量写入购物车，按配置预留库存。'}),
    cartEvent:step('刷新购物车','add',260,'invalidate_checkout','更新后的商品行','待重新计算的购物车',{effect:'使旧的结算结果失效，发送购物车更新事件。'}),
    couponInput:step('读取购物车','coupon',79,'get_checkout','购物车编号和优惠码','可用商品行及渠道',{routes:[exit('unavailable','含不可售商品','返回商品不可用')]}),
    applyCode:step('应用优惠码','coupon',103,'add_promo_code_to_checkout','结算信息、商品行、优惠码','优惠码关联的结算信息'),
    invalidate:step('标记重新计价','coupon',109,'invalidate_checkout','优惠与配送变化','待更新字段'),
    saveCoupon:step('保存并发送事件','coupon',116,'checkout.save','需要刷新的字段','更新后的购物车',{effect:'保存配送和价格失效标记，通知关联应用。'}),
    submit:step('读取结算单','submit',242,'def perform_mutation','结算单编号与请求信息','结算上下文',{routes:[exit('already','同一结算单已生成订单','返回已有订单')]}),
    checkoutCheck:step('校验邮箱与商品','submit',302,'validate_checkout_email','邮箱、渠道、商品规格','可结算的商品行',{routes:[exit('invalid','邮箱或商品不可用','返回校验错误')]}),
    paymentChoice:step('选择支付路径','complete',1771,'if (','交易记录、支付授权与渠道策略','交易路径或支付路径',{routes:[exit('transaction','已授权、允许未付下单等','通过交易记录完成结算','branch'),exit('payment','使用支付记录处理','进入支付处理分支','branch')],detail:'path'}),
    checkoutTotal:step('计算折前总额','complete',715,'get_taxed_undiscounted_price','商品折前金额、基础运费、税率','商品与运费的折前含税总额',{condition:'按记税方式计算运费，再汇总订单行。',extraSource:[['checkout/complete_checkout',1518,'get_taxed_undiscounted_price']]}),
    allocate:step('分配库存','complete',847,'allocate_stocks','订单行、仓库及预留信息','库存分配记录',{routes:[exit('short','库存不足','中止当前建单流程')],effect:'在订单创建事务内关联商品行和仓库。',extraSource:[['checkout/complete_checkout',1289,'def _handle_allocations_of_order_lines']]}),
    orderResult:step('返回下单结果','submit',380,'order=','处理结果与补充动作','订单或还需完成的支付动作',{exception:'需要额外支付操作时，调用方会收到后续动作。'}),
    checkDraft:step('查询能否转单','orderTypes',2608,'def resolve_can_finalize','草稿编号','待检查的订单行',{routes:[exit('skip','已非草稿','直接返回可完成')]}),
    draftInput:step('提交订单草稿','draft',168,'validate_draft_order','草稿、配送和渠道设置','草稿校验请求'),
    validateLines:step('校验订单行','validation',193,'check_stock_and_preorder_quantity','商品、数量、渠道','需要核对的库存请求',{routes:[exit('preorder','预购商品','改查预购上限','branch')]}),
    stock:step('汇总可用库存','warehouse',48,'available_quantity','各仓库存、已分配数量、预留策略','各仓可用数之和',{condition:'按仓库分别计算可用量，再对各仓求和。',routes:[exit('low','可用量低于请求量','报告库存不足')],extraSource:[['warehouse/availability',134,'_get_available_quantity']]}),
    checkAnswer:step('显示校验结果','orderTypes',2629,'.catch','草稿校验结果','可转单或不可转单',{extraSource:[['graphql/order/types',2886,'validate_draft_order']]}),
    draftSave:step('保存正式订单','draft',220,'order.save','通过校验的草稿','更新后的订单状态',{effect:'在事务内写入状态和关联字段。'}),
    draftAllocate:step('按仓分配库存','draft',236,'allocate_stocks','已验证的订单行','分配记录',{routes:[exit('race','实际分配失败','回滚变更')]}),
    draftEvent:step('发出建单事件','draft',277,'order_created','转换后的订单','订单创建回调',{timing:'在事务提交后执行。'}),
    notify:step('通知店铺员工','draft',287,'send_order_confirmation','订单信息与员工通知配置','向已配置的员工发送通知',{condition:'事务已提交，且有有效的员工收件人。',mode:'async',effect:'这次调用显式关闭顾客通知。',extraSource:[['order/notifications',428,'StaffNotificationRecipient']]}),
    fulfillInput:step('选取待发商品','fulfill',255,'get_node_or_error','订单编号和仓库分配方案','待操作的订单'),
    fulfillCheck:step('核对履约数量','fulfill',269,'clean_input','订单行、仓库和发货数量','通过校验的履约请求',{routes:[exit('blocked','数量不合法或不满足付款要求','返回履约错误')]}),
    fulfillLock:step('锁定待发订单行','order',1294,'order_lines_qs_select_for_update','待操作的订单行','锁内重新校验的数量'),
    package:step('创建履约单','order',1303,'Fulfillment.objects.create','仓库和行数量','履约单与商品明细',{effect:'自动审批时同步扣减库存。'}),
    fulfillStatus:step('更新履约状态','order',1327,'order_fulfilled','履约单与审批设置','已履约或待审批',{routes:[exit('approval','未开启自动审批','等待人工批准','branch')]}),
    cancelInput:step('读取待取消订单','cancel',51,'get_node_or_error','订单编号与操作人','订单及渠道权限'),
    canCancel:step('判断能否取消','cancel',53,'clean_order_cancel','订单当前状态','允许取消的订单',{routes:[exit('reject','不可取消','返回订单状态错误')]}),
    release:step('释放库存分配','order',437,'deallocate_stock_for_orders','订单编号','可重新分配的库存',{effect:'撤销该订单持有的分配。'}),
    cancelSave:step('记录取消状态','order',438,'OrderStatus.CANCELED','已释放的订单','已取消的订单',{effect:'保存状态并发出取消事件。'}),
    giftCards:step('停用关联礼品卡','cancel',66,'deactivate_order_gift_cards','已取消的订单','停用该订单签发的礼品卡'),
    refundInput:step('校验退款请求','refund',84,'clean_order_refund','订单与退款金额','可处理的订单',{routes:[exit('gift','含礼品卡商品行','拒绝该路径的退款')]}),
    refundCheck:step('检查支付状态','refund',89,'clean_refund_payment','最近的支付记录','允许退款的支付记录'),
    gateway:step('向网关申请退款','refund',95,'gateway.refund','退款金额、支付记录、渠道','网关返回的交易记录'),
    refundEvent:step('确认退款事件','refund',105,'order_refunded','交易类型','退款事件或等待异步更新',{routes:[exit('later','尚未确认退款','等待网关异步通知','async')]}),
    refundSave:step('保存退款明细','refund',115,'FulfillmentStatus.REFUNDED','退款金额与订单','退款履约记录'),
    promoScan:step('找出启停的促销','promo',59,'get_starting_promotions','生效时间、截止时间','本轮开始或结束的促销'),
    variants:step('匹配商品规格','promo',71,'fetch_promotion_variants','促销与适用规则','促销对应的商品规格集合'),
    promoEvent:step('通知促销启停','promo',75,'manager.promotion_started','促销与匹配的规格','开始、结束等事件',{effect:'向已配置的订阅方发送事件。'}),
    dirtyRules:step('标记待刷新规则','promo',100,'mark_catalogue','受影响的促销编号','需要重算的规则'),
    priceBatch:step('选取待更新商品','jobs',252,'ProductChannelListing','需要重算的渠道商品记录','本批商品与渠道记录编号'),
    priceScope:step('筛选待更新渠道','price',71,'product_channel_listings.filter','商品的所有渠道记录与筛选开关','仅选中被标记的渠道记录',{condition:'仅更新标记项时，使用筛选后的集合。'}),
    priceCalc:step('计算折扣价','price',89,'_get_discounted_variants_prices_for_promotions','渠道、规格价格与促销规则','变动的规格和商品价格'),
    priceSave:step('写入新价格','price',114,'_update_or_create_listings','已变化的价格和规则关系','保存后的商品与规格价格'),
    priceEvent:step('通知价格变化','jobs',269,'_send_variant_price_updated_webhooks','变化的价格','价格变化事件',{effect:'后续清除这一批记录的待刷新标记。',mode:'event'}),
    pluginLines:step('读取商品税费','totals',506,'calculate_order_line_total','商品行、插件与税费配置','订单行折前和折后金额'),
    pluginSubtotal:step('合计商品金额','totals',536,'undiscounted_subtotal +=','已计算的订单行','各行折前总额之和'),
    shipping:step('获取配送税率','totals',542,'shipping_tax_rate','订单及配送价格','运费与配送税率'),
    pluginTotal:step('合计折前金额','totals',548,'get_taxed_undiscounted_price','商品小计、基础运费、税率','包含运费税款的折前金额'),
    finalPrice:step('更新订单总计','totals',556,'calculate_order_total','重算后的商品行和配送费用','最新订单总额')
  }
};
// Optional source walks belong to exits, so expanding a side path never
// changes the identity or numbering of the main business steps.
project.walks={
  paymentChoice:{
    transaction:[
      ['按授权和渠道策略进入交易分支','complete',1777,'complete_checkout_with_transaction'],
      ['准备结算并校验交易条件','complete',1817,'_prepare_checkout_with_transactions'],
      ['从结算单创建订单','complete',1824,'create_order_from_checkout'],
      ['计算含税的折前运费','complete',1518,'get_taxed_undiscounted_price'],
      ['处理库存分配','complete',1544,'_handle_allocations_of_order_lines'],
      ['调用仓库分配','complete',1302,'allocate_stocks']
    ],
    payment:[
      ['进入支付对象处理路径','complete',1790,'complete_checkout_with_payment'],
      ['准备建单数据','complete',1040,'_prepare_order_data'],
      ['计算含税的折前运费','complete',715,'get_taxed_undiscounted_price'],
      ['存在待处理的支付时调用支付插件','complete',1932,'_process_payment'],
      ['支付处理后创建订单','complete',1193,'_create_order'],
      ['调用仓库分配','complete',847,'allocate_stocks']
    ]
  },
  stock:{
    low:[
      ['计算当前可用量','warehouse',134,'_get_available_quantity'],
      ['库存不足时抛出异常','warehouse',138,'raise InsufficientStock'],
      ['草稿校验收集库存错误','validation',202,'except InsufficientStock']
    ]
  },
  allocate:{short:[
    ['执行实际库存分配','allocation',91,'def allocate_stocks'],
    ['库存不足时抛出异常','allocation',198,'raise InsufficientStock']
  ]},
  submit:{already:[
    ['通过结算令牌查找订单','submit',273,'get_by_checkout_token'],
    ['返回已创建的订单','submit',288,'order=SyncWebhookControlContext']
  ]},
  refundEvent:{later:[
    ['检查网关返回的交易类型','refund',103,'TransactionKind.REFUND'],
    ['同步确认时才发送退款事件','refund',105,'order_refunded'],
    ['记录退款履约信息','refund',115,'FulfillmentStatus.REFUNDED']
  ]}
};
for(const [id,routes] of Object.entries(project.walks)){
  for(const [route,points] of Object.entries(routes)){
    if(!project.steps[id].routes.some(e=>e.id===route))throw new Error('Missing route '+route);
    for(const p of points)p[1]=source(p[1]);
  }
}

// This removed occurrence only exists on the parent of #20046.
project.steps.productIds={...step('查询商品编号','promo',192,'products.values_list','匹配的商品规格','未被调用方使用的商品编号列表',{performance:'立即执行一次商品查询并创建列表。'}),historical:'promotion'};

const patch=(key,find='',name='')=>({path:files[key]?source(key):key,find,name});
const semgrep='.semgrep/correctness/django/django-queryset-filter-without-assignment';
export const reviews=[
  {
    id:'cart',title:'并发加购时合并相同商品',focus:'rematch',primary:'cart',related:['race'],
    summary:'两个请求先后写入时，后一个请求会在锁内重新匹配，避免同一商品出现两行。',
    boundary:'只覆盖相同规格、允许合并的加购。指定行、强制新建和多行歧义保持原有处理方式。',
    evidence:'隔离执行',check:'对照 5 种商品行状态，只有“锁内已有唯一匹配”改由新建转为更新。',
    edits:{
      group:{
        before:{output:'候选行编号与商品规格，未传递强制新建标记'},
        after:{output:'候选行编号、商品规格与强制新建标记'},
        reason:'把调用方明确要求新建的意图带入锁内，防止误合并。',
        patches:[patch('addData','force_new_line=True','传递标记'),patch('addData','force_new_line: bool','数据结构')]
      },
      rematch:{
        before:null,reason:'读快照后，另一请求可能已经创建了同一规格的商品行。锁内再找一次，后续写入就能更新它。',
        beforeNote:'直接按旧快照决定新建或更新',afterNote:'先用锁内最新商品行补齐编号',
        probe:'cart',patches:[patch('cart','_match_lines_data_to_locked_lines(checkout_lines_data','插入调用'),patch('cart','len(matching_lines) == 1','匹配条件')]
      }
    }
  },
  {
    id:'stock',title:'修正多仓同量时的库存合计',focus:'stock',primary:'draft',
    summary:'两个仓库各有 2 件，旧查询只算出 2 件，导致申请 3 件的订单被误拒。',
    boundary:'验证覆盖无预留、无已分配库存的两仓场景。还有预留、并发分配时需要单独验证。',
    evidence:'SQL 实测',check:'在 SQLite 上执行原始 Django 聚合和判断，比较 2 个上游样例和 49 组库存组合。',
    edits:{stock:{
      before:{condition:'按库存数值去重后求和，再扣减已分配量。',output:'库存数值相同的仓库只计一次'},
      reason:'仓库不同，库存数相等也应分别计入。两条调用链共享这一判断。',
      probe:'stock',patches:[patch('warehouse','distinct=True','聚合查询')]
    }}
  },
  {
    id:'race',title:'先读后写可能生成重复商品行',focus:'persist',primary:'cart',related:['cart'],
    summary:'同一版本的两个请求都读到空车。即使写入串行执行，旧快照也可能使它们各建一行。',
    atParent:'cart',evidence:'TLA+ 反例',boundary:'模型只表示两个请求、同一规格、每次加两件、未指定行也未强制新建。未模拟网络、数据库隔离级别或多规格购物车。',
    check:'TLC 检查同一规格至多保留一行的约束。发现反例只增加了风险记录，没有提交代码。',
    paths:{cart:{before:['cartInput','group','lock','persist','cartEvent'],after:['cartInput','group','lock','persist','cartEvent']}},
    edits:{persist:{scenario:'cart',reason:'第二个请求持有旧的空车快照。写入时只依靠旧行编号判断，会再次创建商品行。'}}
  },
  {
    id:'tax',title:'把运费税额计入订单折前总额',focus:'checkoutTotal',primary:'checkout',
    summary:'结算建单和订单重新计价都需要按含税运费汇总。支付金额本身未在此处改写。',
    evidence:'源码推演',check:'对照两条建单路径和插件重新计价的补丁。金额仅为按公式推演的例子。',
    boundary:'示例假设未含税录入、基础运费与净运费一致，无运费折扣。未运行支付或税费插件。',
    edits:{
      checkoutTotal:{before:{condition:'直接加上未计算税款的基础运费。',output:'商品折前金额 + 基础运费'},
        reason:'两处创建订单的逻辑都换用含税的折前运费。',probe:'tax',
        patches:[patch('complete','_prepare_order_data','支付路径'),patch('complete','_create_order_from_checkout','交易路径')]},
      pluginSubtotal:{before:{condition:'仅在插件计算成功后累计插件返回的数值。',output:'插件返回的折前金额之和'},
        after:{condition:'在异常处理后累计订单行保存的折前金额。'},
        reason:'累计位置从插件调用内部移到异常处理以后，维持与订单行金额的对应关系。',
        patches:[patch('totals','line_total.undiscounted_price','原累计位置'),patch('totals','undiscounted_subtotal += line.undiscounted_total_price','新累计位置')]},
      pluginTotal:{before:{condition:'净运费与含税运费都使用基础运费。',output:'商品折前小计 + 基础运费'},
        after:{condition:'依照税率和计价方式计算含税运费。'},
        reason:'已有订单重新计价时，按与建单相同的口径汇总。',probe:'tax',patches:[patch('totals','+    undiscounted_shipping_price = get_taxed','计价公式')]}
    }
  },
  {
    id:'promotion',title:'移除促销启停时的多余查询',focus:'productIds',primary:'promotion',
    summary:'启停促销仍然匹配商品规格，随后直接发送事件，不再读取无人使用的商品编号。',
    evidence:'源码对照',check:'原调用只消费规格映射。补丁移除了求值商品编号列表的路径，未测量整体耗时。',
    boundary:'减少一次显式查询是源码可见的变化。实际收益取决于促销规模和数据库负载。',
    paths:{promotion:{before:['promoScan','variants','productIds','promoEvent','dirtyRules']}},
    edits:{
      productIds:{after:null,beforeNote:'立即查询商品编号',afterNote:'直接通知促销启停',reason:'调用方没有使用这个列表。删除查询后，只把按促销分组的规格传给下游。',
        patches:[patch('promo','products.values_list','删除查询'),patch('promo','promotion_id_to_variants, product_ids','调用方')]}
    }
  },
  {
    id:'notify',title:'草稿转单后按配置通知员工',focus:'notify',primary:'draft',
    summary:'建单事务提交后增加一条可选的员工通知分支，顾客不会收到这次通知。',
    evidence:'源码对照',check:'对照事务回调、通知函数与 GraphQL 声明。上游一并修改了相关用例，未在本机执行。',
    boundary:'是否真正送达取决于通知配置与订阅方。事务回滚时不执行提交回调。',
    edits:{notify:{before:null,beforeNote:'只保留原有建单回调',afterNote:'提交后可选发给员工',
      reason:'向有权限的员工发送新订单通知。触发时机在事务提交后，通知不是建单成功的前置条件。',
      patches:[patch('draft','lambda: send_order_confirmation','提交回调'),patch('staff','notify_customer','收件人'),patch('saleor/graphql/schema.graphql','NOTIFY_USER','接口声明')]}},
  },
  {
    id:'filter',title:'只重算标记为待更新的渠道',focus:'priceScope',primary:'prices',related:['lint'],
    summary:'渠道筛选返回了新集合。接住返回值后，未标记的渠道不再被一并处理。',
    evidence:'隔离执行',check:'提取原条件分支，在不改变原集合的替身上分别执行开启和关闭筛选两种输入。',
    boundary:'只执行原筛选分支，用不可变集合模拟 QuerySet 的返回约定。未运行完整价格任务。',
    support:{'CHANGELOG.md':'发布说明'},
    edits:{priceScope:{before:{condition:'调用筛选后继续使用原集合。',output:'包括未标记渠道在内的全部记录'},
      reason:'过滤不会原地修改查询集合。后续循环需要使用返回的新集合。',
      probe:'filter',patches:[patch('price','product_channel_listings.filter','筛选条件')]}}
  },
  {
    id:'lint',title:'为丢弃查询结果增加静态检查',focus:'priceScope',primary:'prices',related:['filter'],
    summary:'同类疏漏现在有一条 Semgrep 规则可查。业务流程和运行时输出保持原样。',
    evidence:'规则新增',check:'检查规则定义、正反样本和 pre-commit 配置。未执行 Semgrep，不代表已有 CI 门禁。',
    boundary:'规则按代码模式匹配，可能误报。这里按已知案例关联渠道筛选，实际适用范围还包括其他 Django 查询。',
    support:{'.gitignore':'工具缓存','.semgrepignore':'扫描排除项',[semgrep+'.py']:'规则正反样本'},
    edits:{priceScope:{policy:true, before:{rule:'未设置这个查询结果检查'},after:{rule:'丢弃 filter() 返回值时报告 WARNING'},
      reason:'把本次故障转为可复用的静态检查。覆盖范围、误报和忽略清单需要一并审查。',
      patches:[patch(semgrep+'.yaml','django-queryset-filter-without-assignment','规则定义'),patch('.pre-commit-config.yaml','','检查配置')]}}
  }
];

// Tests accompany the implementation. They are evidence candidates, never a
// claim that the upstream suite passed. No production paths are auto-excluded.
export function enrichReviews(bundle) {
  if(bundle.pin!==project.pin)throw new Error('Git evidence and catalog refer to different snapshots');
  return reviews.map(r=>{
    const sourceRecord=bundle.records[r.id];
    const at=r.atParent?bundle.records[r.atParent].base:null;
    const record=sourceRecord||(at?{base:at,head:at,files:[]}:null);
    if(!record)throw new Error('Missing revision '+r.id);
    const tests=record.files.filter(f=>f.path.includes('/tests/')).map(f=>[f.path,'上游用例']);
    const support={...Object.fromEntries(tests),...r.support};
    for(const e of Object.values(r.edits))for(const p of e.patches||[]){
      const file=record.files.find(f=>f.path===p.path);
      if(!file||!file.patch.includes(p.find))throw new Error('Patch missing: '+r.id+' '+p.path+' '+p.find);
    }
    return {...r,record,support};
  });
}
