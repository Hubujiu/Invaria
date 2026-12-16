// Links between external arguments, cleaned values and persistence. Keys refer to
// concrete names in saleor/graphql/schema.graphql and in the pinned ORM index.
export const paramLinks={
  ProductCreateInput:{name:'Product.name',productType:'Product.product_type',slug:'Product.slug',
    description:'Product.description',category:'Product.category',weight:'Product.weight',
    taxClass:'Product.tax_class',rating:'Product.rating',metadata:'Product.metadata',
    privateMetadata:'Product.private_metadata',externalReference:'Product.external_reference',
    attributes:'AssignedProductAttributeValue.value',collections:'CollectionProduct.collection'},
  SeoInput:{title:'Product.seo_title',description:'Product.seo_description'},
  productChannelListingUpdate:{id:'Product.id',externalReference:'Product.external_reference'},
  ProductChannelListingAddInput:{channelId:'ProductChannelListing.channel',isPublished:'ProductChannelListing.is_published',
    publishedAt:'ProductChannelListing.published_at',visibleInListings:'ProductChannelListing.visible_in_listings',
    availableForPurchaseAt:'ProductChannelListing.available_for_purchase_at'},
  CheckoutLineInput:{variantId:'CheckoutLine.variant',quantity:'CheckoutLine.quantity',price:'CheckoutLine.price_override',
    priceOverrideReason:'CheckoutLine.price_override_reason',metadata:'CheckoutLine.metadata'},
  checkoutLinesAdd:{id:'Checkout.token'},checkoutAddPromoCode:{id:'Checkout.token',promoCode:'VoucherCode.code'},
  checkoutComplete:{id:'Checkout.token',redirectUrl:'Checkout.redirect_url',metadata:'CheckoutMetadata.metadata'},
  order:{id:'Order.id',externalReference:'Order.external_reference'},orderCancel:{id:'Order.id'},
  orderRefund:{id:'Order.id',amount:'Transaction.amount'},draftOrderComplete:{id:'Order.id'},
  orderFulfill:{order:'Order.id'},OrderFulfillInput:{trackingNumber:'Fulfillment.tracking_number'},
  OrderFulfillLineInput:{orderLineId:'FulfillmentLine.order_line'},
  OrderFulfillStockInput:{warehouse:'Warehouse.id',quantity:'FulfillmentLine.quantity'}
};
const file={
  create:'graphql/product/mutations/product/product_create',
  clean:'graphql/product/mutations/product/product_cleaner',base:'graphql/core/mutations',
  channels:'graphql/product/mutations/channels',validators:'graphql/core/validators/__init__',
  complete:'graphql/checkout/mutations/checkout_complete',cart:'graphql/checkout/mutations/checkout_lines_add',
  refund:'graphql/order/mutations/order_refund',product:'product/models',stock:'warehouse/models',
  mProduct:'product/migrations/0207_remove_producttype_is_digital_from_state',
  mCheckout:'checkout/migrations/0057_remove_metadata_from_checkout_model_state',
  mRules:'discount/migrations/0072_promotionrule_variants_dirty'
};
function cite(key,line,label){return {file:'saleor/'+file[key]+'.py',line,label};}
export const validationPath=[
  cite('create',145,'整理创建请求'),cite('base',876,'从输入构造实体'),
  cite('base',881,'保存前校验实体'),cite('base',477,'调用 full_clean()'),cite('create',178,'校验完成才写入')
];
export const domainRules={
  'Product.name':[
    {label:'商品名称',text:'接口的 name 参数可省略，创建流程随后会校验实体。模型不接受空字符串，长度上限为 250 个字符。单个空格能通过这一层，最终请求还要通过其他校验。',source:[cite('create',47,'接口输入定义'),...validationPath.slice(2,4)]}
  ],
  'Product.product_type':[{label:'必须指定类型',text:'创建时 productType 为 ID!。解析到商品类型实体后保存其主键。',source:[cite('create',114,'商品类型输入'),cite('create',118,'必填声明')]}],
  'Product.slug':[{label:'缺省时自动生成',text:'创建时未传 slug 或传入空值且有名称，就根据名称生成唯一标识。手工指定时仍需满足长度和唯一约束。',source:[cite('clean',23,'调用生成与校验'),cite('validators',215,'从名称生成唯一标识')]}],
  'Product.category':[{label:'上架时必须有分类',text:'创建时允许不填分类。渠道设置要求发布或允许购买时，缺少分类会拒绝该请求。',source:[cite('channels',383,'检查商品分类'),cite('channels',217,'判断是否发布或允许购买'),cite('channels',228,'返回分类缺失错误')]}],
  'Product.weight':[{label:'重量不能为负',text:'创建时传入的重量小于 0 会触发校验错误。该判断在写入之前执行。',source:[cite('create',149,'清理输入'),cite('clean',10,'拒绝负重量')]}],
  'Product.description':[{label:'同步纯文本描述',text:'提交 JSON 描述时提取纯文本，填到 description_plaintext。',source:[cite('clean',32,'生成纯文本')]}],
  'AssignedProductAttributeValue.value':[{label:'按商品类型校验属性',text:'有商品类型及属性时，从类型读取允许的商品属性并执行赋值校验。保存属性与保存商品共享同一写入块。',source:[cite('create',168,'校验属性'),cite('create',181,'保存关联')]}],
  'ProductChannelListing.is_published':[{label:'上架与可购买分别处理',text:'isPublished 决定发布状态。是否允许购买和何时可购买由其他参数决定。',source:[cite('channels',243,'写入发布字段'),cite('channels',247,'处理购买时间'),cite('channels',253,'按商品和渠道更新或新增')]}],
  'CheckoutLine.quantity':[{label:'检查累计数量',text:'结合已有购物车商品行、站点数量限制、仓库与预留设置校验数量。',source:[cite('cart',97,'按规格汇总数量'),cite('cart',101,'数量检查')]}],
  'Checkout.token':[{label:'结算入口的互斥参数',text:'提交订单时 id、checkoutId、token 三者只允许使用一个。后两种旧参数已弃用。',source:[cite('complete',257,'校验输入标识')]}],
  'Checkout.email':[{label:'下单前校验邮箱',text:'提交订单先检查结算邮箱和不可售商品，再进入结算流程。',source:[cite('complete',302,'校验结算邮箱'),cite('complete',305,'查找不可售规格')]}],
  'Transaction.amount':[{label:'退款金额',text:'订单退款入口拒绝小于或等于 0 的金额。这里是退款场景的判断，不适用于每一种交易。',source:[cite('refund',72,'校验退款金额')]}],
  'Allocation.quantity_allocated':[{label:'分配的唯一粒度',text:'同一张订单行和同一库存行的组合必须唯一。',source:[cite('stock',593,'联合唯一约束')]}],
  'Stock.quantity':[{label:'库存的唯一粒度',text:'仓库与商品规格的组合唯一。不同仓库即使数量相同，也各有一行。',source:[cite('stock',538,'仓库与规格联合唯一')]}]
};
const retained={
  title:'分阶段迁移',text:'迁移只从 Django 模型状态移除此列，物理列为旧版本兼容暂时保留。',source:[cite('mCheckout',11,'迁移保留物理列的原因')]
};
export const driftNotes={
  'product_producttype.is_digital':{title:'滚动部署兼容',text:'这次迁移从 ORM 移除了字段，同时保留数据库列并设置默认值，兼容仍在运行的旧版本。',source:[cite('mProduct',7,'为何保留一版'),cite('mProduct',22,'数据库默认值'),cite('mProduct',26,'模型状态变更')]},
  'checkout_checkout.metadata':retained,'checkout_checkout.private_metadata':retained,
  'discount_promotionrule.variants_dirty':{title:'可空性需核对',text:'迁移 SQL 的布尔列设置了默认值，未加 NOT NULL。Django 模型不允许 null。默认值无法阻止显式写入 NULL。',source:[cite('mRules',16,'数据库列定义'),cite('mRules',28,'Django 迁移状态'),{file:'saleor/discount/models.py',line:456,label:'当前字段声明'}]}
};

for(const [fileName,entries] of [
  ['discount/migrations/0054_drop_sales_models',[
    ['discount_checkoutlinediscount.sale_id',50],['discount_orderdiscount.sale_id',54],['discount_orderlinediscount.sale_id',58]]],
  ['payment/migrations/0071_remove_legacy_adyen_plugin_fields_from_orm',[
    ['payment_payment.partial',19],['payment_transaction.legacy_adyen_plugin_payment_method',23],['payment_transaction.legacy_adyen_plugin_result_code',27]]],
  ['payment/migrations/0053_auto_20230601_0818',[
    ['payment_transactionitem.status',16],['payment_transactionevent.status',20]]],
  ['attribute/migrations/0059_remove_attribute_presentation_flags',[
    ['attribute_attribute.filterable_in_storefront',58],['attribute_attribute.filterable_in_dashboard',62],
    ['attribute_attribute.available_in_grid',66],['attribute_attribute.storefront_search_position',70]]]
]){
  for(const [key,line] of entries)driftNotes[key]={title:'已从模型状态移除',text:'迁移把字段移出 Django 模型状态。当前迁移完成后的 PostgreSQL 仍保留该列。删除前还需核对旧版本及其他读取方。',
    source:[{file:'saleor/'+fileName+'.py',line,label:'模型状态中的 RemoveField'}]};
}
export const entrySources=[
  {file:'saleor/urls.py',line:19,label:'GraphQL 路由'},
  {file:'saleor/graphql/views.py',line:180,label:'分发 POST 请求'}
];

export const sortingEvidence=[
  ['order/models',568,'订单行标识'],['order/models',570,'订单行创建时间'],['order/models',757,'按创建时间、主键排序'],
  ['order/tests/fixtures/order',345,'批量创建订单行'],['order/tests/fixtures/order',383,'准备第一件商品'],['order/tests/fixtures/order',410,'准备第二件商品'],['order/tests/fixtures/order',425,'组装商品行'],
  ['graphql/order/tests/mutations/test_order_fulfill',104,'按顺序读取商品行'],['graphql/order/tests/mutations/test_order_fulfill',115,'第一行请求三件'],['graphql/order/tests/mutations/test_order_fulfill',119,'第二行请求两件'],
  ['graphql/order/tests/mutations/test_order_fulfill',127,'要求接口无错误'],
  ['order/tests/test_fulfillments_actions',26,'按返回顺序拆分订单行'],['order/tests/test_fulfillments_actions',36,'创建履约单'],
  ['order/tests/test_fulfillments_actions',105,'审批用例读取订单行'],['order/tests/test_fulfillments_actions',114,'创建待审批履约单'],
  ['checkout/models',441,'购物车商品行标识'],['checkout/models',443,'购物车商品行创建时间'],['checkout/models',504,'购物车商品行排序'],
  ['tests/e2e/checkout/discounts/sales/test_checkout_product_on_fixed_sale',122,'按商品准备顺序添加两行'],
  ['tests/e2e/checkout/discounts/sales/test_checkout_product_on_fixed_sale',142,'要求第一行对应第一件商品'],
  ['tests/e2e/checkout/discounts/sales/test_checkout_product_on_fixed_sale',175,'追加两种商品'],
  ['tests/e2e/checkout/discounts/sales/test_checkout_product_on_fixed_sale',181,'要求第三行对应第三件商品']
].map(([file,line,label])=>({file:'saleor/'+file+'.py',line,label}));
