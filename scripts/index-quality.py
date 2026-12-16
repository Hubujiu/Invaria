"""Rebuild the handpicked Saleor test and rule references from the pinned Git tree.

Read objects only. Nothing from Saleor is imported or executed. One exact source
line is retained per reference so a reader can inspect the assertion offline.
All other details are reviewed annotations, not inferred pass/fail or coverage.
"""
from __future__ import annotations

import ast
import json
import subprocess
from functools import cache
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPO = ROOT / "output/sources/saleor"
PIN = "b53cd6818e1bfa31037f27285a248bd89aa1dd06"
OUT = ROOT / "vendor/saleor-quality.json"
FILES = {
    "product": "saleor/graphql/product/tests/mutations/test_product_create.py",
    "channel": "saleor/graphql/product/tests/mutations/test_product_channel_listing_update.py",
    "pubFlow": "saleor/tests/e2e/product/test_create_simple_product.py",
    "pubUtils": "saleor/tests/e2e/product/utils/product.py",
    "pubChannel": "saleor/tests/e2e/product/utils/product_channel_listing.py",
    "checkout": "saleor/graphql/checkout/tests/mutations/test_checkout_complete.py",
    "payment": "saleor/graphql/checkout/tests/mutations/test_checkout_complete_with_payment.py",
    "transaction": "saleor/graphql/checkout/tests/mutations/test_checkout_complete_with_transactions.py",
    "checkoutFlow": "saleor/tests/e2e/checkout/test_logged_in_customer_should_be_able_to_order_physical_product.py",
    "checkoutCore": "saleor/checkout/tests/test_checkout_complete.py",
    "checkoutStock": "saleor/warehouse/tests/test_stock_availability.py",
    "cart": "saleor/graphql/checkout/tests/mutations/test_checkout_lines_add.py",
    "coupon": "saleor/graphql/checkout/tests/mutations/test_checkout_add_promo_code.py",
    "draft": "saleor/graphql/order/tests/mutations/test_draft_order_complete.py",
    "fulfill": "saleor/graphql/order/tests/mutations/test_order_fulfill.py",
    "cancel": "saleor/graphql/order/tests/mutations/test_order_cancel.py",
    "refund": "saleor/graphql/order/tests/mutations/test_order_refund.py",
    "fulfillFlow": "saleor/tests/e2e/orders/test_order_fulfill_and_add_tracking.py",
    "draftFlow": "saleor/tests/e2e/orders/test_draft_order_complete_with_transaction.py",
    "stock": "saleor/warehouse/tests/test_stock_management.py",
    "promo": "saleor/discount/tests/test_tasks.py",
    "prices": "saleor/product/tests/test_tasks.py",
    "checkDraft": "saleor/graphql/order/tests/queries/test_order_can_finalize.py",
    "notify": "saleor/order/tests/test_notifications.py",
    "orderActions": "saleor/order/tests/test_order_actions.py",
    "totals": "saleor/order/tests/test_calculations.py",
    "fulfillActions": "saleor/order/tests/test_fulfillments_actions.py",
    "gateway": "saleor/payment/tests/test_gateway.py",
    "orderClean": "saleor/graphql/order/tests/test_order_clean.py",
    "priceUpdate": "saleor/product/tests/test_product_minimal_variant_price.py",
    "couponFlow": "saleor/tests/e2e/checkout/discounts/vouchers/test_checkout_with_fixed_voucher.py",
    "cartFlow": "saleor/tests/e2e/checkout/discounts/sales/test_checkout_product_on_fixed_sale.py"
}
TESTS = {}
RULES = []


@cache
def lines(path):
    raw = subprocess.check_output(
        ["git", "--no-replace-objects", "show", PIN + ":" + path], cwd=REPO
    )
    return raw.decode("utf-8").splitlines()


def cite(file, number, label):
    path = FILES.get(file, file)
    text = lines(path)[number - 1].strip()
    if not text or text.startswith("#"):
        raise ValueError(f"Missing evidence at {path}:{number}")
    return {"file": path, "line": number, "label": label, "text": text}


@cache
def definitions(path):
    tree = ast.parse("\n".join(lines(path)), filename=path)
    return {f.lineno: f for f in tree.body if isinstance(f, ast.FunctionDef)}


def case(key, kind, file, at, title, summary, *refs):
    path = FILES[file]
    f = definitions(path)[at]
    if key in TESTS or not f.name.startswith("test_"):
        raise ValueError(f"Invalid test reference {key}: {path}:{at}")
    if kind == "端到端" and not any(ast.unparse(d) == "pytest.mark.e2e" for d in f.decorator_list):
        raise ValueError(f"Missing e2e marker on {f.name}")
    sources = [cite(file, *r) if len(r) == 2 else cite(*r) for r in refs]
    # At least one local assertion must actually belong to the named function.
    if not any(
        r["file"] == path and f.lineno < r["line"] <= f.end_lineno
        and ("assert" in r["text"] or "pytest.raises" in r["text"])
        for r in sources
    ):
        raise ValueError(f"No local assertion in {f.name}")
    command = f"uv run pytest --reuse-db {path}::{f.name}"
    TESTS[key] = dict(id=key, kind=kind, file=path, line=f.lineno, name=f.name,
                      title=title, summary=summary, refs=sources, command=command)


def rule(key, kind, title, summary, command, *refs):
    RULES.append(dict(id=key, kind=kind, title=title, summary=summary,
                      command=command, refs=[cite(*r) for r in refs]))


# A happy-path journey is separate from branch and event assertions.
case("publishE2E", "端到端", "pubFlow", 39, "从创建商品到上架后回查",
     "员工创建材质为 Leather 的 Bag，更新渠道，设置规格库存和价格。按渠道重新查询商品，核对属性值、价格和仓库。",
     (68, "带属性创建商品"), ("pubUtils", 59, "创建接口返回相同名称"),
     (74, "用新商品编号上架"), ("pubChannel", 77, "默认设置发布状态为真"),
     ("pubChannel", 98, "核对渠道发布标记"), ("pubChannel", 101, "核对渠道可售标记"),
     (103, "按渠道回查商品"), (105, "材质值与输入相同"), (108, "核对规格价格"), (109, "核对库存所在仓库"))
case("productCreate", "接口", "product", 190, "商品名称与属性写入",
     "检查创建响应中的名称、类型和两个属性值，再读商品记录核对元数据与搜索索引标记。创建事件调用一次，更新事件不调用。",
     (256, "发送商品创建请求"), (264, "返回的名称与输入相同"), (282, "返回两个属性"),
     (286, "读取商品记录"), (288, "核对已保存的元数据"), (291, "触发创建事件"), (292, "尚未触发更新事件"))
case("productType", "接口", "product", 1496, "缺少商品类型时拒绝创建",
     "不给出商品类型，核对错误字段为 productType，提示该字段不能为空。",
     (1517, "提交创建请求"), (1522, "定位到商品类型"), (1523, "断言不能为空"))
case("productInvalid", "接口", "product", 1342, "必填属性缺失或取值无效",
     "提交无效属性，要求不返回商品，并逐项核对两个属性错误。",
     (1412, "不返回商品"), (1413, "有两个错误"), (1418, "必填错误"), (1424, "非法值错误"), (1430, "检查实际返回内容"))
case("noCategory", "接口", "channel", 1018, "商品未分类时阻止发布",
     "对无分类商品请求上架，返回缺少分类的错误，指向 isPublished 和对应渠道。",
     (1039, "请求渠道上架"), (1049, "错误定位到发布状态"), (1050, "分类缺失"), (1051, "返回渠道编号"))
case("channelPublish", "接口", "channel", 206, "两个渠道各自保留发布状态",
     "检查员工更新后的两个渠道，一个已发布、另一个未发布，同时核对商品可见性和可售性。",
     (247, "请求无错误"), (249, "首个渠道已发布"), (252, "列表中可见"), (253, "允许购买"), (265, "第二个渠道未发布"))
case("channelEvent", "接口", "channel", 280, "更新渠道时发出商品更新事件",
     "替换插件管理器的通知方法，核对它只接到一次调用，并检查传入商品对应的渠道可售时间。",
     (279, "替换商品更新方法"), (309, "请求渠道更新"), (317, "调用一次并传入当前商品"), (321, "可售时间符合输入"))

case("checkoutE2E", "端到端", "checkoutFlow", 15, "登录顾客购买实物商品",
     "创建结算单，指定配送方式，使用模拟支付完成结账。检查订单状态为待履约，含税总额和配送方式与结算单一致。",
     (56, "创建结算单"), (76, "选定配送方式"), (80, "创建模拟支付"), (87, "提交订单"),
     (92, "订单待履约"), (93, "含税总额一致"), (94, "配送方式一致"))
case("checkoutEmail", "接口", "checkout", 185, "结算单缺少邮箱",
     "缺失邮箱时 checkoutComplete 返回一个 EMAIL_NOT_SET 错误。",
     (195, "提交结算单"), (199, "恰好一个错误"), (200, "邮箱未设置"))
case("checkoutInvalid", "接口", "payment", 838, "拒绝没有渠道价格的规格",
     "规格缺少价格时拒绝提交，指出问题商品行和规格编号，清除正在结算的标记。",
     (866, "渠道规格不可用"), (867, "错误字段为 lines"), (868, "包含问题规格"), (870, "没有残留的结算开始标记"))
case("checkoutPaid", "接口", "payment", 191, "支付对象路径完成下单",
     "核对新增一张待履约订单、金额与支付关联，以及结算单清理和订单确认通知。",
     (259, "提交 checkoutComplete"), (268, "只增加一张订单"), (270, "状态为待履约"),
     (276, "含税总额一致"), (314, "关联原支付记录"), (325, "结算单已删除"), (328, "发送订单确认事件"))
case("checkoutAuthorized", "接口", "transaction", 368, "交易授权路径完成下单",
     "授权金额满足条件，订单全额获授权且尚未扣款。校验返回编号、总额和结算单清理。",
     (427, "提交 checkoutComplete"), (434, "核对生成的订单编号"), (436, "实际扣款为零"),
     (437, "授权金额来自交易"), (439, "已全额授权"), (445, "订单总额一致"), (478, "清理结算单"))
case("checkoutTax", "接口", "transaction", 2168, "带券订单的含税与未税折前总额",
     "商品 30、运费 10、税率 23%。在不同录价方式下对照折前净额与含税额，防止漏计运费税。",
     (2165, "未税录价时预期 40 与 49.20"), (2202, "提交结算"), (2210, "核对折前净额"), (2211, "核对折前含税额"))
case("checkoutRetry", "接口", "checkout", 127, "重复提交已有订单",
     "订单已存在时再次提交，订单数不增加，返回原订单的编号和令牌。",
     (141, "再次提交"), (148, "订单数不变"), (149, "沿用订单编号"), (150, "沿用令牌"))
case("checkoutPaymentFail", "接口", "payment", 3067, "支付失败时保留结算单",
     "支付处理失败后不新增订单，检查支付错误、结算单仍存在，且撤销正在结算的标记。",
     (3109, "订单数不变"), (3113, "记录交易错误"), (3120, "结算单仍存在"), (3124, "清理结算开始标记"))
case("checkoutStockFail", "接口", "payment", 3328, "库存不足时请求退回支付",
     "缺货时返回错误且订单数不变，核对退款方法收到一次调用。没有实际转账。",
     (3378, "缺货提示"), (3379, "没有新订单"), (3381, "发起一次退款调用"), (3386, "清理结算开始标记"))
case("checkoutTxnStockFail", "接口", "transaction", 1159, "交易路径缺货时返回错误",
     "带交易的结算单在库存不足时返回 INSUFFICIENT_STOCK。",
     (1186, "提交结算单"), (1192, "核对缺货错误码"))
case("checkoutRace", "并发场景", "checkoutCore", 1701, "支付后再插入一次结账请求",
     "在支付处理后插入另一次 complete_checkout 调用，检查限用优惠码只使用一次，未触发退款或撤销。",
     (1753, "控制两次调用的交错"), (1754, "在支付后插入请求"), (1766, "取得订单"),
     (1767, "没有退款或撤销"), (1769, "优惠码仅使用一次"))
case("stockAllocate", "仓库逻辑", "stock", 27, "预占库存时保留实物数量",
     "库存 100 件，分配 50 件。检查仓库实物数量仍为 100，订单分配量与已分配数量均为 50。",
     (31, "申请分配 50 件"), (33, "调用库存分配"), (43, "实物数量不变"), (46, "分配量一致"))
case("stockFailure", "仓库逻辑", "stock", 472, "库存不足时不留下分配记录",
     "直接调用库存分配，期望抛出 InsufficientStock，检查指定订单行没有留下相关库存分配。",
     (479, "应抛出缺货异常"), (480, "调用库存分配"), (489, "检查没有残留分配"))

case("cartE2E", "端到端", "cartFlow", 59, "促销商品加购并结算",
     "在已有商品的结算单中追加商品行，检查规格、数量与小计，再删除商品行并完成下单，核对最终总额。",
     (175, "追加商品行"), (181, "核对新增规格"), (182, "新增行数量正确"),
     (206, "重新计算小计"), (212, "删除后行数正确"), (391, "核对订单总额"))
case("cartAdd", "接口", "cart", 101, "追加商品并刷新购物车",
     "发起加购请求，检查行规格、数量和购物车总件数，并检查配送方式与搜索索引失效标记。",
     (127, "发送加购请求"), (136, "规格匹配"), (138, "总件数增至 4"), (144, "通知配送方式过期"), (149, "搜索索引待更新"))
case("cartLimit", "接口", "cart", 1652, "加购数量超过库存",
     "库存不足时返回数量字段错误。",
     (1667, "返回缺货错误"), (1668, "指向购买数量"))
case("cartMerge", "接口", "cart", 1137, "命中已在购物车的规格",
     "已有相同规格时再次加购，校验合并后的数量为 10，最后修改时间更新。",
     (1148, "提交相同商品规格"), (1154, "核对合并数量"), (1155, "更新时间变化"))
case("cartForce", "接口", "cart", 1158, "指定强制新增一行",
     "同一规格第二次指定 forceNewLine 后保留两行。",
     (1169, "开启强制新行"), (1188, "两行独立存在"), (1191, "新行包含一件"))
case("cartRace", "并发场景", "cart", 2322, "两次请求加同一规格只生成一行",
     "先检查购物车为空，再用 RunBefore 在写入前插入另一笔相同请求。每次买两件，最终只能取到一行且数量为四。",
     (2327, "每次购买两件"), (2337, "初始为空"), (2344, "设定插入时机"), (2345, "在写入方法之前"),
     (2353, "get() 要求恰好一行"), (2355, "两笔数量相加"))
case("cartEvent", "接口", "cart", 2122, "加购后创建事件投递记录",
     "查找更新事件投递记录，并检查延迟生成消息内容的任务收到一次调用。",
     (2178, "回查投递记录"), (2182, "生成消息的任务调用一次"), (2201, "尚未直接异步发送"))

case("fulfillE2E", "端到端", "fulfillFlow", 91, "订单付款、发货与运单跟踪",
     "完成草稿订单并标记付款，发货后核对履约单与订单状态，再添加并回查运单号。",
     (128, "已付款"), (151, "履约单已完成"), (154, "回查订单已履约"), (163, "核对运单号"))
case("fulfillInput", "接口", "fulfill", 87, "按仓库和行提交履约请求",
     "确认请求无错误，并验证创建履约单的方法收到预期参数。这里替换了实际创建方法。",
     (124, "提交履约请求"), (127, "无错误"), (135, "核对传给履约服务的参数"))
case("fulfillExcess", "接口", "fulfill", 481, "履约数量过大时拒绝",
     "核对超过可发数量的错误码和字段，并检查未调用创建方法。",
     (526, "错误定位到订单行"), (527, "数量不满足履约条件"), (529, "没有创建履约单"))
case("fulfillUnpaid", "接口", "fulfill", 1239, "禁止未付款订单发货",
     "关闭未付款履约选项时，未付款订单返回错误，不创建履约单。",
     (1272, "未付款错误码"), (1274, "未进入创建"))
case("fulfillDuplicate", "服务逻辑", "fulfillActions", 771, "对已发数量再次履约",
     "把两行已履约数量写入数据库，重复创建履约单时要求抛出校验异常。",
     (780, "第一行已履约三件"), (782, "第二行已履约两件"), (792, "再次创建应抛出校验异常"))
case("fulfillCreate", "服务逻辑", "fulfillActions", 16, "生成履约单与明细",
     "检查两行对应仓库库存及履约数量、订单状态和履约事件。",
     (50, "明细关联库存"), (51, "第一行三件"), (53, "第二行两件"), (55, "订单已履约"), (72, "记录履约事件"))
case("fulfillApproval", "服务逻辑", "fulfillActions", 92, "需要审批时保留原订单状态",
     "待审批时履约记录已创建，订单状态保持原值，写入待审批事件，未发送完成邮件。",
     (134, "维持原状态"), (135, "已创建履约记录"), (151, "生成待审批事件"), (158, "尚未发出完成邮件"))

case("promotionToggle", "后台任务", "promo", 72, "按时间启停促销并通知",
     "构造不同生效、失效和通知时间组合，核对启停通知次数、促销对象、最后通知时间与待刷新规则。",
     (170, "检查启动次数"), (171, "检查结束次数"), (176, "确认通知的对象"),
     (188, "记录最近通知时间"), (190, "两个规则需要刷新"), (192, "调用标记规则的方法"))
case("promotionVariants", "后台任务", "promo", 35, "匹配商品和集合中的规格",
     "比较各促销匹配的规格集合，覆盖商品、集合及两者并集。",
     (56, "商品和集合的并集"), (59, "仅商品规格"), (60, "仅集合规格"))
case("priceBatch", "后台任务", "prices", 264, "待刷新商品触发重算",
     "检查重算方法被调用，任务继续调度。此处用替身截获方法调用。",
     (282, "调用重算方法"), (283, "再次调度任务"))
case("priceQuiet", "后台任务", "prices", 246, "价格已正确时跳过重算",
     "检查不再调度新任务，也不额外调用重算方法。",
     (258, "未再次调度"), (259, "未触发重算"))
case("priceDirty", "服务逻辑", "priceUpdate", 610, "只更新需要重算的渠道",
     "开启 only_dirty_products，回读商品和规格的折后价与促销规则，检查另一个渠道保持原价。",
     (662, "只处理待更新商品"), (667, "读回数据库记录"), (669, "核对商品折后价"),
     (670, "核对规格折后价"), (671, "关联促销规则"), (678, "另一渠道金额未变"))
case("priceValue", "服务逻辑", "priceUpdate", 681, "检查变价前后金额",
     "核对变化数量、渠道、币种以及固定优惠前后的价格。",
     (714, "一项价格变化"), (718, "所在渠道"), (720, "原始金额"), (721, "原价减去优惠额"))
case("priceEvent", "后台任务", "prices", 870, "变价后提交事件",
     "检查事件调用数量、渠道和币种，并对照每一规格的旧价和新价。",
     (898, "事件方法被调用"), (900, "调用数量匹配"), (906, "对照旧价"), (907, "对照新价"))
case("priceSilent", "后台任务", "prices", 914, "价格未变时不触发事件",
     "价格没有变化时不调用事件处理方法。",
     (928, "未发出变价事件"))

case("couponE2E", "端到端", "couponFlow", 49, "使用定额优惠码并完成订单",
     "在结算单中应用定额优惠码，验证折后总额，完成订单后核对折扣来源、优惠码与订单总额。",
     (136, "总额减去定额优惠"), (146, "提交订单"), (151, "折扣类型为优惠券"),
     (152, "订单保留优惠码"), (153, "订单总额与折后金额相同"))
case("couponInvalid", "接口", "coupon", 992, "无效优惠码返回字段错误",
     "检查优惠码校验失败时错误字段指向 promoCode。",
     (999, "返回错误"), (1000, "定位到优惠码"))
case("couponChanged", "接口", "coupon", 1276, "使用优惠码后重新计价",
     "以结算单编号和优惠码提交，检查返回的新优惠码、商品小计和总价。",
     (1290, "指定结算单"), (1295, "提交优惠码"), (1299, "返回新优惠码"), (1300, "小计重新计算"), (1301, "总价重新计算"))
case("couponDelivery", "接口", "coupon", 1004, "刷新配送选项",
     "优惠导致原配送方式不可用时，检查当前选择清空，原方式从候选中移除。",
     (1054, "原配送选择已清空"), (1055, "从可选配送方式移除"))
case("couponEvent", "接口", "coupon", 1360, "更新结算单后安排通知",
     "检查优惠请求无错误，结算事件触发，并提交延迟生成消息的任务。",
     (1399, "请求成功"), (1401, "调用结算事件"), (1407, "安排生成消息"))

case("draftCheck", "接口", "checkDraft", 29, "有效草稿可转单",
     "查询订单草稿，核对 canFinalize 为真且没有错误。",
     (36, "查询订单"), (40, "可完成草稿"), (41, "无错误"))
case("draftEmpty", "接口", "checkDraft", 88, "空草稿缺少商品行",
     "无订单行时不可转单，错误码为 REQUIRED，指出缺失的 lines 字段。",
     (103, "不可转单"), (106, "必填错误"), (107, "定位到订单行"))
case("draftUnavailable", "接口", "checkDraft", 110, "不可购买的商品行",
     "查询返回不可转单，并明确指出不可购买的商品行编号。",
     (132, "不可转单"), (135, "商品不可售"), (137, "返回具体行编号"))
case("twoStores", "仓库逻辑", "checkoutStock", 158, "两个仓库数量相同也要分别累加",
     "两个仓库分别有 2 和 1 件，或各有 2 件。预期为 3 或 4，申请 3 件均满足条件。",
     (154, "不等量输入"), (155, "等量输入"), (180, "仓库不同"), (196, "可用库存符合预期"), (197, "校验不会抛出缺货异常"))
case("draftE2E", "端到端", "draftFlow", 18, "从草稿到已支付的正式订单",
     "创建草稿，添加明细和配送方式，再登记全额支付。提交后沿用原订单编号，状态变为待履约。",
     (66, "草稿创建成功"), (81, "添加商品行"), (106, "已全额支付"),
     (107, "仍处于草稿状态"), (113, "保留订单编号"), (116, "转为待履约"))
case("draftComplete", "接口", "draft", 108, "转单后分配库存、记录事件与通知",
     "检查草稿转成待履约订单，每行库存分配等于未履约数量，建单事件触发且通知方法关闭顾客通知。",
     (142, "调用草稿转单接口"), (151, "状态变为待履约"), (155, "核对分配数量"),
     (173, "触发建单事件"), (180, "调用订单确认通知"), (184, "关闭顾客通知"))
case("draftFailure", "接口", "draft", 964, "缺货时保留草稿",
     "库存不足时仍为草稿，错误码与订单行编号正确。",
     (989, "仍是草稿"), (992, "缺货错误"), (993, "指出相关商品行"))
case("draftStaff", "通知逻辑", "notify", 471, "确认通知区分员工与顾客",
     "按不同入参构造员工和顾客通知调用列表，检查通知方法收到预期调用。",
     (491, "发送订单确认"), (500, "员工确认通知"), (502, "按参数决定是否期待顾客通知"), (512, "核对通知调用列表"))
case("totalPlugin", "服务逻辑", "totals", 128, "通过插件重算商品与运费",
     "检查订单总额、运费和税率，并核对商品行单价、总价及折前金额。",
     (167, "订单总价"), (168, "含税运费"), (169, "运费税率"), (184, "商品行总价"), (185, "商品行折前金额"))
case("totalUndiscounted", "服务逻辑", "totals", 650, "运费折扣不改变折前总额",
     "商品 70、运费 10、税率 23%。切换含税和未税录价、运费优惠 0 或 5，核对折前总额的净额与含税金额。",
     (644, "含税录价时总额 80"), (646, "未税录价时总额 98.40"),
     (649, "两种运费折扣"), (700, "调用插件重算"), (707, "断言折前金额包含净额和含税额"))

case("cancelInput", "接口", "cancel", 33, "取消接口调用校验和取消服务",
     "检查正常请求无错误，确认校验与取消服务接收到该订单，实际操作由替身接管。",
     (45, "请求取消订单"), (50, "校验一次"), (51, "调用取消服务"))
case("cancelPermission", "接口", "cancel", 126, "操作人缺少渠道权限",
     "员工无该渠道操作权限时拒绝请求。",
     (142, "请求取消订单"), (145, "返回无权限"))
case("cancelRepeat", "服务逻辑", "orderClean", 77, "订单已取消时不可重复取消",
     "把订单状态改为已取消，调用校验，要求返回不可取消订单错误。",
     (82, "订单已取消"), (85, "再次取消应校验失败"), (88, "检查订单错误码"))
case("cancelRelease", "服务逻辑", "orderActions", 589, "取消后撤销库存分配",
     "实际调用取消服务，检查取消事件和已取消状态，并再次确认没有正数库存分配。",
     (599, "取消前存在库存分配"), (609, "生成取消事件"), (611, "变为已取消"), (612, "不再有已分配的库存"))
case("cancelCards", "接口", "cancel", 92, "取消含礼品卡订单时停用卡",
     "取消前卡已激活，之后变为停用并有停用事件。",
     (104, "原卡已激活"), (122, "卡已停用"), (123, "记录停用事件"))
case("refundPartial", "接口", "refund", 34, "部分退款并写入退款履约记录",
     "核对部分退款状态、订单事件金额、退款履约金额及退款通知，并确认没有发送全额退款事件。",
     (51, "提交退款"), (58, "部分退款状态"), (68, "记录退款金额"),
     (74, "退款履约金额"), (78, "发出退款通知"), (80, "没有全额退款通知"))
case("refundFull", "接口", "refund", 86, "全额退款并通知",
     "核对全额退款状态、退款履约金额及全额退款事件。",
     (114, "全额退款状态"), (128, "金额为全部已支付款项"), (133, "发出全额退款通知"))
case("refundGift", "接口", "refund", 210, "含礼品卡时拒绝此退款路径",
     "不返回订单，错误码为 CANNOT_REFUND。",
     (222, "没有返回订单"), (224, "不允许退款"))
case("refundBlocked", "服务逻辑", "orderClean", 14, "支付记录不可退款",
     "构造不允许退款的支付记录，检查校验拒绝并标记 payment 字段。",
     (16, "不允许退款"), (17, "校验抛出异常"), (19, "核对支付错误码"))
case("refundGateway", "网关替身", "gateway", 220, "向模拟网关提交部分退款",
     "验证模拟网关收到一次退款调用，支付状态为部分退款，返回交易的金额、类型及币种一致。",
     (234, "只调用一次网关"), (239, "支付状态已更新"), (240, "核对交易金额"), (241, "交易类型为退款"))

PC = ".pre-commit-config.yaml"
TOOL = "pyproject.toml"
WF = ".github/workflows/"
LIN = WF + "linters.yaml"
UNIT = WF + "tests.yaml"
E2E = WF + "e2e.yml"
GQL = WF + "graphql-inspector.yml"
SC = WF + "test-semgrep-rules.yml"

rule("precommit", "持续集成", "提交前检查与 CI",
     "拉取请求与 main 推送会运行 pre-commit。部分钩子会直接修复文件，执行前应先保留本地改动。",
     "uv run pre-commit run --all-files --show-diff-on-failure",
     (LIN, 4, "拉取请求触发"), (LIN, 6, "main 推送触发"), (LIN, 55, "CI 运行全部钩子"), (PC, 4, "全局排除范围"))
rule("ruff", "Lint", "Ruff 代码检查与格式化",
     "目标 Python 3.12。检查异步、导入、日志、pytest 等问题。忽略清单包含 E501。提交钩子开启自动修复并运行格式化。",
     "uv run pre-commit run ruff --all-files",
     (PC, 20, "Ruff 钩子"), (PC, 21, "自动修复"), (PC, 22, "格式化钩子"),
     (TOOL, 276, "Python 版本"), (TOOL, 279, "启用规则列表"), (TOOL, 302, "忽略清单"), (TOOL, 319, "忽略行长度检查"))
rule("mypy", "静态检查", "mypy 类型检查",
     "启用 Django 与 Pydantic 插件，检查无类型注解的函数体。钩子排除测试和 vendored，迁移模块单独忽略错误。",
     "uv run pre-commit run mypy --all-files",
     (PC, 27, "mypy 钩子"), (PC, 30, "排除目录"), (TOOL, 247, "检查未注解函数"),
     (TOOL, 257, "插件列表"), (TOOL, 267, "迁移模块覆盖范围"), (TOOL, 268, "该范围忽略错误"))
rule("schema", "接口契约", "GraphQL 定义和实现保持一致",
     "用 Django 导出接口定义，与仓库中的 schema.graphql 做文本比较。涉及 .graphql 的拉取请求另由 GraphQL Inspector 对照基线。",
     "uv run pre-commit run gql-schema-check --all-files",
     (PC, 75, "接口模型校验"), (PC, 78, "生成并比较接口定义"),
     (GQL, 5, "Inspector 触发范围"), (GQL, 22, "对照目标分支的接口定义"))
rule("migrations", "数据库", "模型变更缺少数据库迁移",
     "models.py 变化时，Django 以检查模式判断是否漏了迁移文件。该钩子不应用迁移。",
     "uv run pre-commit run migrations-check --all-files",
     (PC, 66, "迁移检查"), (PC, 69, "只检查，不写迁移文件"), (PC, 70, "模型文件匹配范围"))
rule("semgrep", "静态检查", "Semgrep 项目规则与规则自测",
     "项目使用 .semgrep 中的 8 份规则。扫描时排除规则目录本身，命中时返回错误。相关配置变化时另有工作流运行规则示例测试。",
     "uv run pre-commit run semgrep --all-files",
     (PC, 40, "启用扫描"), (PC, 46, "规则目录"), (PC, 49, "排除规则测试代码"), (PC, 51, "命中时返回错误"),
     (SC, 10, "规则文件变化触发自测"), (SC, 51, "进入 .semgrep 目录"), (SC, 52, "运行规则测试"))
rule("dependencies", "依赖", "导入依赖与锁文件",
     "deptry 检查 Python 依赖声明与实际使用情况。另有 uv-lock 钩子维护依赖锁文件。",
     "uv run pre-commit run deptry --all-files", (PC, 35, "依赖检查"), (PC, 62, "锁文件钩子"))
rule("whitespace", "Lint", "文件尾与多余空白",
     "检查行尾空白与文件末尾换行，编译邮件模板等目录有排除配置。",
     "uv run pre-commit run trailing-whitespace --all-files",
     (PC, 10, "清理行尾空白"), (PC, 11, "排除已编译邮件模板"), (PC, 13, "处理文件结尾"))
rule("pytest", "持续集成", "pytest 常规用例与数据库查询量",
     "先判断变动是否需要测试。常规套件排除 e2e，使用 PostgreSQL 和 Valkey 环境，记录数据库查询基准并在拉取请求比较。",
     'uv run pytest --reuse-db -m "not e2e"',
     (TOOL, 169, "测试设置"), (TOOL, 178, "测试目录"), (UNIT, 66, "判断变更范围"),
     (UNIT, 177, "排除端到端标记"), (UNIT, 180, "生成数据库查询基准"), (UNIT, 213, "拉取请求比较查询量"))
rule("e2e", "持续集成", "端到端业务场景",
     "单独运行带 e2e 标记的用例。支持手动、定时和拉取请求触发。测试步骤受变更检测控制，并使用 PostgreSQL 服务。",
     'uv run pytest -m "e2e"', (E2E, 4, "手动运行"), (E2E, 7, "定时运行"), (E2E, 8, "拉取请求"),
     (E2E, 28, "PostgreSQL 版本"), (E2E, 64, "运行条件"), (E2E, 66, "仅执行端到端场景"))

# Paths intentionally mirror this checkout, including the YAML fixture names.
for suffix, line, title, summary in [
    ("correctness/django/django-queryset-filter-without-assignment", 2, "筛选后的查询集必须被使用",
     "提示调用 filter 后丢弃结果的情形。规则明确说明类型识别有限，命中仍需复核。"),
    ("best-practice/add-index-concurrently", 2, "迁移中并发创建索引",
     "提示在迁移中改用并发建索引的写法。"),
    ("correctness/django/django-migration-wrong-app-config", 2, "迁移所属应用一致",
     "对照迁移的第一个依赖，提示 get_app_config 中可能写错的应用名。"),
    ("correctness/django/django-no-default-token-generator", 4, "令牌生成器遵循项目配置",
     "检查直接使用 Django 默认令牌生成器的写法。"),
    ("correctness/celery/celery-migration-task-missing-dedicated-queue", 2, "数据迁移任务进入专用队列",
     "检查迁移任务的装饰器是否声明专用队列。"),
    ("correctness/celery/task-logger-without-suffix", 2, "Celery 日志命名空间",
     "提示任务日志使用独立命名空间，避免影响同模块其他调用。"),
    ("security/logging/exception-object-in-logger-extra", 2, "日志附加信息不直接存异常对象",
     "检查向日志 extra 直接传入异常对象的写法。"),
    ("security/requests/no-use-requests-lib", 2, "HTTP 请求使用统一客户端",
     "检查直接使用 requests 的代码，项目规则要求通过 HTTPClient 发送。"),
]:
    path = ".semgrep/" + suffix + ".yaml"
    refs = [(path, line, "规则标识")]
    if suffix.endswith("filter-without-assignment"):
        refs += [(path, 20, "匹配筛选表达式"),
                 (path, 22, "赋值场景例外"), (path, 26, "返回结果场景例外")]
    rule("semgrep-" + suffix.split("/")[-1], "Semgrep", title, summary,
         "uv run pre-commit run semgrep --all-files", *refs)

if __name__ == "__main__":
    result = {"pin": PIN, "tests": TESTS, "rules": RULES}
    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"{len(TESTS)} test definitions, {len(RULES)} quality rules, {OUT.name}")
