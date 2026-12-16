// Hand-audited execution boundaries for the pinned Saleor checkout.
// steps is a partition of the catalog chain per path. An empty group records
// an intermediate block for which the high-level chain has no dedicated node.
// Outside means outside the displayed write block, never "no DB work anywhere".
export const transactionReferences=[
  {title:'Django 5.2 · atomic 与保存点',url:'https://docs.djangoproject.com/en/5.2/topics/db/transactions/#controlling-transactions-explicitly'},
  {title:'Django 5.2 · 提交回调',url:'https://docs.djangoproject.com/en/5.2/topics/db/transactions/#performing-actions-after-commit'},
  {title:'Django 5.2 · 查询与行锁',url:'https://docs.djangoproject.com/en/5.2/ref/models/querysets/#select-for-update'},
  {title:'Django 5.2 · update_or_create 实现',url:'https://github.com/django/django/blob/stable/5.2.x/django/db/models/query.py#L987-L992'}
];

const file={
  trace:'core/tracing',commit:'core/transactions',events:'core/utils/events',
  base:'graphql/core/mutations',product:'graphql/product/mutations/product/product_create',
  channels:'graphql/product/mutations/channels',models:'product/models',
  add:'graphql/checkout/mutations/checkout_lines_add',cart:'checkout/utils',
  cartLock:'checkout/lock_objects',reserve:'warehouse/reservations',
  submit:'graphql/checkout/mutations/checkout_complete',finish:'checkout/complete_checkout',
  availability:'warehouse/availability',stock:'warehouse/management',stockLock:'warehouse/lock_objects',
  orderLock:'order/lock_objects',draft:'graphql/order/mutations/draft_order_complete',
  orderType:'graphql/order/types',validate:'graphql/order/utils',order:'order/actions',
  fulfill:'graphql/order/mutations/order_fulfill',cancel:'graphql/order/mutations/order_cancel',
  refund:'graphql/order/mutations/order_refund',orderUtils:'graphql/order/mutations/utils',
  gateway:'payment/gateway',promo:'discount/tasks',rules:'discount/utils/promotion',
  jobs:'product/tasks',prices:'product/utils/variant_prices',totals:'order/calculations',
  coupon:'graphql/checkout/mutations/checkout_add_promo_code',gift:'giftcard/utils'
};
const ref=(key,line,match,label)=>({file:'saleor/'+file[key]+'.py',line,match,label});
const at=(line,match,label)=>ref('finish',line,match,label);
const lock=(step,title,models,detail,...source)=>({step,title,models:models.split(' '),detail,source});
const segment=(kind,id,title,steps,detail,source,locks=[])=>({
  kind,id,title,steps:steps?steps.split(' '):[],detail,source,locks
});
const atomic=(...args)=>segment('atomic',...args);
const outside=(...args)=>segment('outside',...args);
const read=(...args)=>segment('read',...args);
const after=(...args)=>segment('after',...args);
const path=(id,title,summary,...groups)=>({id,title,summary,groups});
const single=(summary,title,...groups)=>({summary,paths:[path('main',title,summary,...groups)]});
const trace=ref('trace',12,'with transaction.atomic():','跟踪包装器内调用 Django atomic');
const errors=[
  ref('commit',12,'with traced_atomic_transaction():','支付事务进入 atomic'),
  ref('commit',15,'except DatabaseError:','数据库异常在块内重新抛出'),
  ref('commit',20,'raise error','其他异常暂存，退出事务块后重抛'),trace
];
const eventDispatch=[
  ref('events',25,'if connection.in_atomic_block','判断是否仍有外层事务'),
  ref('events',26,'transaction.on_commit','有事务则登记提交回调'),
  ref('events',28,'func_obj(*func_args','无事务则直接调用')
];
const checkoutLock=(step,line,detail)=>lock(step,'结算单行锁','Checkout',detail,
  at(line,'Checkout.objects.select_for_update()','按结算单主键加行锁'));
const voucherLock=(step,line)=>lock(step,'限次券码行锁','VoucherCode',
  '券设置了使用上限才重新锁定当前券码。同一结算单还会检查是否已经增加用量。',
  at(line,'with_lock=True','要求锁定限次券码'),
  ref('cart',620,'voucher.usage_limit is not None and with_lock','判断是否为限次券'),
  ref('cart',623,'.select_for_update()','锁定 VoucherCode'),
  at(152,'if checkout.is_voucher_usage_increased','避免重复增加使用次数'));
const allocationLocks=step=>[
  lock(step,'候选库存行锁','Stock',
    '仅处理跟踪库存的订单行。按主键锁定符合渠道、仓库及规格条件的 Stock 行，再核算已分配量和适用的预留量。另一笔分配须等待相关行解锁。库存不足先抛错，充足才创建分配记录并更新已分配量。',
    ref('stock',122,'get_order_lines_with_track_inventory','筛选跟踪库存的商品行'),
    ref('stock',146,'stock_select_for_update_for_existing_qs','查询并锁定候选库存'),
    ref('stockLock',5,'select_for_update','按主键排序，只锁 Stock 自身'),
    ref('stock',152,'_prepare_stock_to_reserved_quantity_map','按配置核算预留'),
    ref('stock',157,'Allocation.objects.filter','汇总已有分配'),
    ref('stock',198,'raise InsufficientStock','不足时中止'),
    ref('stock',201,'Allocation.objects.bulk_create','写入分配记录'),
    ref('stock',213,'Stock.objects.bulk_update','更新已分配量')),
  lock(step,'预购时锁规格渠道记录','ProductVariantChannelListing',
    '如有预购商品，另锁定涉及规格的渠道记录并核对预购额度。无预购行时直接返回。',
    ref('stock',818,'get_order_lines_with_preorder','单独挑选预购行'),
    ref('stock',825,'ProductVariantChannelListing.objects.filter','按规格筛选渠道记录'),
    ref('stock',826,'.select_for_update','只锁渠道记录自身'))
];

const checkoutEntry=outside('request','入口校验与分流','submit checkoutCheck paymentChoice',
  'GraphQL 先校验邮箱、商品行和地址，再根据授权、现有交易、支付和渠道策略分流。这些步骤早于后面的建单事务。若结算单已被处理，可以直接返回已有订单。',
  [
    ref('submit',273,'get_by_checkout_token','检查是否已有订单'),
    ref('submit',302,'validate_checkout_email','校验邮箱'),
    ref('submit',305,'fetch_checkout_lines','读取并校验商品行'),
    ref('submit',333,'validate_checkout_addresses','校验地址'),
    ref('submit',364,'= complete_checkout(','交给结算服务'),
    at(1771,'if (','按支付状态与渠道策略分流')
  ]);
const stockCheck=[
  at(622,'check_stock_and_preorder_quantity_bulk','创建订单行时预检库存与预购额度'),
  ref('availability',295,'annotate_available_quantity','先读当前可用量，最终分配还会加锁')
];
const allocationBoundary=[
  ref('stock',90,'@traced_atomic_transaction','库存分配在嵌套 atomic 内执行'),
  ref('stock',198,'raise InsufficientStock','库存不足时抛出异常'),trace
];
const checkout={
  summary:'从接口校验到返回结果没有一个贯穿始终的事务。两条路径都在建单事务内分配库存，支付对象路径会把计价、支付和建单分段处理。',
  paths:[
    path('transaction','交易记录','订单、订单行、折前金额和库存分配属于同一次建单事务。券码用量可能在这之前单独处理。',
      checkoutEntry,
      atomic('voucher','有优惠券时先登记用量','',
        '先校验交易条件。存在优惠券才进入这个独立的 atomic 块，锁定结算单并登记券码用量。退出后再进入建单事务，两段的回滚范围分开。',
        [
          at(1777,'complete_checkout_with_transaction','进入交易记录路径'),
          at(1817,'_prepare_checkout_with_transactions','先校验交易条件'),
          at(1824,'create_order_from_checkout','进入转单逻辑'),
          at(1622,'if voucher','只在使用优惠券时执行'),
          at(1623,'with transaction.atomic():','开启独立的券码事务'),
          at(1630,'_increase_voucher_code_usage_value','登记使用次数')
        ],[
          checkoutLock(null,1625,'用券前先锁定结算单。如该记录已不存在，则查找已有订单。'),
          voucherLock(null,1248)
        ]),
      atomic('create','建单与库存分配','checkoutTotal allocate',
        '外层 transaction.atomic() 锁定结算单并重读商品行，随后建单、计价、分配库存和删除结算单。allocate_stocks 的装饰器创建内层保存点。缺货异常继续抛出，整段建单写入回滚。正常退出最外层事务才提交并释放锁。',
        [
          at(1632,'with transaction.atomic():','建单事务的起点'),
          at(1657,'_create_order_from_checkout','进入建单函数'),
          at(1483,'Order.objects.create','创建订单'),
          at(1508,'_create_order_lines_from_checkout_lines','创建商品行'),
          at(1267,'_create_lines_for_order','准备订单行并预检库存'),...stockCheck,
          at(1518,'get_taxed_undiscounted_price','计算折前金额'),
          at(1544,'_handle_allocations_of_order_lines','处理订单行分配'),
          at(1302,'allocate_stocks','调用仓库分配'),...allocationBoundary,
          at(1684,'delete_checkouts','成功后清理结算单'),
          at(1697,'return order','退出建单事务'),
          at(1705,'raise','缺货处理后重抛，触发回滚')
        ],[
          checkoutLock('checkoutTotal',1633,'直接按主键锁住 Checkout，再重读商品行与结算数据。结算单已删除时改按令牌查找现有订单。'),
          ...allocationLocks('allocate')
        ]),
      after('response','提交回调与接口响应','orderResult',
        '在建单事务里登记订单事件和确认邮件。成功提交后才运行回调，回滚会丢弃回调。GraphQL 在结算服务返回后组装响应，缺货则转为校验错误。',
        [
          at(1578,'_post_create_order_actions','在事务内登记建单后续动作'),
          at(1382,'transaction.on_commit','成功提交后通知建单'),
          at(1394,'transaction.on_commit','成功提交后发送确认邮件'),
          at(1848,'prepare_insufficient_stock','缺货转成结算错误'),
          ref('submit',379,'return CheckoutComplete','组装接口响应')
        ])
    ),
    path('payment','支付对象','准备和建单分两段。有待处理的支付时，中间再单独执行支付事务。外部扣款不会随数据库回滚而自动撤销。',
      checkoutEntry,
      atomic('prepare','计价与临时预留','checkoutTotal',
        '先锁结算单并重读商品行，预检库存、计算折前金额，再写有期限的 Reservation。临时预留不等于最终分配。三个阶段都使用 transaction_with_commit_on_errors。数据库异常会回滚，其他异常可能在事务已提交后才重抛。',
        [
          at(1790,'complete_checkout_with_payment','进入支付对象路径'),
          at(1883,'with transaction_with_commit_on_errors','开启准备事务'),
          at(1899,'complete_checkout_pre_payment_part','准备支付前数据'),
          at(1146,'_get_order_data','获取建单数据'),
          at(1040,'_prepare_order_data','计算订单字段'),
          at(708,'_create_lines_for_order','建立待写入的订单行'),...stockCheck,
          at(715,'get_taxed_undiscounted_price','计算折前金额'),
          at(753,'_process_voucher_data_for_order','处理优惠券'),
          at(1909,'_reserve_stocks_without_availability_check','补充临时预留'),
          at(2027,'reserved_until','设置过期时间'),
          at(2033,'Reservation.objects.bulk_create','写入预留记录'),...errors
        ],[
          checkoutLock('checkoutTotal',1884,'写入开始处理时间，再重读结算信息。该锁只覆盖准备阶段，后续阶段需要重新获取。'),
          voucherLock('checkoutTotal',124)
        ]),
      atomic('pay','有支付时调用网关','',
        '若存在待处理的支付，重新锁定结算单和支付记录后调用支付插件。前一段预留事务已经退出。网关调用仍位于这个单独的事务内，支付后会刷新记录并核验是否有效。',
        [
          at(1921,'if payment','没有待处理支付则跳过'),
          at(1922,'with transaction_with_commit_on_errors','开启支付事务'),
          at(1932,'_process_payment','提交支付或确认请求'),
          at(1082,'gateway.confirm','确认已有支付'),
          at(1089,'gateway.process_payment','处理支付'),
          at(1947,'payment.refresh_from_db','刷新支付记录'),
          at(1948,'if not payment.is_active','重新核验状态'),...errors
        ],[
          checkoutLock(null,1924,'先锁定同一结算单，若已被处理则按结算令牌找回订单。'),
          lock(null,'支付记录行锁','Payment','随后按支付编号锁定 Payment。即使插件耗时较长，也要在支付返回后复查支付状态。',
            at(1931,'Payment.objects.select_for_update','按主键锁定支付记录'))
        ]),
      atomic('create','重新锁定后建单与分配','allocate',
        '需要补充支付动作或正在退款时跳过建单。正常建单时，_create_order 与 allocate_stocks 依次建立内层保存点。缺货会撤销本次建单写入，再按条件执行退款或撤销支付等补偿。外层可保留补偿写入，之后重抛业务错误。',
        [
          at(1961,'with transaction_with_commit_on_errors','开启支付后事务'),
          at(1981,'complete_checkout_post_payment_part','进行支付后的结算'),
          at(1191,'if not action_required','判断是否可建单'),
          at(1193,'_create_order','进入建单保存点'),
          at(776,'@traced_atomic_transaction','建单函数的原子装饰器'),
          at(819,'Order.objects.create','创建订单'),
          at(840,'OrderLine.objects.bulk_create','写入订单行'),
          at(847,'allocate_stocks','调用库存分配'),...allocationBoundary,
          at(1208,'except InsufficientStock','在建单保存点外捕获缺货'),
          at(1209,'_complete_checkout_fail_handler','启动失败补偿'),
          at(2072,'gateway.payment_refund_or_void','有支付时请求退款或撤销'),
          at(1217,'raise error','重抛业务错误'),...errors
        ],[
          checkoutLock('allocate',1963,'重新锁定结算单并读取最新商品行。若已转单，直接查找已有订单。'),
          ...allocationLocks('allocate')
        ]),
      outside('response','事务结束后返回','orderResult',
        '创建了订单才登记建单通知和确认邮件，成功提交后执行。支付需要额外动作时可以不返回订单，改为返回 confirmationNeeded 及后续动作数据。接口响应在支付后事务外组装。',
        [
          at(905,'transaction.on_commit','成功建单后通知'),
          at(917,'transaction.on_commit','成功建单后发送邮件'),
          at(1999,'return order, action_required','退出支付后事务再返回'),
          ref('submit',379,'return CheckoutComplete','组装结算响应'),
          ref('submit',381,'confirmation_needed=action_required','标明是否需要额外动作')
        ])
    )
  ]
};

const publish=single(
  '创建商品与设置上架渠道是两次 GraphQL 调用，各自有写入事务。渠道校验失败时，先前已创建的商品仍然存在。','商品与销售渠道',
  outside('input','写入前校验','productInput',
    'productCreate 先整理名称、属性、重量和链接别名，构造实体后再执行模型校验。校验通过才进入商品保存块。',
    [
      ref('base',862,'cls.clean_input','清理接口入参'),
      ref('product',145,'def clean_input','商品字段校验入口'),
      ref('base',881,'cls.clean_instance','校验构造后的对象'),
      ref('base',882,'cls.save','调用商品保存')
    ]),
  atomic('create','保存商品与属性','productSave',
    'traced_atomic_transaction 包装 Django atomic。商品写入和属性关联位于同一块，异常离开该块会回滚两项写入。集合关联及商品创建事件位于这个保存块之后。',
    [
      ref('product',176,'with traced_atomic_transaction','商品保存块开始'),trace,
      ref('product',178,'instance.save()','写入商品'),
      ref('product',181,'AttributeAssignmentMixin.save','保存已提供的属性'),
      ref('base',883,'cls._save_m2m','退出该块后关联集合'),
      ref('base',892,'cls.post_save_action','随后执行保存后动作'),
      ref('product',193,'manager.product_created','通知商品创建')
    ]),
  outside('channelInput','第二次请求校验','channelCheck',
    'productChannelListingUpdate 重新读取商品，核对渠道、发布时间、规格与商品分类。这里抛出的校验错误会阻止渠道写入。',
    [
      ref('channels',366,'cls.get_node_by_id_or_external_reference','读取商品'),
      ref('channels',371,'cls.clean_channels','核对渠道'),
      ref('channels',384,'validate_product_without_category','处理缺少分类的商品'),
      ref('channels',386,'raise ValidationError','校验失败则停止')
    ]),
  atomic('channel','保存渠道与规格','channelPublish',
    '同一保存块内更新、移除销售渠道及其规格关联。已有记录由 ORM 内部加锁。新记录没有现成的行可锁，商品与渠道的组合受数据库唯一约束。',
    [
      ref('channels',388,'cls.save','校验通过后调用保存'),
      ref('channels',341,'with traced_atomic_transaction','渠道保存块开始'),trace,
      ref('channels',342,'cls.update_channels','新增与更新渠道'),
      ref('channels',343,'cls.remove_channels','移除指定渠道')
    ],[
      lock('channelPublish','已有渠道记录行锁','ProductChannelListing',
        '源码调用 update_or_create。Django 5.2.20 的 QuerySet.update_or_create 在内部 atomic 中调用 select_for_update().get_or_create()，已有行锁到外层事务结束。',
        ref('channels',253,'ProductChannelListing.objects.update_or_create','按商品和渠道更新或创建'),
        ref('models',348,'unique_together','商品与渠道组合唯一'))
    ]),
  after('event','渠道保存后通知','productEvent',
    '渠道保存块退出后才调用 post_save_actions。call_event 在仍有外层事务时登记 on_commit，否则直接调用。通知失败无法撤销已经提交的渠道写入。',
    [
      ref('channels',389,'cls.post_save_actions','离开渠道保存块'),
      ref('channels',360,'manager.product_updated','通知商品更新'),
      ref('base',583,'return call_event','交给通用事件分发'),...eventDispatch
    ])
);

const cart=single(
  '先读到的购物车只是快照。写入时先锁购物车，再锁已有商品行并重新匹配，两个请求就能基于先后写入的实际内容处理。','购物车写入',
  outside('initial','先读快照','cartInput group',
    '接口先读取已有行，按请求内容分组并校验。读完到加锁之间，其他请求仍可能新建商品行。',
    [
      ref('add',237,'fetch_checkout_lines','读已有商品行'),
      ref('add',240,'_get_grouped_lines_data','先用快照分组'),
      ref('add',249,'cls.process_lines_input','校验后进入处理'),
      ref('add',127,'add_variants_to_checkout','调用写入函数')
    ]),
  atomic('write','锁内重读、匹配与写入','lock rematch persist',
    'transaction.atomic 包围锁定、重读、匹配、批量写入及可选预留。第二个请求等待后重读，只有同规格恰好匹配一行时才复用。显式指定行和强制新建保留原意。异常退出会回滚本段。',
    [
      ref('cart',207,'with transaction.atomic','开始购物车写入事务'),
      ref('cart',227,'_match_lines_data_to_locked_lines','使用锁内最新商品行'),
      ref('cart',322,'line_data.force_new_line','跳过指定行和强制新建'),
      ref('cart',327,'len(matching_lines) == 1','只复用唯一匹配'),
      ref('cart',267,'checkout_lines_bulk_update','批量修改数量'),
      ref('cart',275,'CheckoutLine.objects.bulk_create','批量创建'),
      ref('cart',300,'return checkout','退出原子块后返回')
    ],[
      lock('lock','先锁购物车','Checkout','按 token 锁定父记录。即使购物车没有商品行，另一个遵循同一锁顺序的请求也要等待。购物车消失时终止本次加购。',
        ref('cart',214,'checkout_qs_select_for_update','获取并锁定购物车'),
        ref('cartLock',7,'select_for_update','锁定 Checkout 自身'),
        ref('cart',217,'raise NonExistingCheckout','购物车已不存在')),
      lock('lock','再锁购物车已有行','CheckoutLine','只筛选这辆购物车的商品行，按主键加锁后再匹配。关联读取的商品规格不在这个锁的范围内。',
        ref('cart',220,'checkout_lines_qs_select_for_update','读取并锁定商品行'),
        ref('cart',222,'filter(checkout_id=checkout.pk)','限制在当前购物车'),
        ref('cartLock',11,'select_for_update','只锁 CheckoutLine 自身')),
      lock('persist','启用预留时锁库存','Stock','存在预留时长且有新增或修改的可预留商品行时，另按商品规格、渠道与地区筛选可用库存并锁定。',
        ref('cart',279,'if reservation_length and to_reserve','判断是否预留'),
        ref('cart',289,'reserve_stocks_and_preorders','进入库存或预购预留'),
        ref('reserve',113,'stock_qs_select_for_update','锁定候选库存'),
        ref('stockLock',5,'select_for_update','库存锁的实际查询'))
    ]),
  outside('refresh','刷新与通知','cartEvent',
    '商品行写入函数返回后，接口再标记配送和计价结果失效、保存结算状态并触发更新事件。这些动作不在上方商品行写入块内。',
    [
      ref('add',260,'invalidate_checkout','使旧计算失效'),
      ref('add',265,'checkout.save','写入刷新标记'),
      ref('add',266,'call_checkout_info_event','通知购物车更新')
    ])
);

const fulfill=single(
  '初次校验在事务外。进入履约事务后重新锁定订单行并校验，才建履约单。自动审批时还要处理库存。','按仓履约',
  outside('check','读取与校验','fulfillInput fulfillCheck',
    '先读取目标订单并校验渠道权限、待发数量和配置。并发请求可能同时经过这次检查。',
    [
      ref('fulfill',255,'cls.get_node_or_error','读取订单'),
      ref('fulfill',269,'cls.clean_input','校验发货请求'),
      ref('fulfill',283,'create_fulfillments','调用履约逻辑')
    ]),
  atomic('save','校验余量并创建履约单','fulfillLock package fulfillStatus',
    '用 traced_atomic_transaction 包住锁内的数量复查、按仓建单、批量创建明细和审批分流。自动审批会在内部原子块扣库。任一仓的未处理异常都能撤回这次履约写入。',
    [
      ref('order',1292,'with traced_atomic_transaction','进入履约事务'),trace,
      ref('order',1300,'clean_order_line_quantities','在锁内重新校验'),
      ref('order',1303,'Fulfillment.objects.create','按仓创建履约单'),
      ref('order',1316,'should_decrease_stock=auto_approved','自动审批时扣库'),
      ref('order',1324,'FulfillmentLine.objects.bulk_create','写入履约明细'),
      ref('order',1327,'order_fulfilled','已审批时更新履约状态'),
      ref('order',1339,'order_awaits_fulfillment_approval','否则等待审批')
    ],[
      lock('fulfillLock','待发订单行锁','OrderLine','只锁本次指定的订单行。读取最新已发数量后，重新核对当前还能发多少。',
        ref('order',1294,'order_lines_qs_select_for_update','筛选并锁定本次订单行'),
        ref('orderLock',7,'select_for_update','按主键排序并只锁订单行')),
      lock('package','自动审批时锁库存','Stock','对跟踪库存的商品按规格和仓库筛选 Stock。只有满足自动审批等扣库条件时才走这段。',
        ref('order',1211,'decrease_stock','调用实际扣库'),
        ref('stock',585,'@traced_atomic_transaction','扣库使用嵌套原子块'),
        ref('stock',610,'stock_qs_select_for_update','按规格和仓库锁定库存'),
        ref('stockLock',5,'select_for_update','锁定 Stock 自身'))
    ])
);
const draftPrecheck=[
  ref('validate',402,'validate_order_lines','校验订单行'),
  ref('validate',193,'check_stock_and_preorder_quantity','库存或预购预检'),
  ref('availability',134,'_get_available_quantity','查询当前可用量'),
  ref('availability',138,'raise InsufficientStock','数量不足则报错')
];
const draftCheck=single(
  '能否转单反映查询时的校验结果，不会替商家保留库存。正式转单时还需重新检查。','草稿预检',
  read('check','查询当时的可用量','checkDraft validateLines stock checkAnswer',
    '这里只读取库存和已有占用。未发现分配时的 Stock 行锁，也没有创建 Allocation。并发订单可能在检查后占走库存。',
    [
      ref('orderType',2608,'resolve_can_finalize','查询能否转单'),
      ref('orderType',2617,'validate_draft_order','调用草稿校验'),...draftPrecheck,
      ref('orderType',2629,'catch(lambda _: False)','校验失败返回不可转单')
    ])
);
const draft=single(
  '预检先于写入事务。草稿状态与各行库存分配共享同一外层事务，建单通知在提交后执行。','草稿正式转单',
  outside('check','转单前检查','draftInput validateLines stock',
    '先按需重算价格。若并发修改导致价格仍需刷新，提示重试。再校验商品、地址与当前余量，此时还没有取得最终分配用的库存锁。',
    [
      ref('draft',147,'fetch_order_prices_if_expired','按需刷新订单价格'),
      ref('draft',155,'if order.should_refresh_prices','未能保存新价格则停止'),
      ref('draft',168,'validate_draft_order','转单前重新预检'),...draftPrecheck
    ]),
  atomic('finalize','更新状态与逐行分配','draftSave draftAllocate',
    '外层 atomic 从草稿状态更新覆盖到所有行分配。每行另开内层保存点。若某行缺货，转换为 ValidationError 并抛出外层事务，先前行的分配和本次状态变更一起回滚。',
    [
      ref('draft',175,'with traced_atomic_transaction','外层转单事务开始'),trace,
      ref('draft',220,'order.save','写入订单状态'),
      ref('draft',235,'with traced_atomic_transaction','每行建立内层保存点'),
      ref('draft',236,'allocate_stocks','分配常规库存'),
      ref('draft',247,'allocate_preorders','分配预购额度'),
      ref('draft',256,'raise ValidationError','抛出校验错误，撤销本次转单')
    ],allocationLocks('draftAllocate')),
  after('notify','提交后执行','draftEvent notify',
    '事务内只注册回调。提交成功后依次存储地址、触发建单并按配置通知员工。回滚时不会执行这些回调，员工通知显式关闭顾客邮件。',
    [
      ref('draft',270,'transaction.on_commit','登记地址处理'),
      ref('draft',276,'transaction.on_commit','登记建单事件'),
      ref('draft',285,'transaction.on_commit','登记通知'),
      ref('draft',291,'notify_customer=False','不发送顾客确认邮件')
    ])
);

const cancel=single(
  '取消条件先校验。释放库存、更新取消状态和停用关联礼品卡共享接口内的外层事务。','取消已提交订单',
  outside('check','先判断可否取消','cancelInput canCancel',
    '读取订单并检查渠道权限和取消条件。这段代码没有显式取得订单行锁，不能由后面的库存锁推断订单状态已被锁住。',
    [
      ref('cancel',51,'cls.get_node_or_error','读取订单'),
      ref('cancel',53,'clean_order_cancel','校验是否可取消')
    ]),
  atomic('cancel','释放分配并取消订单','release cancelSave giftCards',
    '接口打开外层 atomic，cancel_order 和释放分配在其中嵌套执行。保存取消状态后停用礼品卡，正常退出时一起提交。经 call_event 发送的取消确认会等到事务提交。',
    [
      ref('cancel',58,'with traced_atomic_transaction','接口开启取消事务'),trace,
      ref('order',435,'with traced_atomic_transaction','取消动作的保存点'),
      ref('order',437,'deallocate_stock_for_orders','释放已有分配'),
      ref('order',439,'order.save','保存取消状态'),
      ref('order',454,'call_event(send_order_canceled_confirmation','登记取消确认'),
      ref('cancel',66,'deactivate_order_gift_cards','同一事务停用礼品卡'),
      ref('gift',390,'gift_cards.update(is_active=False)','停用关联礼品卡'),
      ref('events',26,'transaction.on_commit','事务提交后执行回调')
    ],[
      lock('release','库存分配与库存行锁','Allocation Stock',
        '选中该订单仍有占用的分配，按库存主键排序，一起锁定 Allocation 与关联的 Stock。随后将分配量清零并调减已占用总量。',
        ref('stock',775,'allocation_with_stock_qs_select_for_update','筛选并锁定分配及库存'),
        ref('stockLock',15,'.select_for_update','同时锁本表与关联库存'),
        ref('stock',515,'F("quantity_allocated") -','调减已分配数量'),
        ref('stock',806,'allocations.update','清零分配记录'),
        ref('stock',807,'Stock.objects.bulk_update','更新库存占用'))
    ])
);

const refund=single(
  '申请退款会锁定支付记录。外部网关、订单事件和履约明细不具备跨系统的一次性回滚保证。','订单退款',
  outside('check','核验退款条件','refundInput refundCheck',
    '校验订单、渠道权限和支付状态后，通过 try_payment_action 转交退款函数。这里还没有拿到退款函数的支付锁。',
    [
      ref('refund',84,'clean_order_refund','检查退款条件'),
      ref('refund',89,'clean_refund_payment','检查支付状态'),
      ref('refund',95,'gateway.refund','传入网关函数'),
      ref('orderUtils',268,'result = func','实际调用退款')
    ]),
  atomic('gateway','锁定支付后退款','gateway',
    'with_locked_payment 先开启原子块并重读 Payment，再校验退款额度与状态。手工支付只记本地交易，其他支付调用网关并记录响应。数据库回滚无法撤销已经完成的外部退款。',
    [
      ref('gateway',389,'@with_locked_payment','退款入口的锁装饰器'),
      ref('gateway',87,'with traced_atomic_transaction','装饰器进入原子块'),trace,
      ref('gateway',400,'_validate_refund_amount','重新核验金额'),
      ref('gateway',414,'if payment.is_manual','区分手工支付'),
      ref('gateway',424,'manager.refund_payment','调用外部网关'),
      ref('gateway',426,'get_already_processed_transaction','保存或复用交易')
    ],[
      lock('gateway','支付记录行锁','Payment','按支付主键锁定目标 Payment，避免同时修改该支付。锁的范围到装饰器中的原子块退出为止。',
        ref('gateway',88,'Payment.objects.select_for_update','更新前锁定 Payment'),
        ref('gateway',89,'return fn','持锁调用被装饰的退款函数'))
    ]),
  outside('finish','核对退款结果并记录','refundEvent refundSave',
    '只有同步确认 REFUND 时才立即触发退款事件。退款履约记录在这个判断之后创建，均在上方网关锁之外。创建了记录仍可能需要异步确认。',
    [
      ref('refund',103,'if transaction.kind','核对网关交易类型'),
      ref('refund',105,'order_refunded','同步确认时触发事件'),
      ref('refund',114,'order.fulfillments.create','创建履约记录')
    ])
);

const couponRead=read('check','读取与分流','couponInput',
  '读取购物车、商品行和渠道，识别优惠券或礼品卡。两种码使用不同的保存方式。',
  [
    ref('coupon',79,'get_checkout','读取结算单'),
    ref('coupon',103,'add_promo_code_to_checkout','应用优惠码'),
    ref('cart',733,'promo_code_is_voucher','识别优惠券'),
    ref('cart',735,'promo_code_is_gift_card','识别礼品卡')
  ]);
const couponEnd=outside('refresh','刷新结算并通知','invalidate saveCoupon',
  '用码函数返回后再标记配送和计价失效，保存刷新字段，随后触发更新事件。接口未对上面的用码和这里的刷新共用一个显式原子块。',
  [
    ref('coupon',109,'invalidate_checkout','使旧计算失效'),
    ref('coupon',116,'checkout.save','持久化需要刷新字段'),
    ref('coupon',117,'call_checkout_info_event','触发更新')
  ]);
const coupon={
  summary:'优惠券写入有单独事务，礼品卡走关联流程。两条路径都会返回接口层再刷新结算信息。',
  paths:[
    path('voucher','优惠券','抵扣金额先计算，券码写入与互斥促销清理在同一事务内。',
      couponRead,
      atomic('apply','写入优惠券并清理互斥优惠','applyCode',
        '先计算折扣，随后用 atomic 保存券码、删除不可叠加的促销抵扣并清理赠品。这里的原子块只覆盖写入部分。限次券在完成结算时另行锁定和计数。',
        [
          ref('cart',801,'get_voucher_discount_for_checkout','在写入前计算折扣'),
          ref('cart',822,'with transaction.atomic():','优惠券写入开始'),
          ref('cart',823,'checkout.save','保存券码及折扣'),
          ref('cart',832,'CheckoutDiscount.objects.filter','清理订单促销'),
          ref('cart',837,'delete_gift_line','清理赠品行'),
          ref('rules',422,'with transaction.atomic():','删除赠品函数内部的原子块'),
          ref('cart',620,'voucher.usage_limit is not None and with_lock','限次券加锁的单独条件')
        ]),
      couponEnd
    ),
    path('giftCard','礼品卡','根据渠道与使用限制判断能否绑定，再更新最近变更时间。',
      couponRead,
      outside('apply','核验并关联礼品卡','applyCode',
        '渠道必须允许使用礼品卡。读取有效卡并核对币种和使用限制，再绑定到购物车。这段函数没有显式 atomic 将绑定、变更时间与后续刷新统一包住。',
        [
          ref('cart',736,'allow_legacy_gift_card_use','渠道开关'),
          ref('gift',73,'usage_restriction_reason','检查卡片使用限制'),
          ref('gift',83,'checkout.gift_cards.add','关联礼品卡'),
          ref('gift',84,'checkout.save','记录最近变更时间')
        ]),
      couponEnd
    )
  ]
};

const promotion=single(
  '促销扫描和事件在前，待刷新规则的选择与标记在独立的事务中完成。','促销任务',
  read('scan','筛选本批促销','promoScan variants',
    '按启停时间选择本批促销并获取关联规格。扫描使用的状态不受后面规则行锁的保护。',
    [
      ref('promo',59,'get_starting_promotions','需要启动的促销'),
      ref('promo',60,'get_ending_promotions','需要结束的促销'),
      ref('promo',71,'fetch_promotion_variants','匹配商品规格')
    ]),
  outside('events','先通知启停','promoEvent',
    '触发促销启停通知。后面标记规则的事务无法撤销这些已发出的事件。',
    [
      ref('promo',75,'manager.promotion_started','启动事件'),
      ref('promo',79,'manager.promotion_ended','结束事件')
    ]),
  atomic('mark','锁定并标记规则','dirtyRules',
    '只在传入了促销编号时开启事务。先读取且锁定未标记规则的主键，随后统一标记为需要重新计算。',
    [
      ref('promo',100,'mark_catalogue_promotion_rules_as_dirty','进入规则标记'),
      ref('rules',963,'with transaction.atomic','进入规则写入事务'),
      ref('rules',971,'variants_dirty=True','标记待刷新')
    ],[
      lock('dirtyRules','待刷新促销规则行锁','PromotionRule','按促销编号筛选 variants_dirty 为假的规则，按主键顺序获取行锁。',
        ref('rules',965,'PromotionRule.objects.select_for_update','锁定规则行'),
        ref('rules',966,'variants_dirty=False','只选择尚未标记的规则'))
    ])
);

const prices=single(
  '按批次读取再计算。保存价格、新增规则关联和清除待刷新标记没有共用一个事务。','刷新渠道折扣价',
  read('read','取数并计算','priceBatch priceScope priceCalc',
    '任务从只读副本取出待刷新记录，按渠道筛选后计算价格。这些读取早于写入时的行锁。',
    [
      ref('jobs',252,'ProductChannelListing.objects.using','读取待刷新批次'),
      ref('prices',71,'product_channel_listings.filter','按需过滤渠道'),
      ref('prices',89,'_get_discounted_variants_prices','计算规格折扣')
    ]),
  outside('persist','分别写入价格','priceSave',
    '商品与规格的渠道价格分别批量写入。只有需要新增规则关联时才进入下方专用事务。已有关联的折扣更新是后续独立的批量写入。',
    [
      ref('prices',114,'_update_or_create_listings','汇总待写入项'),
      ref('prices',135,'ProductChannelListing.objects.bulk_update','批量写入商品渠道价格'),
      ref('prices',140,'ProductVariantChannelListing.objects.bulk_update','批量写入规格渠道价格'),
      ref('prices',145,'_create_variant_listing_promotion_rule','按需新增关联'),
      ref('prices',149,'VariantChannelListingPromotionRule.objects.bulk_update','单独更新已有折扣')
    ]),
  atomic('join','需要新关联时锁定双方','',
    '创建新关联之前，锁住仍存在的促销规则和规格渠道记录，筛除已删除的对象，最后批量写入关联。',
    [
      ref('prices',159,'with transaction.atomic','关联写入事务'),
      ref('prices',180,'len(rules)','核对规则是否仍存在'),
      ref('prices',186,'len(variant_listings)','核对规格渠道记录是否仍存在'),
      ref('prices',196,'VariantChannelListingPromotionRule.objects.bulk_create','批量创建关联')
    ],[
      lock(null,'规则和规格渠道行锁','PromotionRule ProductVariantChannelListing','两类目标记录分别按主键排序。查询求值时获取行锁。',
        ref('prices',171,'.select_for_update','锁定促销规则'),
        ref('prices',176,'.select_for_update','锁定规格渠道记录'))
    ]),
  outside('event','然后通知价格变化','priceEvent',
    '完成价格写入后通知价格变化，再进入清理标记的独立事务。',
    [ref('jobs',269,'_send_variant_price_updated_webhooks','通知规格价格变化')]),
  atomic('clear','清除本批待刷新标记','',
    '重新筛选本批仍需刷新的记录，在锁内清除标记。退出后才调度下一批。',
    [
      ref('jobs',270,'with transaction.atomic','清理事务开始'),
      ref('jobs',278,'discounted_price_dirty=False','清除待刷新标记'),
      ref('jobs',280,'recalculate_discounted_price_for_products_task.delay','退出后调度下一批')
    ],[
      lock(null,'商品渠道记录行锁','ProductChannelListing','只锁本批仍带有待刷新标记的商品渠道行。',
        ref('jobs',272,'ProductChannelListing.objects.select_for_update','锁定商品渠道'),
        ref('jobs',273,'discounted_price_dirty=True','再次检查标记'))
    ])
);

const reprice=single(
  '插件计税期间不持有后续保存用的订单锁。计算完成后再锁订单，核对版本并决定是否写回。','订单价格重算',
  outside('compute','先通过插件计税','pluginLines pluginSubtotal shipping pluginTotal finalPrice',
    '插件路径先计算订单行、运费和订单合计。process_order_prices 等待计税完成，随后才调用保存回调。',
    [
      ref('totals',506,'manager.calculate_order_line_total','计算每行总额'),
      ref('totals',548,'get_taxed_undiscounted_price','计算折前运费'),
      ref('totals',556,'manager.calculate_order_total','计算订单总额'),
      ref('totals',211,'.then(process_calculation_result)','完成计税后才处理保存')
    ]),
  atomic('save','版本一致才写回','',
    '保存回调用 atomic(savepoint=False)。如果已有外层事务就复用它，不额外建保存点。订单消失则不写。时间戳不一致时跳过保存，保留待刷新状态以免覆盖别人的修改。',
    [
      ref('totals',128,'with transaction.atomic(savepoint=False)','进入保存块'),
      ref('totals',142,'locked_order.updated_at == order.updated_at','只在版本一致时保存'),
      ref('totals',172,'order.save','写入订单价格'),
      ref('totals',173,'order.lines.bulk_update','批量写入商品行价格'),
      ref('totals',192,'order.should_refresh_prices = True','冲突时保留待刷新状态')
    ],[
      lock(null,'订单记录行锁','Order','按订单编号锁定 Order 记录，重读 updated_at。订单明细 OrderLine 在后续批量写入时更新。',
        ref('totals',131,'order_qs_select_for_update','只取最近更新时间并锁定订单'),
        ref('orderLock',11,'Order.objects.order_by','按主键指定订单锁'))
    ])
);

export const transactions={publish,cart,checkout,fulfill,promotion,prices,coupon,draftCheck,draft,reprice,cancel,refund};
