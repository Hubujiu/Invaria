"""Replay Saleor's checkout service on an isolated, migrated PostgreSQL cluster.

A is Django's real connection. B is a second PostgreSQL session in autocommit.
A synchronous SQL hook puts B at deterministic points inside A's transactions.
No sleep, lock-wait guess, external gateway, email, or application DB is used.
"""
import argparse
import hashlib
from importlib import import_module
import json
from pathlib import Path
import sys
import traceback
from types import SimpleNamespace
from unittest.mock import patch

from saleor_database import postgres
from saleor_env import check_tree, pin, prepare, repo, root


def expect(actual, wanted, what):
    if actual != wanted:
        # Keep connection strings, parameters, tokens and row values out of logs.
        raise AssertionError(what)


def fingerprint(path):
    return hashlib.sha256(path.read_text(encoding="utf-8").encode("utf-8")).hexdigest()


def migrate():
    from django.core.management import call_command
    from django.db import connection
    call_command("migrate", verbosity=0, interactive=False)
    with connection.cursor() as cursor:
        cursor.execute("SELECT COUNT(*) FROM django_migrations")
        return cursor.fetchone()[0]


def fixture(payment_mode=False):
    """One non-shippable SKU and an unrelated control in the same channel."""
    from django.conf import settings
    from django.contrib.sites.models import Site
    from django.utils.timezone import now
    from saleor.account.models import Address
    from saleor.channel.models import Channel
    from saleor.checkout.models import Checkout, CheckoutLine, CheckoutMetadata
    from saleor.payment.models import Payment
    from saleor.plugins.manager import get_plugins_manager
    from saleor.product.models import (
        Product, ProductType, ProductVariant, ProductChannelListing, ProductVariantChannelListing,
    )
    from saleor.site.models import SiteSettings
    from saleor.tax.models import TaxConfiguration
    from saleor.warehouse.models import Warehouse, Stock

    site, _ = Site.objects.update_or_create(pk=settings.SITE_ID, defaults={
        "domain": "probe.example.test", "name": "Probe",
    })
    config, _ = SiteSettings.objects.update_or_create(site=site, defaults={
        "use_legacy_shipping_zone_stock_availability": False,
    })
    Site.objects.clear_cache()
    tag = f"probe-{Channel.objects.count()}"
    channel = Channel.objects.create(
        name=tag, slug=tag, currency_code="USD", is_active=True,
        default_country="US", allow_unpaid_orders=not payment_mode,
    )
    TaxConfiguration.objects.update_or_create(channel=channel, defaults={"charge_taxes": False})
    address = Address.objects.create(
        country="US", country_area="NY", city="New York", street_address_1="1 Test Street",
        postal_code="10001", first_name="Demo", last_name="Tester",
    )
    warehouse = Warehouse.objects.create(name=tag, slug=tag, address=address)
    channel.warehouses.add(warehouse)
    product_type = ProductType.objects.create(
        name=tag, slug=tag, kind="normal", is_shipping_required=False,
    )
    product = Product.objects.create(name=tag, slug=tag, product_type=product_type)
    ProductChannelListing.objects.create(
        product=product, channel=channel, currency="USD", is_published=True,
        published_at=now(), available_for_purchase_at=now(), visible_in_listings=True,
    )

    def stock_for(suffix):
        variant = ProductVariant.objects.create(
            name=tag + suffix, sku=tag + suffix, product=product, track_inventory=True,
        )
        ProductVariantChannelListing.objects.create(
            variant=variant, channel=channel, currency="USD", price_amount=10,
            discounted_price_amount=10,
        )
        return Stock.objects.create(warehouse=warehouse, product_variant=variant, quantity=7)

    stock, other_stock = stock_for("-main"), stock_for("-control")
    other_checkout = Checkout.objects.create(currency="USD", channel=channel)
    checkout = Checkout.objects.create(
        currency="USD", channel=channel, email="test@example.test", billing_address=address.get_copy(),
    )
    checkout.set_country("US", commit=True)
    CheckoutMetadata.objects.create(checkout=checkout)
    line = CheckoutLine.objects.create(
        checkout=checkout, variant=stock.product_variant, quantity=2, currency="USD",
    )
    payment = None
    if payment_mode:
        payment = Payment.objects.create(
            gateway="probe", total=20, currency="USD", checkout=checkout, billing_email=checkout.email,
        )
    return SimpleNamespace(
        checkout=checkout, control=other_checkout, stock=stock, other_stock=other_stock,
        line=line, payment=payment, config=config, manager=get_plugins_manager(allow_replica=False),
    )


def submit(finish, data):
    lines, _ = finish.fetch_checkout_lines(data.checkout)
    info = finish.fetch_checkout_info(data.checkout, lines, data.manager)
    return finish.complete_checkout(
        manager=data.manager, checkout_info=info, lines=lines, payment_data={}, store_source=False,
        user=None, app=None, site_settings=data.config,
    )


class AbortAfterDelete(Exception):
    """Inject a failure after real on_commit registration and checkout deletion."""


def on_stack(code):
    frame = sys._getframe(1)
    while frame:
        if frame.f_code == code:
            return frame.f_lineno
        frame = frame.f_back
    return None


class Probe:
    def __init__(self, session, scenario):
        from django.db import connection, transaction
        self.a = connection
        self.b = session
        self.scenario = scenario
        self.transaction = transaction
        self.finish = import_module("saleor.checkout.complete_checkout")
        self.data = fixture(scenario in ("payment", "rejected", "dbError"))
        self.baseline = self.counts()
        self.obs = {"events": [], "callbacks": []}
        self.stock_locked = False
        self.allocated = False

    def counts(self):
        from saleor.order.models import Order, OrderLine
        from saleor.warehouse.models import Allocation
        from psycopg import sql
        return [
            self.b.execute(
                sql.SQL("SELECT count(*) FROM {}").format(sql.Identifier(model._meta.db_table))
            ).fetchone()[0] for model in (Order, OrderLine, Allocation)
        ]

    def added(self):
        return [now - then for now, then in zip(self.counts(), self.baseline, strict=True)]

    def read(self, row, field=None):
        """Return a scalar column or try to acquire a row lock, never wait."""
        from psycopg import sql, errors
        meta = row._meta
        column = sql.Identifier(meta.get_field(field).column) if field else sql.SQL("1")
        stmt = sql.SQL("SELECT {} FROM {} WHERE {} = %s").format(
            column, sql.Identifier(meta.db_table), sql.Identifier(meta.pk.column),
        )
        if not field:
            stmt += sql.SQL(" FOR UPDATE NOWAIT")
        try:
            result = self.b.execute(stmt, [row.pk]).fetchone()
        except errors.LockNotAvailable as exc:
            if field:
                raise
            return exc.sqlstate
        if result is None:
            return "missing"
        return result[0] if field else "free"

    def record(self, name, actual, expected):
        expect(name in self.obs, False, "duplicate measurement: " + name)
        expect(actual, expected, "observation: " + name)
        self.obs[name] = actual

    def event(self, name):
        self.obs["events"].append(name)

    def check_committed(self):
        expect(self.a.in_atomic_block, False, "callback still in atomic")
        expect(self.a.get_autocommit(), True, "autocommit not restored")

    def price_saved(self):
        self.check_committed()
        d = self.data
        self.record("afterReprice", [self.read(d.checkout), self.read(d.line)], ["free", "free"])
        self.event("priceCommitted")

    def before_gateway(self):
        self.check_committed()
        d = self.data
        self.record("afterPrepare", [self.read(d.checkout), self.read(d.payment)], ["free", "free"])
        self.event("prepareCommitted")

    def after_gateway(self):
        self.check_committed()
        d = self.data
        self.record("afterPay", [self.read(d.checkout), self.read(d.payment)], ["free", "free"])
        self.event("payCommitted")

    def payment_gateway(self, **kwargs):
        """Only the gateway is simulated. Keep Saleor's payment orchestration."""
        from saleor.payment.models import Payment
        from saleor.warehouse.models import Reservation
        from psycopg import sql
        d = self.data
        expect(kwargs["payment"].pk, d.payment.pk, "payment row")
        self.record("gatewayLocks", [self.read(d.checkout), self.read(d.payment), self.read(d.stock)],
                    ["55P03", "55P03", "free"])
        reservations = self.b.execute(
            sql.SQL("SELECT quantity_reserved FROM {} WHERE stock_id = %s").format(
                sql.Identifier(Reservation._meta.db_table)
            ), [d.stock.pk],
        ).fetchall()
        self.record("gatewayReserved", [r[0] for r in reservations], [2])
        self.event("gateway")
        self.transaction.on_commit(self.after_gateway)
        if self.scenario in ("rejected", "dbError"):
            # A synthetic marker in the real payment row distinguishes a local
            # commit from a rollback, with no actual debit or payment provider.
            Payment.objects.filter(pk=d.payment.pk).update(to_confirm=True)
            self.record("markerBeforeExit", self.read(d.payment, "to_confirm"), False)
            if self.scenario == "dbError":
                with self.a.cursor() as cursor:
                    cursor.execute("SELECT 1 / 0")
            return SimpleNamespace(is_success=False, error="probe")
        return SimpleNamespace(is_success=True, customer_id=None, action_required=False)

    def after_order(self, name, order_info):
        """Observe the two actual on_commit calls, before sending anything."""
        self.check_committed()
        d = self.data
        expect(self.read(order_info.order), "free", "committed order visible")
        expect(self.read(d.stock), "free", "stock already unlocked")
        expect(self.read(d.checkout), "missing", "checkout deleted")
        expect(self.added(), [1, 1, 1], "order, line and allocation visible")
        self.obs["callbacks"].append(name)
        self.event(name)

    def before_allocation(self):
        d = self.data
        self.record("beforeStock", self.read(d.stock), "free")
        self.record("uncommittedRows", self.added(), [0, 0, 0])
        self.event("beforeStock")
        if self.scenario == "race":
            from psycopg import sql
            # Deterministic competitor: after the preliminary quantity check
            # and the order-line INSERT, just before the real FOR UPDATE.
            stmt = sql.SQL("UPDATE {} SET quantity = 1 WHERE id = %s AND quantity = 7").format(
                sql.Identifier(d.stock._meta.db_table),
            )
            self.record("competitorWrites", self.b.execute(stmt, [d.stock.pk]).rowcount, 1)
            self.event("competitorCommitted")

    def observe_sql(self, execute, statement, params, many, context):
        d = self.data
        stock_query = 'FOR UPDATE OF "warehouse_stock"' in statement
        if stock_query:
            self.before_allocation()
        result = execute(statement, params, many, context)
        if "FOR UPDATE" in statement:
            self.observe_lock(statement, stock_query)
        elif statement.startswith('INSERT INTO "order_order" '):
            self.event("insertOrder")
        elif statement.startswith('INSERT INTO "order_orderline" '):
            self.event("insertLine")
        elif statement.startswith('INSERT INTO "warehouse_allocation" '):
            self.event("insertAllocation")
            self.allocated = True
        elif self.stock_locked and statement.startswith("ROLLBACK TO SAVEPOINT"):
            self.record("stockSavepointRollback", [self.read(d.checkout), self.read(d.stock)],
                        ["55P03", "free"])
            self.stock_locked = False
            self.event("stockSavepointRolledBack")
        elif self.stock_locked and self.allocated and statement.startswith("RELEASE SAVEPOINT"):
            self.record("stockSavepointRelease", [self.read(d.checkout), self.read(d.stock)],
                        ["55P03", "55P03"])
            self.record("allocatedBeforeCommit", self.read(d.stock, "quantity_allocated"), 0)
            self.record("rowsBeforeCommit", self.added(), [0, 0, 0])
            self.stock_locked = False
            self.event("stockSavepointReleased")
        return result

    def observe_lock(self, statement, stock_query):
        d = self.data
        if stock_query:
            self.record("stockLocks", [self.read(d.stock), self.read(d.other_stock)], ["55P03", "free"])
            self.stock_locked = True
            self.event("lockStock")
        elif 'FROM "checkout_checkoutline"' in statement and "reprice" not in self.obs:
            # The fresh fixture starts with expired prices. A short price write
            # precedes the checkout branch. No application code is replaced.
            expect(on_stack(self.finish.complete_checkout.__code__), 1747, "price write before routing")
            self.record("reprice", [self.read(d.checkout), self.read(d.line)], ["55P03", "55P03"])
            self.event("lockPrice")
            self.transaction.on_commit(self.price_saved)
        elif 'FROM "checkout_checkout"' in statement:
            # Only count the direct checkout SELECTs at the phase entry points.
            # The service also takes locks when recomputing prices and deleting.
            txn = on_stack(self.finish.create_order_from_checkout.__code__)
            pay = on_stack(self.finish.complete_checkout_with_payment.__code__)
            if txn == 1633 or pay == 1965:
                self.record("checkoutLocks", [self.read(d.checkout), self.read(d.control)],
                            ["55P03", "free"])
                self.event("lockCheckout")
            elif pay == 1884:
                self.record("prepareLocks", [self.read(d.checkout), self.read(d.control)],
                            ["55P03", "free"])
                self.event("lockPrepare")
                self.transaction.on_commit(self.before_gateway)
            elif pay == 1924:
                self.record("payLock", self.read(d.checkout), "55P03")
                self.event("lockPay")
        elif 'FROM "payment_payment"' in statement:
            self.record("paymentLock", self.read(d.payment), "55P03")
            self.event("lockPayment")

    def after_delete(self, real_delete, keys):
        """Injected transaction failure after both production callbacks exist."""
        from saleor.order.models import Order, OrderLine
        from saleor.warehouse.models import Allocation
        real_delete(keys)
        d = self.data
        local = [m.objects.count() for m in (Order, OrderLine, Allocation)]
        self.record("localBeforeAbort", [a-b for a,b in zip(local, self.baseline, strict=True)], [1, 1, 1])
        self.record("peerBeforeAbort", self.added(), [0, 0, 0])
        self.record("localCheckoutBeforeAbort", type(d.checkout).objects.filter(pk=d.checkout.pk).exists(), False)
        self.record("peerCheckoutBeforeAbort", self.read(d.checkout), "55P03")
        # Inspect only function names on Django's pending callbacks, never args.
        hooks = [name for _, fn, _ in self.a.run_on_commit
                 if hasattr(fn, "__code__") and fn.__code__.co_filename == self.finish.__file__
                 for name in fn.__code__.co_names if name in ("order_created", "send_order_confirmation")]
        self.record("pendingBeforeAbort", hooks, ["order_created", "send_order_confirmation"])
        self.event("abortAfterDelete")
        raise AbortAfterDelete()

    def replay(self):
        from contextlib import ExitStack
        from django.core.exceptions import ValidationError
        from django.db import DatabaseError
        from saleor.core.exceptions import InsufficientStock

        f = self.finish
        with ExitStack() as stack:
            def replace(obj, name, callback):
                return stack.enter_context(patch.object(obj, name, side_effect=callback))

            replace(f, "order_created", lambda **kw: self.after_order("order_created", kw["order_info"]))
            replace(f, "send_order_confirmation", lambda info, *_: self.after_order("send_order_confirmation", info))
            replace(f.gateway, "process_payment", self.payment_gateway)
            replace(f.gateway, "confirm", AssertionError("unexpected confirm"))
            replace(f.gateway, "payment_refund_or_void", AssertionError("unexpected refund"))
            if self.scenario == "rollback":
                real_delete = f.delete_checkouts
                replace(f, "delete_checkouts", lambda keys: self.after_delete(real_delete, keys))

            stack.enter_context(self.a.execute_wrapper(self.observe_sql))
            try:
                order, action_required, _ = submit(f, self.data)
            except AbortAfterDelete:
                expect(self.scenario, "rollback", "unexpected rollback")
                self.event("rolledBack")
            except ValidationError as exc:
                if self.scenario == "race":
                    expect(isinstance(exc.__cause__, InsufficientStock), True, "stock rejection")
                    self.event("insufficientStock")
                elif self.scenario == "rejected":
                    expect(isinstance(exc.__cause__, f.PaymentError), True, "gateway rejection")
                    self.event("validationError")
                else:
                    raise
            except DatabaseError as exc:
                if self.scenario != "dbError":
                    raise
                self.record("dbError", exc.__cause__.sqlstate, "22012")
                self.event("databaseError")
            else:
                expect(order is not None and not action_required, True, "expected a final order")
                self.event("returnOrder")

        self.check_committed()
        d = self.data
        success = self.scenario in ("transaction", "payment")
        self.record("rowsAfterExit", self.added(), [1, 1, 1] if success else [0, 0, 0])
        self.record("checkoutAfterExit", self.read(d.checkout), "missing" if success else "free")
        self.record("stockAfterExit", self.read(d.stock), "free")
        self.record("allocatedAfterExit", self.read(d.stock, "quantity_allocated"), 2 if success else 0)
        self.record("quantityAfterExit", self.read(d.stock, "quantity"), 1 if self.scenario == "race" else 7)
        if self.scenario in ("rejected", "dbError"):
            self.record("paymentAfterExit", self.read(d.payment), "free")
            self.record("markerAfterExit", self.read(d.payment, "to_confirm"), self.scenario == "rejected")
            self.record("startedAfterExit", self.read(d.checkout, "completing_started_at") is not None,
                        self.scenario == "dbError")
        progress = ["lockPrice", "priceCommitted"]
        if d.payment:
            progress += ["lockPrepare", "prepareCommitted", "lockPay", "lockPayment", "gateway"]
            if self.scenario != "dbError":
                progress += ["payCommitted"]
        if self.scenario in ("rejected", "dbError"):
            progress += ["validationError" if self.scenario == "rejected" else "databaseError"]
        else:
            progress += ["lockCheckout", "insertOrder", "insertLine", "beforeStock"]
            if self.scenario == "race":
                progress += ["competitorCommitted", "lockStock", "stockSavepointRolledBack", "insufficientStock"]
            else:
                progress += ["lockStock", "insertAllocation", "stockSavepointReleased"]
                if success:
                    progress += ["order_created", "send_order_confirmation", "returnOrder"]
                else:
                    progress += ["abortAfterDelete", "rolledBack"]
        expect(self.obs["events"], progress, "unexpected execution order: " + self.scenario)
        expect(self.obs["callbacks"], ["order_created", "send_order_confirmation"] if success else [],
               "commit callbacks")
        return self.obs


def experiment(url):
    import psycopg
    from django.db import connection
    from psycopg import IsolationLevel
    # The generated URL is local, credentials remain only in process memory.
    with psycopg.connect(url, autocommit=True) as session:
        session.isolation_level = IsolationLevel.READ_COMMITTED
        session.execute("SET lock_timeout = '1500ms'")
        session.execute("SET statement_timeout = '5000ms'")
        with connection.cursor() as cursor:
            cursor.execute("SET lock_timeout = '3000ms'")
            cursor.execute("SELECT pg_backend_pid(), current_setting('server_version'), current_database()")
            pid, version, database = cursor.fetchone()
        peer_pid, peer_database = session.execute("SELECT pg_backend_pid(), current_database()").fetchone()
        expect(pid != peer_pid and database == peer_database, True, "need independent sessions")
        runs = {}
        for scenario in ("transaction", "payment", "race", "rollback", "rejected", "dbError"):
            print("Checking", scenario, flush=True)
            runs[scenario] = Probe(session, scenario).replay()
        return "PostgreSQL " + version, runs


def evidence(engine, django, migrations, runs):
    """Human-readable cards. Every finding is backed by checked runs above."""
    inputs = {}
    cases = []
    both = ["transaction", "payment"]

    def ref(line, label, module="checkout/complete_checkout"):
        file = "saleor/" + module + ".py"
        path = repo / file
        if file not in inputs:
            inputs[file] = fingerprint(path)
        match = path.read_text(encoding="utf-8").splitlines()[line - 1].strip()
        return dict(file=file, line=line, label=label, match=match)

    def case(key, title, summary, paths, groups, models, checks, steps, source):
        cases.append(dict(
            id=key, title=title, summary=summary, chain="checkout", paths=paths,
            groups=groups.split(), models=models.split(), ok=True, runs=checks,
            steps=[dict(actor=a, action=b, observed=c) for a, b, c in steps],
            source=source,
        ))

    checkout = [
        ref(1633, "交易记录路径锁结算单"), ref(1963, "支付后重新锁结算单"),
    ]
    stock = [
        ref(90, "分配库存的事务装饰器", "warehouse/management"),
        ref(12, "装饰器进入 atomic", "core/tracing"),
        ref(146, "取得待分配的库存行", "warehouse/management"),
        ref(5, "只锁目标库存行", "warehouse/lock_objects"),
    ]
    notifications = [
        ref(1382, "交易记录路径登记建单事件"), ref(1394, "登记确认邮件"),
        ref(905, "支付对象路径登记建单事件"), ref(917, "登记确认邮件"),
    ]
    pay = [
        ref(1922, "进入支付事务"), ref(1931, "锁定支付记录"), ref(1089, "调用网关"),
        ref(12, "包装器进入事务", "core/transactions"),
    ]

    case("reprice", "重算价格会短暂锁单", "价格过期时，两条路径在分流前都曾锁住结算单和商品行。",
         both, "request", "Checkout CheckoutLine", both, [
             ("A", "用过期价格提交结算单", "重新计算价格并写回商品行"),
             ("B", "尝试锁同一结算单和商品行", "两次均因行锁冲突立即返回 55P03"),
             ("B", "价格写回提交后重试", "两行均可加锁，尚未开始建单"),
         ], [
             ref(1747, "分流前读取结算数据"),
             ref(437, "价格写回事务", "checkout/calculations"),
             ref(440, "锁定结算单", "checkout/calculations"),
             ref(478, "写回商品行", "checkout/calculations"),
             ref(138, "锁定要更新的商品行", "checkout/utils"),
             ref(11, "商品行锁查询", "checkout/lock_objects"),
         ])

    case("checkout", "只有目标结算单被挡住", "同一表内，另一张结算单仍能被第二个连接锁定。",
         both, "create", "Checkout", both, [
             ("A", "进入建单事务", "按主键锁住本次结算单"),
             ("B", "尝试锁同一行", "立即返回 55P03"),
             ("B", "改锁同一渠道的另一行", "成功"),
             ("B", "建单提交后查看原结算单", "原结算单已删除，订单可见"),
         ], checkout + [ref(1684, "交易记录路径清理结算单"), ref(1206, "支付对象路径清理结算单")])

    case("stock", "释放保存点后库存仍被锁住", "两条建单路径都要等外层事务提交，另一连接才能锁住这行库存。",
         both, "create", "Stock Checkout Allocation", both, [
             ("B", "分配前尝试锁库存", "成功，语句完成即解锁"),
             ("A", "锁库存并分配 2 件", "事务内写入一条分配记录"),
             ("B", "尝试锁同一库存和其他规格", "同一行返回 55P03，其他规格可锁"),
             ("B", "库存保存点释放后重试", "库存与结算单仍锁定，已分配量仍读到 0"),
             ("B", "建单事务提交后重试", "库存可锁，已分配量变为 2"),
         ], stock + [
             ref(201, "写入分配记录", "warehouse/management"),
             ref(213, "更新库存已分配量", "warehouse/management"),
         ])

    case("commit", "订单可见后才触发回调", "两个回调触发时订单已经提交，结算服务此后才返回。",
         both, "response", "Order OrderLine Allocation Stock", both, [
             ("B", "库存保存点释放后查询", "看不到新增订单、订单行和分配记录"),
             ("A", "观察建单事件和确认邮件的调用", "依次触发，均已退出事务并恢复自动提交"),
             ("B", "在两次回调中读取", "每次均可见 1 张订单、1 条订单行、1 条分配记录，库存可锁"),
             ("A", "结算服务返回", "获得订单，本实验未发送通知或邮件"),
         ], notifications + [ref(1788, "交易记录路径返回"), ref(1999, "支付对象路径返回")])

    case("race", "预检后余量从 7 件减到 1 件", "申请 2 件时，分配阶段重新检查库存，发现不足后撤销建单。",
         ["transaction"], "create", "Stock Checkout Order OrderLine Allocation", ["race"], [
             ("A", "通过库存预检", "已插入订单和订单行，尚未锁库存"),
             ("B", "在加锁前把库存从 7 改到 1", "独立提交成功"),
             ("A", "锁库存并尝试分配 2 件", "触发 InsufficientStock，回滚分配保存点"),
             ("B", "保存点回滚后立即尝试加锁", "库存可锁，结算单仍返回 55P03"),
             ("B", "建单事务回滚后再次读取", "结算单可锁，库存仍为 1，未新增订单、订单行或分配记录"),
         ], [
             ref(622, "预检库存"), ref(1283, "先写订单行"), ref(1302, "再分配库存"),
             ref(198, "锁后库存不足即抛错", "warehouse/management"),
             ref(1705, "继续向外抛错"), ref(1848, "转为结算校验错误"),
         ])

    case("rollback", "回滚会丢弃已登记的回调", "故意在结算单删除后抛错，订单、分配和删除一起撤销。",
         ["transaction"], "create response", "Checkout Stock Order Allocation", ["rollback"], [
             ("A", "删除结算单后、提交前", "订单、订单行、分配各新增 1 条，两个回调待执行"),
             ("B", "同时查看数据库", "看不到新增记录，原结算单仍被锁定"),
             ("A", "注入一次异常", "整段建单事务回滚，两个回调均未调用"),
             ("B", "重新查询", "结算单和库存均可锁，已分配量为 0，三张表均无新增"),
         ], [
             ref(1632, "建单事务"), ref(1578, "登记后续动作"), *notifications[:2],
             ref(1684, "故障注入点在删除之后"),
         ])

    case("payment-stages", "准备、支付、建单分别提交", "模拟网关收到请求时，2 件临时预留已可见，库存行仍可锁。",
         ["payment"], "prepare pay create", "Checkout Payment Reservation Stock", ["payment"], [
             ("A", "准备结算并写入临时预留", "当前结算单被锁住，另一个结算单可锁"),
             ("B", "准备事务提交后重试", "结算单和支付行均可锁"),
             ("B", "模拟网关收到请求时再试", "结算单、支付行返回 55P03，库存可锁，看到 2 件预留"),
             ("B", "支付事务提交后重试", "结算单和支付行均恢复可锁"),
             ("A", "进入建单事务", "重新锁住结算单，再锁库存进行分配"),
         ], [
             ref(1884, "准备时锁结算单"), ref(2033, "写入临时预留"), *pay[:3],
             ref(1961, "重新开启建单事务"), ref(1963, "重新锁结算单"), ref(847, "分配库存"),
         ])

    case("payment-rejected", "网关拒付后，本地标记已提交", "模拟网关先写测试标记再拒付。包装器提交支付事务后才抛出校验错误。",
         ["payment"], "pay", "Checkout Payment", ["rejected"], [
             ("A", "在模拟网关里把 to_confirm 改为 true", "仅用这个测试标记观察事务，不发生扣款"),
             ("B", "支付事务退出前读取标记", "仍为 false"),
             ("A", "模拟网关返回失败", "执行提交回调后抛出 ValidationError"),
             ("B", "失败后读取", "标记已为 true，结算处理时间已清空，未建单"),
         ], [*pay, ref(1101, "网关失败"), ref(1104, "转为校验异常"),
             ref(2055, "清空处理时间"), ref(20, "退出事务后重抛", "core/transactions")])

    case("payment-db-error", "数据库异常只回滚支付阶段", "模拟网关触发数据库异常，测试标记被撤销，上一段已提交的处理时间仍在。",
         ["payment"], "pay", "Checkout Payment", ["dbError"], [
             ("A", "写入同样的 to_confirm 测试标记", "当前事务内改为 true"),
             ("A", "故意执行除零查询", "PostgreSQL 返回 22012，支付事务回滚，提交回调未触发"),
             ("B", "失败后读取", "标记仍为 false，准备阶段的处理时间仍在，未建单"),
         ], [ref(1889, "准备阶段设置处理时间"), *pay,
             ref(15, "数据库异常直接向外抛出", "core/transactions")])

    runner = Path(__file__).resolve()
    return dict(
        pin=pin, engine=engine, django=django, migrations=migrations, ok=True,
        scope="在临时数据库以两个独立连接重放 Saleor 的 complete_checkout。"
              "单商品、无运费、无券。交易记录路径允许未支付下单。"
              "支付网关、建单通知和邮件由探针代替，未覆盖 GraphQL 请求、真实扣款或消息送达。",
        method="A 执行 Saleor 服务。B 用 FOR UPDATE NOWAIT 尝试加锁，55P03 表示锁冲突。"
               "B 的独立语句结束即提交。按实际 SQL 顺序插入并发操作，不依赖延时。",
        runner=runner.relative_to(root).as_posix(), runnerHash=fingerprint(runner),
        helpers={"scripts/" + f: fingerprint(root / "scripts" / f)
                 for f in ("saleor_database.py", "saleor_env.py")},
        inputs=inputs, cases=cases, observations=runs,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", type=Path, default=root / "output/pg-15/package/native/bin")
    args = parser.parse_args()
    check_tree()
    with postgres(args.pg_bin) as url:
        prepare(database=url, tests=True)
        import django
        django.setup()
        import saleor.urls  # Load the same GraphQL types as manage.py.
        from django.db import connections
        try:
            print("Applying Saleor migrations to a fresh local cluster", flush=True)
            migrations = migrate()
            engine, runs = experiment(url)
            result = evidence(engine, django.get_version(), migrations, runs)
        finally:
            connections.close_all()
    check_tree()
    out = root / "vendor/saleor-locks.json"
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(engine, migrations, "migrations,", len(runs), "runs,", len(result["cases"]), "checks")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # Omit live connection parameters and data even on unexpected failures.
        trace = traceback.extract_tb(exc.__traceback__)[-8:]
        print(" > ".join(f"{Path(t.filename).name}:{t.lineno}" for t in trace), file=sys.stderr)
        print(type(exc).__name__, str(exc) if type(exc) is AssertionError else "", file=sys.stderr)
        sys.exit(1)


