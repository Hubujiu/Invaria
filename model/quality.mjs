// A reference means a test definition was read, not that the test ran.
// Keep chain journeys separate from the narrower claims at individual steps.
import manifest from '../vendor/saleor-quality.json' with { type:'json' };

const evidence=(summary,ids,gap='')=>({summary,tests:ids?ids.split(' '):[],gap});
const journey=(summary,ids,steps)=>({...evidence(summary,ids),steps});
const stock=evidence('比较两仓同量和不同量时的汇总结果，确认申请三件不会误报缺货。','twoStores','该用例直接检查库存函数，没有通过当前草稿入口执行整个场景。');
const chains={
  publish:journey('有端到端用例。员工创建带属性的商品并上架，补充规格和库存后按渠道回查。更新通知由另一条接口用例核对。','publishE2E channelEvent',{
    productInput:evidence('提交名称、商品类型和属性，校验有效响应以及缺少类型、属性不合法时的错误。','productCreate productType productInvalid publishE2E','所列测试未直接断言商品名称最大长度的边界值。'),
    productSave:evidence('创建后检查商品元数据，再通过查询读取材质属性。','publishE2E productCreate'),
    channelCheck:evidence('缺少分类时阻止发布，错误需指出受影响渠道与字段。','noCategory channelPublish'),
    channelPublish:evidence('逐渠道核对上架、可见和可售标记，验证同一商品可以在不同渠道使用不同状态。','channelPublish publishE2E'),
    productEvent:evidence('更新渠道后核对商品更新方法仅调用一次。创建商品时另有测试确认只发送创建通知。','channelEvent productCreate','检查到插件调用为止，未断言外部订阅方收到消息。')
  }),
  cart:journey('端到端场景覆盖追加商品到完成结账。相同规格的交错加购另有专门用例，检查最终行数与数量。','cartE2E cartRace',{
    cartInput:evidence('提交商品规格和数量，核对成功结果和库存不足时的字段错误。','cartAdd cartLimit'),
    group:evidence('相同规格可以合并，显式指定 forceNewLine 时要保留两行。','cartMerge cartForce'),
    lock:evidence('在写入前插入第二个同规格请求，检查两次成功后只留一行。','cartRace','该场景控制调用交错，未直接断言数据库的锁等待与释放时刻。'),
    rematch:evidence('初始为空时插入另一笔同规格请求。两次各加两件，最终一行四件。','cartRace cartForce'),
    persist:evidence('核对同规格数量合并和追加后的总件数。','cartMerge cartAdd cartRace'),
    cartEvent:evidence('确认更新时间、搜索标记和事件投递记录。','cartAdd cartEvent','没有核实外部服务实际处理消息。')
  }),
  checkout:journey('有端到端用例。模拟支付成功后核对订单总额、状态和配送方式。另有交易授权、缺货、重复请求与支付后交错用例。','checkoutE2E checkoutPaid checkoutAuthorized checkoutRace',{
    submit:evidence('以结算单编号调用接口，重复提交时返回原订单。','checkoutE2E checkoutRetry'),
    checkoutCheck:evidence('分别提交缺邮箱、渠道规格缺价格的结算单，核对具体错误。','checkoutEmail checkoutInvalid'),
    paymentChoice:evidence('支付对象和交易授权分别核对扣款关联与授权金额，也检查支付失败后保留结算单。','checkoutPaid checkoutAuthorized checkoutPaymentFail checkoutRace','模拟支付与受控交错不能证明所有外部支付时序。'),
    checkoutTotal:evidence('价格含税和未税时，分别核对带券订单的折前净额与含税金额。','checkoutTax checkoutPaid'),
    allocate:evidence('分配成功核对占用量，缺货核对没有残留分配。接口层分别检查退款与错误码。','stockAllocate stockFailure checkoutStockFail checkoutTxnStockFail','这些断言检查分配结果，未直接测量数据库锁持续时间或证明所有并发顺序。'),
    orderResult:evidence('检查订单状态、金额与配送方式。重试时原编号不变，失败时没有新订单。','checkoutE2E checkoutRetry checkoutPaymentFail')
  }),
  fulfill:journey('端到端用例从草稿付款走到发货和录入运单号。需要审批和超量拒绝由单独用例核对。','fulfillE2E fulfillApproval',{
    fulfillInput:evidence('检查请求是否把正确的订单和履约参数交给服务。','fulfillInput fulfillE2E'),
    fulfillCheck:evidence('超量或未付款且不允许发货时，拒绝创建履约单。','fulfillExcess fulfillUnpaid'),
    fulfillLock:evidence('已履约的行再次履约应抛出校验异常。','fulfillDuplicate','该用例预先写入已发数量，未直接复现两笔并发发货的锁竞争。'),
    package:evidence('核对履约明细关联的库存、数量和所属订单。','fulfillCreate fulfillE2E'),
    fulfillStatus:evidence('区分自动完成和等待审批两条路径，并核对事件与通知。','fulfillCreate fulfillApproval')
  }),
  promotion:journey('任务测试构造多组启停时间和历史通知状态，核对事件次数、通知时间和待刷新标记。','promotionToggle promotionVariants',{
    promoScan:evidence('以不同启停时间和上次通知时间决定本次应处理哪些促销。','promotionToggle'),
    variants:evidence('按商品和集合分别比较匹配的规格集合。','promotionVariants'),
    promoEvent:evidence('核对启动和结束通知的次数以及传入的促销对象。','promotionToggle','插件调用替身没有验证外部投递。'),
    dirtyRules:evidence('检查规则的待刷新标记和批量更新调用。','promotionToggle')
  }),
  prices:journey('通过任务和价格服务分别验证待刷新范围、折后价写入与事件。未把这些单独测试当成一次完整的后台调度。','priceDirty priceEvent priceSilent',{
    priceBatch:evidence('待刷新商品触发重算，已有正确价格时不再排队。','priceBatch priceQuiet'),
    priceScope:evidence('开启仅处理待刷新项，未选中渠道应保持原价。','priceDirty'),
    priceCalc:evidence('比较折前价格、优惠额与返回的变价记录。','priceValue'),
    priceSave:evidence('读回商品和规格渠道记录，核对折后价和关联规则。','priceDirty'),
    priceEvent:evidence('价格变化时对照事件中的旧价和新价，没有变化时不发送。','priceEvent priceSilent')
  }),
  coupon:journey('定额券的端到端场景从创建结算单走到完成订单，检查优惠码和订单金额。','couponE2E couponEvent',{
    couponInput:evidence('按结算单编号提交优惠码，核对返回的优惠码。','couponChanged couponE2E'),
    applyCode:evidence('输入有效与无效优惠码，检查折后总价和错误字段。','couponE2E couponInvalid'),
    invalidate:evidence('小计与总价重新计算，原配送方式不再适用时从列表移除。','couponChanged couponDelivery'),
    saveCoupon:evidence('最终订单保留优惠码，另查事件方法和延迟消息任务。','couponE2E couponEvent')
  }),
  draftCheck:journey('查询测试区分有效草稿、无订单行和不可购买的商品。多仓可用量有独立函数测试。','draftCheck draftEmpty draftUnavailable',{
    checkDraft:evidence('按订单查询能否转单，正常草稿应返回真且无错误。','draftCheck'),
    validateLines:evidence('无商品行或商品不可售时，检查拒绝原因与问题行。','draftEmpty draftUnavailable'),
    stock,
    checkAnswer:evidence('比较 canFinalize 布尔值及错误列表。','draftCheck draftEmpty draftUnavailable')
  }),
  draft:journey('端到端场景覆盖创建草稿、添加商品、支付及转单。另查库存分配、失败保持草稿和员工通知。','draftE2E draftComplete draftFailure',{
    draftInput:evidence('提交草稿，核对转单后的编号和原编号相同。','draftE2E draftComplete'),
    validateLines:evidence('缺货时指出对应订单行，草稿仍可保留。','draftFailure'),
    stock,
    draftSave:evidence('确认已支付的草稿转为待履约订单，失败时保持草稿状态。','draftE2E draftFailure'),
    draftAllocate:evidence('转单时检查实际分配数量与待履约数量相同。','draftComplete stockAllocate'),
    draftEvent:evidence('核对建单事件处理方法被调用。','draftComplete','未直接断言提交前其他连接看不到事件。'),
    notify:evidence('检查转单时关闭顾客通知，并在通知函数单独核对员工通知调用。','draftComplete draftStaff','使用通知替身，不包含真实邮件送达结果。')
  }),
  reprice:journey('通过插件重算检查商品行、运费和总价，另有四组录价方式与运费折扣的参数组合。','totalPlugin totalUndiscounted',{
    pluginLines:evidence('按商品行核对税率、折前金额、单价与总价。','totalPlugin'),
    pluginSubtotal:evidence('以行金额和折前总额验证商品汇总结果。','totalPlugin totalUndiscounted','这些用例校验对外结果，未单独断言函数内部的每次累加。'),
    shipping:evidence('对照插件返回的运费及配送税率。','totalPlugin totalUndiscounted'),
    pluginTotal:evidence('核对运费折扣与含税录价对折前总额的影响。','totalUndiscounted'),
    finalPrice:evidence('检查重算后的订单总额和各行金额。','totalPlugin')
  }),
  cancel:journey('接口测试核对权限与礼品卡。取消服务测试再检查库存归还、状态和事件。','cancelInput cancelRelease cancelCards',{
    cancelInput:evidence('按操作人渠道权限区分允许与拒绝。','cancelInput cancelPermission'),
    canCancel:evidence('对已取消订单重复操作应返回不可取消错误。','cancelRepeat'),
    release:evidence('确认取消前存在正数分配，取消后该订单不再占用库存。','cancelRelease'),
    cancelSave:evidence('校验取消事件与订单状态。','cancelRelease'),
    giftCards:evidence('检查订单中的已激活礼品卡变为停用并记录事件。','cancelCards')
  }),
  refund:journey('部分退款与全额退款分别检查支付状态、退款事件与金额。网关测试使用模拟接口。','refundPartial refundFull refundGateway',{
    refundInput:evidence('含礼品卡商品行时拒绝这一退款路径。','refundGift refundPartial'),
    refundCheck:evidence('支付记录不允许退款时校验应抛出错误。','refundBlocked'),
    gateway:evidence('模拟网关核对退款参数、交易金额与币种。','refundGateway','没有访问实际支付网关。'),
    refundEvent:evidence('比较部分和全额退款的事件调用，核对事件金额。','refundPartial refundFull','这些用例未核实延迟到账分支的外部回调。'),
    refundSave:evidence('比较保存的退款履约金额与原支付金额。','refundPartial refundFull')
  })
};

export const quality={...manifest,chains};
