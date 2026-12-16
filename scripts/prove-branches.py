"""Replay checkoutComplete over Django's in-process HTTP client.

Run only against a pinned Git archive and a brand new PostgreSQL cluster.
No application server, working Saleor tree, or external payment service is used.
"""
import argparse
from contextlib import ExitStack
from importlib import import_module
import json
import logging
from pathlib import Path
import runpy
import sys
import tempfile
import traceback
from types import SimpleNamespace
from unittest.mock import patch

from saleor_database import postgres
from saleor_env import pin, prepare, root

HERE = Path(__file__).resolve()
LOCKS = runpy.run_path(str(HERE.with_name("prove-locks.py")))
QUALITY = runpy.run_path(str(HERE.with_name("prove-quality.py")))
INTERFACES = root / "vendor/saleor-interfaces.json"
digest = QUALITY["digest"]
expect = LOCKS["expect"]


def snapshot(data):
    """Only rows for this scenario, after the request transaction has exited."""
    from saleor.checkout.models import Checkout
    from saleor.order.models import Order, OrderLine
    from saleor.warehouse.models import Allocation, Reservation, Stock
    stock = Stock.objects.get(pk=data.stock.pk)
    orders = Order.objects.filter(checkout_token=str(data.checkout.pk))
    checkout = Checkout.objects.filter(pk=data.checkout.pk)
    quantities = list(Allocation.objects.filter(stock=stock).values_list("quantity_allocated", flat=True))
    reservations = list(Reservation.objects.filter(stock=stock).values_list("quantity_reserved", flat=True))
    return dict(
        quantity=stock.quantity, quantityAllocated=stock.quantity_allocated,
        allocationCount=len(quantities), allocationQuantity=sum(quantities),
        orderCount=orders.count(), orderLineCount=OrderLine.objects.filter(order__in=orders).count(),
        orderStatus=orders.values_list("status", flat=True).first(),
        checkoutExists=checkout.exists(), checkoutProcessing=checkout.filter(completing_started_at__isnull=False).exists(),
        reservationQuantity=sum(reservations),
    )


class Observation:
    def __init__(self, session, path, branch):
        self.peer = session
        self.path = path
        self.branch = branch
        self.id = f"{path}-{branch}"
        self.data = LOCKS["fixture"](path == "payment")
        if branch == "shortage":
            type(self.data.stock).objects.filter(pk=self.data.stock.pk).update(quantity=1)
        self.trace = []
        self.precheck = None
        self.allocation = None
        self.failure = None
        self.lock_state = None

    def sql(self, execute, statement, params, many, context):
        """Compete only after precheck, immediately before the actual row lock."""
        stock_query = 'FOR UPDATE OF "warehouse_stock"' in statement
        if stock_query and self.branch == "race":
            from psycopg import sql
            stock = self.data.stock
            update = sql.SQL("UPDATE {} SET quantity = 1 WHERE id = %s AND quantity = 7").format(
                sql.Identifier(stock._meta.db_table),
            )
            expect(self.peer.execute(update, [stock.pk]).rowcount, 1, "competitor update")
            self.trace.append("competitorCommitted")
        result = execute(statement, params, many, context)
        for start, event in [
            ('INSERT INTO "order_order" ', "insertOrder"),
            ('INSERT INTO "order_orderline" ', "insertLine"),
            ('INSERT INTO "warehouse_reservation" ', "reserve"),
            ('INSERT INTO "warehouse_allocation" ', "insertAllocation"),
            ('UPDATE "warehouse_stock" SET "quantity_allocated"', "updateAllocated"),
            ('DELETE FROM "checkout_checkout" ', "deleteCheckout"),
            ('ROLLBACK TO SAVEPOINT', "rollbackSavepoint"),
        ]:
            if statement.startswith(start):
                self.trace.append(event)
        if stock_query:
            from psycopg import errors, sql
            stock = self.data.stock
            attempt = sql.SQL("SELECT 1 FROM {} WHERE id = %s FOR UPDATE NOWAIT").format(
                sql.Identifier(stock._meta.db_table),
            )
            try:
                self.peer.execute(attempt, [stock.pk])
            except errors.LockNotAvailable as exc:
                self.lock_state = exc.sqlstate
            expect(self.lock_state, "55P03", "stock row actually locked")
            self.trace.append("lockStock")
        return result

    def profile(self, frame, event, result):
        """Read Saleor's real local values. Never replace calculations or exceptions."""
        if event not in ("call", "return"):
            return
        module = frame.f_globals.get("__name__")
        name = frame.f_code.co_name
        if event == "call":
            if module == "saleor.checkout.complete_checkout":
                label = {
                    "complete_checkout_with_transaction": "transaction",
                    "complete_checkout_with_payment": "payment",
                    "_complete_checkout_fail_handler": "failureHandler",
                }.get(name)
                if label:
                    self.trace.append(label)
            elif module == "saleor.graphql.checkout.utils" and name == "prepare_insufficient_stock_checkout_validation_error":
                exc = frame.f_locals["exc"]
                self.failure = dict(type=type(exc).__name__, code=exc.code.value,
                                    availableQuantity=exc.items[0].available_quantity,
                                    hasOrderLine=exc.items[0].order_line is not None)
                self.trace.append("toValidationError")
            elif module == "saleor.warehouse.management" and name == "allocate_stocks":
                self.trace.append("allocateStocks")
            elif module == "saleor.warehouse.management" and name == "decrease_stock":
                self.trace.append("decreaseStock")
            elif module == "saleor.core.exceptions" and name == "__init__" and type(frame.f_locals["self"]).__name__ == "InsufficientStock":
                if frame.f_back.f_code.co_name == "check_stock_quantity_bulk":
                    self.trace.append("precheckFailed")
                self.trace.append("insufficientStock")
            elif module == "saleor.graphql.core.mutations" and name == "handle_errors":
                self.trace.append("graphqlErrors")
            return
        if module == "django.db.backends.base.base" and name in ("commit", "rollback") and self.trace:
            self.trace.append(name)
        if module == "saleor.warehouse.availability" and name == "check_stock_quantity_bulk":
            values = frame.f_locals
            if "available_quantity" in values:
                self.precheck = dict(requested=values["quantity"], available=values["available_quantity"],
                                     passed=not values["insufficient_stocks"])
                if self.precheck["passed"]:
                    self.trace.append("precheckPassed")
        elif module == "saleor.warehouse.management" and name == "_create_allocations" and result is not None:
            values = frame.f_locals
            stock = values["stocks"][0]
            missing, allocations = result
            self.allocation = dict(
                lockedQuantity=stock.quantity, alreadyAllocated=values["stocks_allocations"].get(stock.pk, 0),
                reserved=values["stocks_reservations"].get(stock.pk, 0),
                available=values["quantity_available_in_stock"], requested=values["quantity"],
                candidateQuantity=values["quantity_allocated"],
                shortages=[item.available_quantity for item in missing],
                allocations=[item.quantity_allocated for item in allocations], lockState=self.lock_state,
            )
            self.trace.append("allocationFailed" if missing else "allocationReady")

    def gateway(self, **kwargs):
        expect(kwargs["payment"].pk, self.data.payment.pk, "gateway payment")
        self.trace.append("gateway")
        return SimpleNamespace(is_success=True, customer_id=None, action_required=False)

    def request(self, document):
        from django.db import connection
        from django.test import Client
        from django.urls import reverse
        import graphene
        finish = import_module("saleor.checkout.complete_checkout")
        variables = {"id": graphene.Node.to_global_id("Checkout", self.data.checkout.pk)}
        with ExitStack() as stack:
            def replace(obj, name, effect):
                stack.enter_context(patch.object(obj, name, side_effect=effect))

            replace(finish, "order_created", lambda **kw: self.trace.append("orderCreated"))
            replace(finish, "send_order_confirmation", lambda *args: self.trace.append("confirmation"))
            replace(finish.gateway, "process_payment", self.gateway)
            replace(finish.gateway, "payment_refund_or_void", lambda *args, **kw: self.trace.append("refundOrVoidRequested"))
            replace(finish.gateway, "confirm", AssertionError("unexpected confirm"))
            stack.enter_context(connection.execute_wrapper(self.sql))
            old = sys.getprofile()
            try:
                sys.setprofile(self.profile)
                response = Client(HTTP_HOST="localhost").post(
                    reverse("api"), {"query": document, "variables": variables},
                    content_type="application/json", secure=True,
                )
            finally:
                sys.setprofile(old)
        self.trace.append("response")
        expect(response.status_code, 200, "HTTP status")
        body = response.json()
        expect("errors" in body, False, "unexpected GraphQL execution error")
        payload = body["data"]["checkoutComplete"]
        if self.branch == "success":
            from saleor.order.models import Order
            row = Order.objects.get(checkout_token=str(self.data.checkout.pk))
            expect(payload["order"]["id"], graphene.Node.to_global_id("Order", row.pk), "order id")
            expect(str(payload["order"]["number"]), str(row.number), "order number")
        else:
            expect(payload["order"], None, "missing order after stock rejection")
        return dict(
            status=response.status_code, order=bool(payload["order"]),
            confirmationNeeded=payload["confirmationNeeded"],
            errors=[{key: e[key] for key in ("field", "code", "message")} for e in payload["errors"]],
        )

    def run(self, document):
        before = snapshot(self.data)
        response = self.request(document)
        after = snapshot(self.data)
        return dict(
            id=self.id, path=self.path, branch=self.branch, requested=self.data.line.quantity,
            before=before, after=after, response=response, trace=self.trace,
            precheck=self.precheck, allocation=self.allocation, failure=self.failure,
        )


def verify(case):
    success = case["branch"] == "success"
    race = case["branch"] == "race"
    early = case["branch"] == "shortage"
    payment = case["path"] == "payment"
    before, after = case["before"], case["after"]
    empty = dict(quantityAllocated=0, allocationCount=0, allocationQuantity=0, orderCount=0,
                 orderLineCount=0, orderStatus=None, checkoutExists=True, checkoutProcessing=False)
    expect(before, dict(empty, quantity=1 if early else 7, reservationQuantity=0), "fixture")
    if success:
        expected = dict(
            quantity=7, quantityAllocated=2, allocationCount=1, allocationQuantity=2,
            orderCount=1, orderLineCount=1, orderStatus="unfulfilled" if payment else "unconfirmed",
            checkoutExists=False, checkoutProcessing=False, reservationQuantity=0,
        )
    else:
        expected = dict(empty, quantity=1, reservationQuantity=2 if payment and race else 0)
    expect(after, expected, "durable state")
    expect(case["requested"], 2, "checkout quantity")
    expect(case["precheck"], dict(requested=2, available=before["quantity"], passed=not early), "precheck")
    if early:
        expect(case["allocation"], None, "unreachable allocation")
    else:
        available = 1 if race else 7
        expect(case["allocation"], dict(
            lockedQuantity=available, alreadyAllocated=0, reserved=0, available=available,
            requested=2, candidateQuantity=1 if race else 2,
            shortages=[0] if race else [], allocations=[] if race else [2], lockState="55P03",
        ), "allocation return")
    result = case["response"]
    expect(result["order"], success, "order in response")
    expect(result["confirmationNeeded"], False, "no further confirmation")
    if success:
        expect(case["failure"], None, "no stock error")
        expect(result["errors"], [], "no business errors")
    else:
        expect(case["failure"], dict(
            type="InsufficientStock", code="insufficient_stock",
            availableQuantity=1 if early else 0, hasOrderLine=race,
        ), "stock exception converted by Saleor")
        expect(len(result["errors"]), 1, "exactly one error")
        error = result["errors"][0]
        expect(error["field"], None, "non-field error")
        expect(error["code"], "INSUFFICIENT_STOCK", "GraphQL error code")
        expect(error["message"].startswith("Insufficient product stock: probe-"), True, "stock error message")

    events = ["payment"] if payment else ["transaction", "insertOrder"]
    if early:
        events += ["precheckFailed", "insufficientStock"]
    else:
        events += ["precheckPassed"]
        if payment:
            events += ["reserve", "commit", "gateway", "commit", "insertOrder"]
        events += ["insertLine", "allocateStocks"]
        if race:
            events += ["competitorCommitted", "lockStock", "allocationFailed", "insufficientStock"]
            events += ["rollbackSavepoint"] * (2 if payment else 1)
    if success:
        events += ["lockStock", "allocationReady", "insertAllocation", "updateAllocated",
                   "deleteCheckout", "commit", "orderCreated", "confirmation"]
    else:
        if payment:
            events += (["toValidationError"] if early else [])
            events += ["failureHandler", "refundOrVoidRequested"]
            events += (["toValidationError"] if race else [])
            events += ["commit"]
        else:
            events += ["failureHandler", "rollback", "toValidationError"]
        events += ["graphqlErrors"]
    expect(case["trace"], events + ["response"], "request path " + case["id"])


def annotate(tree, case, inputs):
    def ref(module, line, label):
        file = "saleor/" + module + ".py"
        path = tree / file
        if file not in inputs:
            inputs[file] = digest(path)
        match = path.read_text(encoding="utf8").splitlines()[line - 1].strip()
        return dict(file=file, line=line, label=label, match=match)

    def order(line, label):
        return ref("checkout/complete_checkout", line, label)

    def stock(line, label):
        return ref("warehouse/management", line, label)

    path = case["path"]
    branch = case["branch"]
    payment = path == "payment"
    source = [
        ref("graphql/checkout/mutations/checkout_complete", 364, "接口调用结算服务"),
        order(1790, "走支付对象路径") if payment else order(1777, "走交易记录路径"),
        order(622, "检查购物数量"),
        ref("warehouse/availability", 335, "需求是否超过可用量"),
    ]
    if branch == "shortage":
        source += [
            ref("warehouse/availability", 339, "保留预检时的实际可用量"),
            ref("warehouse/availability", 344, "预检缺货即抛错"),
            order(1048, "支付准备阶段转换异常") if payment else order(1698, "交易路径处理缺货"),
        ]
        title = "预检时只有 1 件"
        summary = (
            "申请 2 件，预检即失败。未写入预留，未处理支付，也未进入库存分配。"
            if payment else
            "申请 2 件，预检即失败。先前插入的订单随事务回滚，未进入库存分配。"
        )
    else:
        if payment:
            source += [order(2033, "写入临时预留"), order(1089, "调用支付网关"), order(847, "分配订单库存")]
        else:
            source += [order(1283, "写入订单行"), order(1302, "分配订单库存")]
        source += [
            stock(146, "仓库服务锁住候选库存"),
            ref("warehouse/lock_objects", 5, "按主键依次锁行"),
            stock(328, "减去已有分配"), stock(329, "减去适用预留"),
        ]
        if branch == "race":
            source += [
                stock(347, "候选分配不足"), stock(352, "缺货明细填入 0"),
                stock(355, "返回缺货明细和空分配列表"), stock(198, "分配服务抛出缺货异常"),
                order(1208, "支付后建单处理缺货") if payment else order(1698, "交易路径处理缺货"),
            ]
            title = "预检通过后，库存从 7 件降至 1 件"
            summary = (
                "只凑到 1 件，申请的 2 件全部未分配。回滚分配和建单保存点，调用退款或撤销入口。先前 2 件临时预留仍在。"
                if payment else
                "只凑到 1 件，申请的 2 件全部未分配。回滚分配保存点及建单事务，保留结算单。"
            )
        else:
            source += [
                stock(345, "返回足额分配"), stock(201, "批量创建分配记录"), stock(213, "更新已分配量"),
                order(1206, "删除已转换的结算单") if payment else order(1684, "删除已转换的结算单"),
                ref("graphql/checkout/mutations/checkout_complete", 379, "返回订单"),
            ]
            title = "库存充足，分配 2 件"
            summary = "写入 1 条分配记录，已分配量从 0 变为 2，实物库存仍为 7。订单已提交，原结算单被删除。"
    if branch != "success":
        if payment:
            source += [order(2072, "调用退款或撤销入口")]
            if branch == "race":
                source += [order(1216, "支付后建单转换异常")]
        else:
            source += [order(1848, "交易路径转换异常")]
        source += [
            ref("core/exceptions", 50, "缺货业务错误码"),
            ref("graphql/checkout/utils", 14, "转换成校验错误"),
            ref("graphql/core/mutations", 112, "生成无指定字段的错误"),
            ref("graphql/core/mutations", 579, "将错误写入响应"),
        ]
    case.update(title=title, summary=summary, source=source, ok=True)


def collect(tree, url, document, migrations, django_version):
    import psycopg
    from django.db import connection
    from django.urls import reverse

    inputs = {}
    cases = []
    with psycopg.connect(url, autocommit=True) as session:
        session.execute("SET lock_timeout = '1500ms'")
        session.execute("SET statement_timeout = '5000ms'")
        with connection.cursor() as cursor:
            cursor.execute("SELECT pg_backend_pid(), current_setting('server_version'), current_database()")
            pid, version, db = cursor.fetchone()
        peer, peer_db = session.execute("SELECT pg_backend_pid(), current_database()").fetchone()
        expect(pid != peer and db == peer_db, True, "independent PostgreSQL sessions")
        for path in ("transaction", "payment"):
            for branch in ("success", "shortage", "race"):
                print("Checking checkoutComplete", path, branch, flush=True)
                case = Observation(session, path, branch).run(document)
                verify(case)
                annotate(tree, case, inputs)
                cases.append(case)
    return dict(
        pin=pin, engine="PostgreSQL " + version, django=django_version, migrations=migrations,
        runner=HERE.relative_to(root).as_posix(), runnerHash=digest(HERE),
        helpers={"scripts/" + name: digest(HERE.with_name(name)) for name in (
            "prove-quality.py", "prove-locks.py", "saleor_env.py", "saleor_database.py",
        )},
        inputs=inputs, ok=True, request=document, endpoint=reverse("api"), cases=cases,
        scope="用 Django 测试客户端向真实 GraphQL 入口提交 checkoutComplete。"
              "单仓、单规格、无需配送、无券。交易路径允许未付款下单。模拟支付成功、退款或撤销入口、建单通知和邮件。"
              "未实际扣款、退款或发货。",
        method="在临时 PostgreSQL 中按实际 SQL 执行顺序插入第二个连接的操作。"
               "竞态场景只改实物库存，不注入缺货异常。55P03 表示第二个连接无法立即取得同一行的锁。"
               "记录真实函数返回值、异常、响应及请求前后的数据库状态。订单仅保留是否返回，编号和 ID 已与数据库核对。",
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", type=Path, default=root / "output/pg-15/package/native/bin")
    args = parser.parse_args()
    payload = json.loads(INTERFACES.read_text(encoding="utf8"))
    expect(payload["pin"], pin, "request source revision")
    document = payload["ops"]["checkoutComplete"]["request"]
    expected = ("mutation CheckoutComplete($id: ID) { checkoutComplete(id: $id) { "
                "order { id number } confirmationNeeded errors { field code message } } }")
    expect(" ".join(document.split()), expected, "approved checkoutComplete document")
    # Keep Django and Celery diagnostics out of this reproducible data capture.
    logging.disable(logging.CRITICAL)
    workspace = root / "output/playwright"
    workspace.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=workspace, prefix="branch-") as scratch:
        tree = QUALITY["fresh_source"](Path(scratch), {})
        with postgres(args.pg_bin) as url:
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
                migrations = LOCKS["migrate"]()
                result = collect(tree, url, document, migrations, django.get_version())
            finally:
                connections.close_all()
    out = root / "vendor/saleor-branches.json"
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf8", newline="\n")
    print(result["engine"], result["migrations"], "migrations,", len(result["cases"]), "GraphQL requests")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        frames = traceback.extract_tb(exc.__traceback__)[-8:]
        print(" > ".join(f"{Path(t.filename).name}:{t.lineno}" for t in frames), file=sys.stderr)
        print(type(exc).__name__, str(exc) if type(exc) is AssertionError else "", file=sys.stderr)
        sys.exit(1)
