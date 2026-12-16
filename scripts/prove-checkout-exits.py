"""Probe checkout entry, payment exits and preorder limits separately from the ordinary stock experiment.

The checkout service, error mapping, row locks and writes come from pinned Saleor.
Use a disposable PostgreSQL cluster. Never use a configured payment provider.
"""
import argparse
import json
import logging
from pathlib import Path
import runpy
import sys
import tempfile
import traceback

from saleor_database import postgres
from saleor_env import pin, prepare, root

HERE = Path(__file__).resolve()
BASE = runpy.run_path(str(HERE.with_name("prove-branches.py")))
expect, digest = BASE["expect"], BASE["digest"]
MISSING = ("missing-before", "missing-after")
PAYMENT = ("inactive", "confirm", "refunding", *MISSING)
MIXED = ("mixed", "quota-race")
CASES = [
    *(("payment", branch) for branch in PAYMENT),
    ("transaction", "preorder"),
    ("transaction", "channel-limit"),
    ("transaction", "global-limit"),
    *((path, branch) for path in ("transaction", "payment") for branch in MIXED),
]


class ExitObservation(BASE["Observation"]):
    def __init__(self, session, path, branch):
        # Reuse the ordinary request harness including its order ID/number checks.
        super().__init__(session, path, "success" if branch in ("preorder", "mixed") else branch)
        self.id = f"{path}-{branch}"
        self.exit = branch
        self.post_payment = self.refund_ongoing = None
        self.lookup_found = None
        self.listing = self.quota_check = self.quota_result = self.quota_lock = None
        if branch not in PAYMENT:
            self.add_preorder()

    def add_preorder(self):
        from saleor.checkout.models import CheckoutLine
        from saleor.product.models import ProductVariantChannelListing
        data = self.data
        mixed = self.exit in MIXED
        stock = data.other_stock if mixed else data.stock
        variant = stock.product_variant
        variant.is_preorder = True
        variant.preorder_global_threshold = 1 if self.exit == "global-limit" else 7
        variant.save(update_fields=["is_preorder", "preorder_global_threshold"])
        self.listing = ProductVariantChannelListing.objects.get(variant=variant, channel=data.checkout.channel)
        self.listing.preorder_quantity_threshold = 1 if self.exit == "channel-limit" else 7
        self.listing.save(update_fields=["preorder_quantity_threshold"])
        if mixed:
            CheckoutLine.objects.create(checkout=data.checkout, variant=variant, quantity=2, currency="USD")
            if data.payment:
                data.payment.total = 40
                data.payment.save(update_fields=["total"])

    def snapshot(self):
        from saleor.payment import TransactionKind
        from saleor.warehouse.models import PreorderAllocation, PreorderReservation, Reservation
        data = self.data
        current = BASE["snapshot"](data)
        if data.payment:
            data.payment.refresh_from_db()
            current["paymentActive"] = data.payment.is_active
            current["pendingRefunds"] = data.payment.transactions.filter(
                kind=TransactionKind.REFUND_ONGOING, is_success=True).count()
        if self.listing:
            self.listing.refresh_from_db()
            allocs = PreorderAllocation.objects.filter(product_variant_channel_listing=self.listing)
            current.update(
                channelLimit=self.listing.preorder_quantity_threshold,
                globalLimit=self.listing.variant.preorder_global_threshold,
                preorderCount=allocs.count(),
                preorderQuantity=sum(allocs.values_list("quantity", flat=True)),
                quotaReserved=sum(PreorderReservation.objects.filter(product_variant_channel_listing=self.listing)
                                  .values_list("quantity_reserved", flat=True)),
                preorderStockReserved=sum(Reservation.objects.filter(stock__product_variant=self.listing.variant)
                                     .values_list("quantity_reserved", flat=True)),
            )
        return current

    def gateway(self, **kwargs):
        from saleor.payment import TransactionKind
        from saleor.payment.models import Transaction
        txn = super().gateway(**kwargs)
        payment = kwargs["payment"]
        if self.exit == "inactive":
            type(payment).objects.filter(pk=payment.pk).update(is_active=False)
            self.trace.append("deactivatePayment")
        elif self.exit == "confirm":
            txn.action_required = True
            txn.action_required_data = {"step": "verify"}
            self.trace.append("requireAction")
        elif self.exit == "refunding":
            Transaction.objects.create(payment=payment, currency=payment.currency, kind=TransactionKind.REFUND_ONGOING,
                                       is_success=True, gateway_response={})
            self.trace.append("registerRefund")
        return txn

    def remove_checkout(self):
        """A separate connection deletes only this generated checkout without creating an order."""
        from django.db import connections, transaction
        from saleor.checkout.models import Checkout
        alias = "probe_cleanup"
        if alias in connections:
            raise RuntimeError("Unexpected connection alias")
        connections.databases[alias] = connections["default"].settings_dict.copy()
        try:
            with transaction.atomic(using=alias):
                with connections[alias].cursor() as cursor:
                    cursor.execute("SET LOCAL lock_timeout = '1500ms'")
                    cursor.execute("SET LOCAL statement_timeout = '5s'")
                _, removed = Checkout.objects.using(alias).filter(pk=self.data.checkout.pk).delete()
                expect(removed.get(Checkout._meta.label), 1, "checkout deletion")
        finally:
            connections[alias].close()
            del connections[alias]
            del connections.databases[alias]
        self.trace.append("checkoutRemoved")

    def sql(self, execute, statement, params, many, context):
        from psycopg import errors, sql
        if (self.exit in MISSING and "reserve" in self.trace and "checkoutRemoved" not in self.trace
                and 'FROM "checkout_checkout"' in statement and 'FOR UPDATE' in statement
                and ("gateway" in self.trace) == (self.exit == "missing-after")):
            self.remove_checkout()
        lock = self.listing and f'FOR UPDATE OF "{self.listing._meta.db_table}"' in statement
        if lock and self.exit == "quota-race":
            # Independent session changes only the limit, not the checkout or the order.
            table = sql.Identifier(self.listing._meta.db_table)
            update = sql.SQL("UPDATE {} SET preorder_quantity_threshold=1 "
                             "WHERE id=%s AND preorder_quantity_threshold=7").format(table)
            expect(self.peer.execute(update, [self.listing.pk]).rowcount, 1, "competing channel update")
            self.trace.append("quotaCommitted")
        result = super().sql(execute, statement, params, many, context)
        if lock:
            probe = sql.SQL("SELECT 1 FROM {} WHERE id=%s FOR UPDATE NOWAIT").format(
                sql.Identifier(self.listing._meta.db_table))
            try:
                self.peer.execute(probe, [self.listing.pk])
            except errors.LockNotAvailable as exc:
                self.quota_lock = exc.sqlstate
            expect(self.quota_lock, "55P03", "channel listing row locked")
            self.trace.append("lockQuota")
        if statement.startswith('INSERT INTO "warehouse_preorderallocation" '):
            self.trace.append("insertPreorder")
        return result

    def profile(self, frame, event, result):
        if (event == "return" and frame.f_code.co_name == "commit"
                and frame.f_globals.get("__name__") == "django.db.backends.base.base"
                and frame.f_locals["self"].alias == "probe_cleanup"):
            return  # Logged separately as checkoutRemoved after the peer commits.
        super().profile(frame, event, result)
        if event not in ("call", "return"):
            return
        module, name = frame.f_globals.get("__name__"), frame.f_code.co_name
        if module == "saleor.order.models" and name == "get_by_checkout_token" and event == "return":
            self.lookup_found = result is not None
            self.trace.append("lookupOrder")
        if module == "saleor.checkout.complete_checkout" and event == "return":
            if name == "_is_refund_ongoing":
                self.refund_ongoing = result
                self.trace.append("refundOngoing" if result else "noRefund")
            if name == "complete_checkout_post_payment_part" and result is not None:
                order, action, data = result
                self.post_payment = dict(order=order is not None, actionRequired=action, actionData=data)
                self.trace.append("postPaymentResult")
        if module == "saleor.warehouse.availability" and name == "check_preorder_threshold_bulk" and event == "return":
            values = frame.f_locals
            self.quota_check = dict(requested=values["quantity"], channel=values["available_channel_quantity"],
                                    globalAvailable=values["global_availability"], passed=not values["insufficient_stocks"])
            self.trace.append("quotaPassed" if self.quota_check["passed"] else "quotaFailed")
        if module == "saleor.warehouse.management":
            if name == "allocate_preorders" and event == "call":
                self.trace.append("allocatePreorders")
            if name == "_create_preorder_allocation" and event == "return" and result is not None:
                allocation, missing = result
                self.quota_result = dict(channel=frame.f_locals["channel_availability"],
                                         globalAvailable=frame.f_locals.get("global_availability"),
                                         allocated=allocation.quantity if allocation else None,
                                         shortage=missing.available_quantity if missing else None,
                                         lockState=self.quota_lock)
                self.trace.append("quotaRejected" if missing else "quotaReady")

    def run(self, document):
        before = self.snapshot()
        response = self.request(document)
        after = self.snapshot()
        return dict(id=self.id, path=self.path, branch=self.exit, before=before, after=after, response=response,
                    trace=self.trace, precheck=self.precheck, allocation=self.allocation, failure=self.failure,
                    quotaCheck=self.quota_check, quotaResult=self.quota_result,
                    postPayment=self.post_payment, refundOngoing=self.refund_ongoing, lookupFound=self.lookup_found)


def verify(case):
    name, payment = case["branch"], case["path"] == "payment"
    mixed, race = name in MIXED, name == "quota-race"
    early = name in ("channel-limit", "global-limit")
    success = name in ("preorder", "mixed")
    before = dict(quantity=7, quantityAllocated=0, allocationCount=0, allocationQuantity=0,
                  orderCount=0, orderLineCount=0, orderStatus=None, checkoutExists=True,
                  checkoutProcessing=False, reservationQuantity=0)
    if payment:
        before.update(paymentActive=True, pendingRefunds=0)
    if name not in PAYMENT:
        before.update(channelLimit=1 if name == "channel-limit" else 7,
                      globalLimit=1 if name == "global-limit" else 7,
                      preorderCount=0, preorderQuantity=0, quotaReserved=0, preorderStockReserved=0)
    expect(case["before"], before, "initial rows")
    after = before.copy()
    if success:
        after.update(orderCount=1, orderLineCount=2 if mixed else 1,
                     orderStatus="unfulfilled" if payment else "unconfirmed",
                     checkoutExists=False, preorderCount=1, preorderQuantity=2)
        if mixed:
            after.update(quantityAllocated=2, allocationCount=1, allocationQuantity=2)
    elif race:
        after.update(channelLimit=1)
        if payment:
            after.update(reservationQuantity=2, preorderStockReserved=2)
    elif name in MISSING:
        after.update(checkoutExists=False)
    elif payment:
        after.update(reservationQuantity=2, paymentActive=name != "inactive", pendingRefunds=int(name == "refunding"))
    expect(case["after"], after, "committed rows")
    expect(case["lookupFound"], False if name in MISSING else None, "order lookup")
    expect(case["precheck"], dict(requested=2, available=7, passed=True) if mixed or name in PAYMENT else None,
           "ordinary precheck")
    expect(case["allocation"], dict(
        lockedQuantity=7, alreadyAllocated=0, reserved=0, available=7, requested=2,
        candidateQuantity=2, allocations=[2], shortages=[], lockState="55P03",
    ) if mixed else None, "ordinary allocation")
    expect(case["quotaCheck"], dict(
        requested=2, channel=before["channelLimit"], globalAvailable=before["globalLimit"], passed=not early,
    ) if name not in PAYMENT else None, "preorder precheck")
    expect(case["quotaResult"], dict(
        channel=after["channelLimit"], globalAvailable=None if race else 7, lockState="55P03",
        allocated=2 if success else None, shortage=1 if race else None,
    ) if success or race else None, "preorder return under lock")
    expect(case["failure"], dict(type="InsufficientStock", code="insufficient_stock",
                                 availableQuantity=1, hasOrderLine=False) if race or early else None, "stock exception")
    confirm = name == "confirm"
    expect(case["postPayment"], dict(order=success, actionRequired=confirm, actionData={"step": "verify"} if confirm else {})
           if payment and name in ("confirm", "refunding", "mixed") else None, "post-payment return")
    expect(case["refundOngoing"], (name == "refunding") if payment and (mixed or name == "refunding") else None,
           "refund check or short-circuit")
    payload = case["response"]
    expect((payload["status"], payload["order"], payload["confirmationNeeded"]), (200, success, confirm), "response")
    code = "INACTIVE_PAYMENT" if name == "inactive" else "INSUFFICIENT_STOCK" if early or race else None
    expect([(e["code"], e["field"]) for e in payload["errors"]], [(code, None)] if code else [], "GraphQL errors")
    expect(case["trace"], expected_events(name, payment), "execution order " + case["id"])


def expected_events(name, payment):
    if name in PAYMENT:
        exits = {
            "inactive": "gateway deactivatePayment failureHandler refundOrVoidRequested commit graphqlErrors",
            "confirm": "gateway requireAction commit postPaymentResult commit",
            "refunding": "gateway registerRefund commit refundOngoing postPaymentResult commit",
            "missing-before": "checkoutRemoved lookupOrder commit",
            "missing-after": "gateway commit checkoutRemoved lookupOrder commit",
        }
        return ("payment precheckPassed reserve commit " + exits[name] + " response").split()
    events = ["payment"] if payment else ["transaction", "insertOrder"]
    if name in ("channel-limit", "global-limit"):
        return events + "insufficientStock quotaFailed failureHandler rollback toValidationError graphqlErrors response".split()
    if name in MIXED:
        events.append("precheckPassed")
    events.append("quotaPassed")
    if payment:
        events += "reserve commit gateway commit noRefund insertOrder".split()
    events += ["insertLine", "allocateStocks"]
    if name in MIXED:
        events += "lockStock allocationReady insertAllocation updateAllocated".split()
    events.append("allocatePreorders")
    if name == "quota-race":
        events += "quotaCommitted lockQuota quotaRejected insufficientStock rollbackSavepoint".split()
        if payment:
            events += "rollbackSavepoint failureHandler refundOrVoidRequested toValidationError commit".split()
        else:
            events += "failureHandler rollback toValidationError".split()
        return events + ["graphqlErrors", "response"]
    events += "lockQuota quotaReady insertPreorder deleteCheckout".split()
    if payment:
        events.append("postPaymentResult")
    return events + "commit orderCreated confirmation response".split()


def annotate(tree, case, inputs):
    def ref(module, line, label):
        name = "saleor/" + module + ".py"
        path = tree / name
        if name not in inputs:
            inputs[name] = digest(path)
        return dict(file=name, line=line, label=label, match=path.read_text(encoding="utf8").splitlines()[line-1].strip())

    def checkout(line, label):
        return ref("checkout/complete_checkout", line, label)

    def stock(line, label):
        return ref("warehouse/management", line, label)

    name, payment = case["branch"], case["path"] == "payment"
    source = [
        ref("graphql/checkout/mutations/checkout_complete", 364, "真实结算入口"),
        checkout(1790, "支付对象路径") if payment else checkout(1777, "交易记录路径"),
    ]
    if payment:
        source.append(checkout(2033, "写入临时预留"))
        if name != "missing-before":
            source.append(checkout(1089, "网关调用点，使用替身"))
    if name == "inactive":
        title = "网关返回后支付失效"
        summary = "模拟网关将支付记录标为停用。刷新后触发失败处理并请求补偿，接口返回 INACTIVE_PAYMENT。两件临时预留仍在。"
        source += [checkout(1947, "刷新支付"), checkout(1949, "处理失败"), checkout(1958, "错误码"),
                   checkout(2072, "请求退款或撤销，使用替身")]
    elif name == "confirm":
        title = "等待支付确认"
        summary = "模拟网关要求额外确认，支付后处理返回确认数据，未检查退款状态。接口要求确认，无订单、无错误。仍有两件临时预留。"
        source += [checkout(1179, "读取确认要求"), checkout(1181, "保留确认数据"),
                   checkout(1191, "短路跳过建单"), checkout(1232, "返回支付状态"),
                   ref("graphql/checkout/mutations/checkout_complete", 381, "映射确认标记")]
    elif name == "refunding":
        title = "退款处理中"
        summary = "模拟网关登记一条成功的 REFUND_ONGOING 交易。查询返回真，跳过建单。接口无订单、无错误，也不要求确认。仍有两件临时预留。"
        source += [checkout(1239, "查询退款交易"), checkout(1191, "跳过建单"), checkout(1232, "返回支付状态")]
    elif name in MISSING:
        first = name == "missing-before"
        title = "网关调用前结算单消失" if first else "网关返回后结算单消失"
        summary = ("尚未调用网关。" if first else "已调用模拟网关。") + (
            "独立连接删除测试结算单及关联预留，没有建单。重读为空，按令牌也未找到订单。接口无订单、无错误，未要求确认。")
        line = 1927 if first else 1967
        source += [checkout(line, "重读结算单为空"), checkout(line+1, "按令牌查订单"),
                   ref("order/models", 51, "只查非草稿订单，可能返回空"), checkout(line+2, "提前返回")]
    else:
        source += [ref("product/models", 372, "预购配置接口已移除，实验在数据库中预置标记"),
                   ref("warehouse/availability", 187, "有预购行才核对额度"),
                   ref("warehouse/availability", 512, "渠道上限"), ref("warehouse/availability", 529, "全局上限")]
        if name in ("channel-limit", "global-limit"):
            title = ("渠道" if name == "channel-limit" else "全局") + "预购额度不足"
            summary = "预购两件，一项上限为 1，另一项为 7。预检即抛出缺额异常，明细保留可用量 1。未进入分配，建单事务回滚。"
            source += [ref("warehouse/availability", 538, "抛出预检异常"), checkout(1848, "包装校验错误")]
        else:
            source += [stock(123, "无普通库存行时跳过普通分配"), stock(826, "锁定规格渠道记录"),
                       stock(892, "试分配预购额度")]
            if name == "quota-race":
                title = "普通分配写入后，预购额度降至 1"
                summary = ("普通和预购各两件。另一连接在预购锁前把渠道上限从 7 改为 1。已写入的普通分配也被撤销，订单未保留。"
                           + ("两行各两件临时预留仍在，已调用模拟补偿入口。" if payment else "外层建单事务回滚。"))
                source += [stock(942, "返回空分配和缺额 1"), stock(906, "预购服务抛错"),
                           checkout(1208 if payment else 1698, "调用方处理缺额"),
                           checkout(1216 if payment else 1848, "包装校验错误")]
            else:
                if name == "mixed":
                    title = "普通和预购商品一起建单"
                    summary = "普通行写入 Allocation 并增加两件已分配量。预购行单独写入两件 PreorderAllocation。一个订单包含两行。"
                else:
                    title = "仅预购商品，跳过普通分配"
                    summary = "普通分配服务提前返回。预购写入一条两件的 PreorderAllocation，未新增普通分配，实物库存保持 7 件。"
                source += [stock(954, "核对全局余额"), stock(960, "构造预购分配"), stock(909, "批量保存")]
    case.update(title=title, summary=summary, source=source, ok=True)


class EntryObservation(BASE["Observation"]):
    """Repeat a real mixed checkout or prepare a missing/empty checkout before the request."""

    def __init__(self, session, name, prior):
        # The base initializer would always make a fresh checkout, losing the token on a retry.
        self.peer = session
        self.data = prior.data if prior else BASE["LOCKS"]["fixture"]()
        self.prior = prior
        self.name = name
        self.branch = "success" if name == "retry" else name
        self.trace = []
        self.lookup = None
        self.found = self.line_count = self.unavailable = None
        from saleor.checkout.models import Checkout, CheckoutLine
        if name == "channel":
            channel = self.data.checkout.channel
            expect(type(channel).objects.filter(pk=channel.pk, is_active=True).update(is_active=False), 1, "channel")
        elif name == "missing":
            _, removed = Checkout.objects.filter(pk=self.data.checkout.pk).delete()
            expect(removed.get(Checkout._meta.label), 1, "absent checkout")
        elif name == "empty":
            _, removed = CheckoutLine.objects.filter(checkout=self.data.checkout).delete()
            expect(removed.get(CheckoutLine._meta.label), 1, "empty checkout")

    def snapshot(self):
        from saleor.channel.models import Channel
        from saleor.checkout.models import CheckoutLine
        current = self.prior.snapshot() if self.prior else BASE["snapshot"](self.data)
        current.update(channelActive=Channel.objects.get(pk=self.data.checkout.channel_id).is_active,
                       checkoutLineCount=CheckoutLine.objects.filter(checkout=self.data.checkout).count())
        return current

    def profile(self, frame, event, result):
        super().profile(frame, event, result)
        module, name = frame.f_globals.get("__name__"), frame.f_code.co_name
        if event == "call" and name == "perform_mutation" and module == "saleor.graphql.checkout.mutations.checkout_complete":
            self.trace.append("entry")
        if event != "return":
            return
        if name == "get_checkout" and module == "saleor.graphql.checkout.mutations.utils":
            self.found = result is not None
            self.trace.append("checkoutFound" if self.found else "checkoutMissing")
        if name == "get_by_checkout_token" and module == "saleor.order.models":
            # Django may forward the call through a generated manager method.
            caller = frame.f_back
            while caller and caller.f_code.co_name != "perform_mutation":
                caller = caller.f_back
            expect(caller and type(caller.f_locals.get("e")).__name__, "ValidationError", "lookup after ValidationError")
            self.lookup = result
            self.trace.append("entryLookup")
        if name == "fetch_checkout_lines" and module == "saleor.checkout.fetch":
            self.line_count, self.unavailable = map(len, result)
            self.trace.append("readLines")

    def run(self, document):
        import graphene
        from saleor.order.models import Order
        orders = Order.objects.filter(checkout_token=str(self.data.checkout.pk))
        original = orders.values_list("pk", "number").first()
        before = self.snapshot()
        result = self.request(document)
        after = self.snapshot()
        expect(orders.values_list("pk", "number").first(), original, "order identity unchanged")
        expect((self.lookup.pk, self.lookup.number) if self.lookup else None, original, "original order lookup")
        # The NOT_FOUND message includes the checkout's generated global ID.
        for error in result["errors"]:
            gid = graphene.Node.to_global_id("Checkout", self.data.checkout.pk)
            error["message"] = error["message"].replace(gid, "<checkout-id>")
        return dict(id="entry-" + self.name, branch=self.name, before=before, after=after, response=result,
                    trace=self.trace, entry=dict(checkoutFound=self.found,
                        orderFound=self.lookup is not None if "entryLookup" in self.trace else None,
                        lineCount=self.line_count, unavailableCount=self.unavailable,
                        previousRequest=self.prior.id if self.prior else None))


def verify_entry(case):
    name, entry, state, response = case["branch"], case["entry"], case["before"], case["response"]
    previous, empty = name in ("retry", "channel"), name == "empty"
    errors = {"retry": [], "channel": [("CHANNEL_INACTIVE", "channel")],
              "missing": [("NOT_FOUND", "id")], "empty": [("NO_LINES", "lines")]}
    expect(state, case["after"], "unchanged rows after entry check")
    expect(state["checkoutExists"], empty, "checkout visibility")
    expect(state["checkoutLineCount"], 0, "no checkout lines")
    expect(state["channelActive"], name != "channel", "channel state")
    for field in ("orderCount", "allocationCount"):
        expect(state[field], int(previous), field)
    for field in ("quantityAllocated", "allocationQuantity", "orderLineCount"):
        expect(state[field], 2 if previous else 0, field)
    if previous:
        expect((state["preorderCount"], state["preorderQuantity"]), (1, 2), "original preorder allocation")
    expect(entry, dict(checkoutFound=empty, orderFound=None if empty else previous, lineCount=0 if empty else None,
                       unavailableCount=0 if empty else None, previousRequest="transaction-mixed" if previous else None),
           "entry observations")
    expect((response["status"], response["order"], response["confirmationNeeded"]), (200, name == "retry", False),
           "entry response")
    expect([(e["code"], e["field"]) for e in response["errors"]], errors[name], "entry error " + name)
    if name == "missing":
        expect(response["errors"][0]["message"], "Couldn't resolve to a node: <checkout-id>", "redacted ID")
    events = ["checkoutFound", "readLines"] if empty else ["checkoutMissing", "entryLookup"]
    expect(case["trace"], ["entry", *events, *(["graphqlErrors"] if errors[name] else []), "response"],
           "entry trace " + name)


def annotate_entry(tree, case, inputs):
    name = case["branch"]
    path = "saleor/graphql/checkout/mutations/checkout_complete.py"
    inputs[path] = digest(tree / path)
    lines = (tree / path).read_text(encoding="utf8").splitlines()
    refs = [(262, "读取结算单")]
    if name == "empty":
        title = "结算单没有商品行"
        summary = "找到了结算单，返回的商品行和不可用规格列表均为空。接口在 lines 字段返回 NO_LINES，未进入支付分流。"
        refs += [(305, "读取商品行"), (320, "商品行为空"), (325, "商品行校验错误")]
    else:
        refs += [(265, "捕获查找异常"), (273, "按结算令牌查找已有订单")]
        if name == "retry":
            title = "再次提交，返回原订单"
            summary = "重用混合订单成功请求的结算单 ID。查到原订单，返回的 ID 和编号与首次一致。普通和预购分配均未增加。"
            refs += [(275, "检查渠道状态"), (288, "复用已有订单")]
        elif name == "channel":
            title = "已有订单的渠道已停用"
            summary = "将同一订单的渠道停用后重试。按令牌查到原订单，接口在 channel 字段返回 CHANNEL_INACTIVE。订单和两种分配仍在。"
            refs += [(275, "原订单渠道已停用"), (280, "拒绝返回已有订单")]
        else:
            title = "结算单和订单都不存在"
            summary = "请求开始前已删除测试结算单。按令牌也未查到订单，重新抛出原校验错误。接口在 id 字段返回 NOT_FOUND。"
            refs.append((292, "重新抛出查找错误"))
    case.update(title=title, summary=summary, ok=True, source=[
        dict(file=path, line=line, label=label, match=lines[line-1].strip()) for line, label in refs
    ])


def collect(tree, url, document, migrations, django_version):
    import psycopg
    from django.db import connection
    from django.urls import reverse
    inputs, cases = {}, []
    with psycopg.connect(url, autocommit=True) as peer:
        peer.execute("SET lock_timeout = '1500ms'")
        peer.execute("SET statement_timeout = '5000ms'")
        with connection.cursor() as cursor:
            cursor.execute("SELECT pg_backend_pid(), current_setting('server_version'), current_database()")
            pid, version, db = cursor.fetchone()
        other_pid, other_db = peer.execute("SELECT pg_backend_pid(), current_database()").fetchone()
        expect(pid != other_pid and db == other_db, True, "independent PostgreSQL sessions")
        mixed = None
        for path, branch in CASES:
            print("Checking checkoutComplete", path, branch, flush=True)
            probe = ExitObservation(peer, path, branch)
            case = probe.run(document)
            if case["id"] == "transaction-mixed":
                mixed = probe
            verify(case)
            annotate(tree, case, inputs)
            cases.append(case)
        for branch in ("retry", "channel", "missing", "empty"):
            print("Checking checkoutComplete entry", branch, flush=True)
            prior = mixed if branch in ("retry", "channel") else None
            case = EntryObservation(peer, branch, prior).run(document)
            verify_entry(case)
            annotate_entry(tree, case, inputs)
            cases.append(case)
    return dict(
        pin=pin, engine="PostgreSQL " + version, django=django_version, migrations=migrations,
        runner=HERE.relative_to(root).as_posix(), runnerHash=digest(HERE),
        helpers={"scripts/" + name: digest(HERE.with_name(name)) for name in (
            "prove-branches.py", "prove-quality.py", "prove-locks.py", "saleor_env.py", "saleor_database.py",
        )},
        inputs=inputs, ok=True, request=document, endpoint=reverse("api"), cases=cases,
        scope="独立 PostgreSQL，Django 测试客户端提交 checkoutComplete。有商品时每行两件，单仓、无需配送、无券。"
              "模拟网关、退款或撤销入口、通知和邮件。无实际资金或发货动作。"
              "固定版本已移除预购配置接口，预购标记及上限由 ORM 预置。",
        method="记录真实函数返回、异常、HTTP 响应和请求前后的数据库状态。"
               "在锁定查询前由独立连接提交变更。55P03 表示此后无法立即重新取得同一行的锁。"
               "确认数据取自支付后处理函数，GraphQL 请求只查询确认标记。重试沿用混合订单的结算单 ID，记录中已隐去 ID。"
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", type=Path, required=True)
    pg_bin = parser.parse_args().pg_bin.resolve(strict=True)
    payload = json.loads(BASE["INTERFACES"].read_text(encoding="utf8"))
    expect(payload["pin"], pin, "query revision")
    document = payload["ops"]["checkoutComplete"]["request"]
    expect(" ".join(document.split()),
           "mutation CheckoutComplete($id: ID) { checkoutComplete(id: $id) { "
           "order { id number } confirmationNeeded errors { field code message } } }", "approved request")
    logging.disable(logging.CRITICAL)
    with tempfile.TemporaryDirectory(dir=root/"output", prefix="checkout-exits-") as scratch:
        tree = BASE["QUALITY"]["fresh_source"](Path(scratch), {})
        with postgres(pg_bin) as url:
            prepare(tree, database=url, tests=True)
            import django
            django.setup()
            import saleor.urls
            from django.db import connections
            try:
                expect(Path(saleor.urls.__file__).is_relative_to(tree), True, "import archive only")
                for db in connections.all():
                    expect(db.settings_dict["HOST"], "127.0.0.1", "isolated database host")
                    expect(str(db.settings_dict["PORT"]), url.rsplit(":", 1)[1].split("/")[0], "isolated port")
                print("Applying migrations in a fresh database", flush=True)
                result = collect(tree, url, document, BASE["LOCKS"]["migrate"](), django.get_version())
            finally:
                connections.close_all()
    dest = root/"vendor/saleor-checkout-exits.json"
    dest.write_text(json.dumps(result, ensure_ascii=False, indent=2)+"\n", encoding="utf8", newline="\n")
    print(result["engine"], result["migrations"], "migrations,", len(result["cases"]), "GraphQL requests")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        frames = traceback.extract_tb(exc.__traceback__)[-8:]
        print(" > ".join(f"{Path(t.filename).name}:{t.lineno}" for t in frames), file=sys.stderr)
        print(type(exc).__name__, str(exc) if type(exc) is AssertionError else "", file=sys.stderr)
        sys.exit(1)
