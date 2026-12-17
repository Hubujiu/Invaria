"""Optional end-to-end checks. Run with Python + Playwright after npm run build."""
import argparse
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
VIEWPORTS = [(1366, 768), (390, 844)]


def action(page, name, scope="main"):
    return page.locator(f'{scope} [data-act="{name}"]:visible').first


def check_width(page):
    overflow = page.locator("html, body, .page-scroll, .dialog").evaluate_all("""
        els => els.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
                 .map(el => [el.className || el.tagName, el.scrollWidth, el.clientWidth])
    """)
    assert not overflow, f"{page.url}: horizontal overflow {overflow}"


def old_routes(page, base, exhaustive):
    """The new workspace must leave the established Saleor evidence intact."""
    page.goto(base)
    main = page.locator("main")
    expect(main).to_contain_text("核心能力")
    if exhaustive:
        script = """
          import {businessFlows} from './model/flow-catalog.mjs';
          console.log(JSON.stringify(Object.values(businessFlows).map(g =>
            [g.id, g.start, g.nodes.map(n => [n.id,n.label]), g.edges.map(e => e.id)])));
        """
        graphs = json.loads(subprocess.check_output(
            ["node", "--input-type=module", "-e", script], cwd=ROOT))
        for chain, start, nodes, edges in graphs:
            page.goto(f"{base}#saleor/chain/{chain}/{start}")
            expect(main.locator(f'[data-vertex="{start}"].current')).to_have_count(1)
            assert main.locator(".fl-grid [data-edge]").evaluate_all(
                "els => els.map(e => e.dataset.edge).sort()") == sorted(edges), chain
            for vertex, label in nodes:
                node = main.locator(f'[data-vertex="{vertex}"] .fl-hit')
                node.click()
                expect(node).to_have_attribute("aria-pressed", "true")
                expect(main.locator(".lens-head h2")).to_have_text(label)
        print(f"Saleor: {len(graphs)} flows, {sum(len(g[2]) for g in graphs)} nodes, "
              f"{sum(len(g[3]) for g in graphs)} edges", flush=True)

    checkout = base + "#saleor/chain/checkout/allocate/"
    page.goto(checkout + "branch~short")
    scenario = page.locator("#flow-scenario")
    proof = page.locator(".fl-evidence")
    for outcome, target in [("shortage", "earlyShort"), ("race", "short"), ("success", "writeAllocation")]:
        for path in ("transaction", "payment"):
            selected = path + "-" + outcome
            scenario.select_option(selected)
            expect(scenario).to_have_value(selected)
            expect(main.locator(".fl-card.current")).to_have_attribute("data-vertex", target)
            expect(proof).to_contain_text("HTTP 200")
            if outcome == "shortage":
                expect(proof).to_contain_text("available_quantity = 1")
                expect(proof).not_to_contain_text("锁内可用")
            if outcome == "race":
                expect(proof).to_contain_text("available_quantity = 0")
                expect(proof).to_contain_text("锁内可用 1 件")
                reserved = proof.locator("tr").filter(has_text="Reservation.quantity")
                expect(reserved.locator("td").last).to_have_text("2" if path == "payment" else "0")
            if outcome == "success":
                expect(proof.locator("tr").filter(has_text="实物库存").locator("td").last).to_have_text("7")
                expect(proof.locator("tr").filter(has_text="已分配").locator("td").last).to_have_text("2")

    race = checkout + "branch~short~payment-race~13~payment"
    page.goto(race)
    for switch, evidence in [("dm-method:allocate", "warehouse.management.allocate_stocks"),
                             ("flow-view:tx", "支付对象")]:
        action(page, switch, ".node-insight").click()
        expect(page.locator(".node-insight")).to_contain_text(evidence)
        action(page, "dm-tab:summary", ".node-insight").click()
        expect(page).to_have_url(race)
        expect(scenario).to_have_value("payment-race")
        expect(page.locator(".fl-walk")).to_contain_text("第 14 步")
    page.goto(checkout + "tx~transaction~create~evidence")
    expect(page.locator(".node-insight")).to_contain_text("55P03")

    page.goto(base + "#saleor/chain/prices/priceEvent/branch~nextBatch~two-batches~5")
    for index in range(6, 12):
        action(page, f"flow-visit:{index}").click()
    expect(main.locator(".fl-card.current")).to_have_attribute("data-vertex", "nextBatch")
    expect(main.locator(".fl-walk")).to_contain_text("第 12 步")
    page.reload()
    expect(main.locator(".fl-walk")).to_contain_text("第 12 步")

    page.goto(base + "#saleor/entities/Stock~methods~allocate")
    expect(main.locator(".node-insight")).to_contain_text("warehouse.management.allocate_stocks")
    action(page, "dm-entity:Stock:fields:quantity_allocated", ".node-insight").click()
    expect(main.locator(".node-insight")).to_contain_text("warehouse_stock.quantity_allocated")
    page.goto(base + "#saleor/chain/publish/productInput")
    action(page, "dm-tab:api").click()
    action(page, "lc-orm:Product:fields:name").click()
    expect(page.locator(".dialog .field-card")).to_contain_text("product_product.name")
    close_all(page)
    check_width(page)


def close_all(page):
    action(page, "close-all", ".dialog").click()
    expect(page.get_by_role("dialog")).to_have_count(0)
    expect(page.locator("#root")).not_to_have_attribute("inert", "")


def check_code(page, text):
    line = page.locator(".dialog .code-line.marked code")
    expect(line).to_contain_text(text)
    expect(line).to_be_in_viewport()
    check_width(page)


def saleor_traces(page, base):
    """Check the PostgreSQL evidence separately from the editable examples."""
    route = base + "#saleor/chain/checkout/allocate/race~race~1"
    page.goto(route)
    dialog = page.get_by_role("dialog")
    current = page.locator(".st-lane.current")
    expect(current).to_be_in_viewport()

    # Filtering Allocation must use its fields even while the graph shows Stock.
    action(page, "lc-orm:Allocation:fields:", ".st-pane").click()
    dialog.locator("details").filter(has_text="全部属性与列").first.locator("summary").first.click()
    dialog.locator("#lr-field-search").fill("order_line")
    results = dialog.locator("#lr-field-results")
    expect(results).to_contain_text("order_line_id")
    expect(results).not_to_contain_text("quantity_allocated")
    close_all(page)

    action(page, "lc-orm:Stock:fields:quantity_allocated", ".st-pane").click()
    field = dialog.locator(".field-card")
    expect(field).to_contain_text("Stock.quantity_allocated")
    action(page, "dm-column:quantity_allocated", ".dialog").click()
    expect(dialog.locator(".db-column")).to_contain_text("quantity_allocated")
    page.reload()
    expect(dialog.locator(".db-column")).to_be_in_viewport()
    page.keyboard.press("Escape")
    expect(field).to_contain_text("Stock.quantity_allocated")
    close_all(page)
    expect(page).to_have_url(route)
    expect(current).to_be_in_viewport()

    page.locator('.st-why [data-act^="show-sfile:"]').first.click()
    check_code(page, "select_for_update")
    action(page, "lc-orm:Stock:methods:allocate", ".dialog").click()
    expect(dialog).to_contain_text("warehouse.management.allocate_stocks")
    close_all(page)

    paths = {
        "stock": ["readyOrder", "allocate", "writeAllocation", "writeAllocation", "orderResult"],
        "rollback": ["writeAllocation"] * 4,
        "payment-race": ["precheck", "payPhase", "readyOrder", "allocate", "short", "handleShort", "stockError"],
        "race": ["precheck", "readyOrder", "short", "handleShort", "stockError"],
    }
    lanes = page.locator(".st-lane")
    for mode, vertices in paths.items():
        action(page, "lc-stock-trace:" + mode, ".st-pane").click()
        expect(lanes).to_have_count(len(vertices))
        for index, vertex in enumerate(vertices):
            lanes.nth(index).click()
            expect(lanes.nth(index)).to_have_attribute("aria-pressed", "true")
            expect(page.locator(".fl-card.current")).to_have_attribute("data-vertex", vertex)
            check_width(page)
    print("Saleor: four PostgreSQL traces, 21 selected events", flush=True)


def virtual_entities(page, base):
    """Trace a real argument from caller to declaration and back."""
    dialog = page.get_by_role("dialog")
    for route, group in [("draft/draftAllocate", "preorder"), ("fulfill/package", "fulfill"),
                         ("checkout/allocate", "allocate")]:
        page.goto(base + "#saleor/chain/" + route)
        action(page, "lc-virtual:" + group).click()
        expect(dialog.locator(f'[data-virtual="{group}"]')).to_contain_text("虚拟实体")
        check_width(page)
        if group != "allocate":
            close_all(page)
    target = "lc-virtual:allocate:check_reservations"
    action(page, target, ".dialog").click()
    selected = dialog.locator(".lr-hit")
    expect(selected).to_contain_text("bool = False")
    expect(selected.locator(".lv-site")).to_have_count(4)
    # Declaration, read, explicit argument and omission all link back to the same member.
    expect(selected.locator(".lv-site").last).to_contain_text("默认值")
    for source, line in [
        (selected.locator(":scope > .lr-source"), "check_reservations: bool = False"),
        (selected.locator(".lr-links .lr-source").first, "checkout_lines, check_reservations"),
        (selected.locator(".lv-site button").first, "check_reservations=True"),
        (selected.locator(".lv-site button").last, "allocate_stocks("),
    ]:
        source.click()
        check_code(page, line)
        action(page, target, ".dialog").click()
        expect(selected).to_have_attribute("data-member", "check_reservations")
    action(page, "lc-expand", ".dialog").click()
    page.reload()
    expect(page.locator(".lr-full")).to_be_visible()
    expect(selected).to_have_attribute("data-member", "check_reservations")
    expect(selected).to_be_in_viewport()
    close_all(page)
    expect(page).to_have_url(base + "#saleor/chain/checkout/allocate")


def share_links(page, base):
    route = base + "#saleor/lens/stock"
    page.goto(route)
    expect(page.locator(".lens-c")).to_be_visible()
    state = "/fixed~BAAB~2"
    page.goto(route + "/c" + state)
    for view in "abc":
        action(page, "lc-version:" + view).click()
        expect(page).to_have_url(route + "/" + view + state)
        expect(action(page, "lc-run:BAAB")).to_have_attribute("aria-pressed", "true")
        expect(action(page, "lc-mode:fixed")).to_have_attribute("aria-pressed", "true")

    # Direct links must also close correctly in a tab without an opener.
    location = route + "/c/risk~ABAB~3"
    page.goto(location + "!entity~stock~available~full")
    hit = page.locator('.dialog [data-entity="stock"] .lr-hit[data-member="available"]')
    expect(hit).to_be_in_viewport()
    page.keyboard.press("Control+k")
    search = page.locator("#quick-search")
    expect(search).to_be_focused()
    search.fill("allocate_stocks")
    expect(action(page, "lc-virtual:allocate", ".dialog")).to_be_visible()
    page.keyboard.press("Escape")
    expect(hit).to_be_in_viewport()
    close_all(page)
    expect(page).to_have_url(location)
    page.goto(location + "!code~riskCheck~full")
    check_code(page, "if (available < qty)")
    page.reload()
    check_code(page, "if (available < qty)")
    close_all(page)
    expect(page).to_have_url(location)


def step_button(page, index):
    return page.locator(f'main [data-act="lc-step:{index}"][aria-label]:visible').first


def proof_routes(page, view):
    """Reach the bounded TLC logs from the diagram and the shared model."""
    if page.viewport_size["width"] == 390:
        panels = ("flow", "record") if view == "c" else ("record", "flow")
        for target in panels:
            action(page, "lc-jump:" + target).click()
            panel = page.locator(f'[data-lc-panel="{target}"]')
            expect(panel).to_be_focused()
            expect(panel).to_be_in_viewport()

    dialog = page.get_by_role("dialog")
    action(page, "lc-proof:Stale").click()
    expect(dialog).to_contain_text("12 个不同状态")
    action(page, "lc-code:model", ".dialog").click()
    check_code(page, "IF Atomic THEN available ELSE seen[c]")
    action(page, "lc-proof:Atomic", ".dialog").click()
    expect(dialog).to_contain_text("14 个不同状态")
    expect(dialog).to_contain_text("有限模型通过")
    page.keyboard.press("Escape")
    check_code(page, "IF Atomic THEN available ELSE seen[c]")
    close_all(page)


def lens_routes(page, base, view, screenshots):
    width = page.viewport_size["width"]
    stage = page.locator(".lc-stage")
    dialog = page.get_by_role("dialog")

    def modal(name):
        return action(page, name, ".dialog")

    def click(name):
        action(page, name).click()

    def shot(name):
        if screenshots:
            page.evaluate("document.fonts.ready")
            page.screenshot(path=screenshots / f"{view}-{width}-{name}.png", animations="disabled")

    def member(entity, field):
        target = dialog.locator(f'[data-entity="{entity}"] .lr-hit[data-member="{field}"]')
        expect(target).to_be_visible()
        expect(target).to_be_in_viewport()

    route = base + "#saleor/lens/stock/" + view
    page.goto(route)
    expect(page.locator(f".lens-{view}")).to_be_visible()
    expect(stage).to_contain_text("双连接")
    expect(action(page, "lc-run:ABAB")).to_have_attribute("aria-pressed", "true")
    check_width(page)
    shot("stock-risk")
    # Follow a field to its column and source, then back to the owner through history.
    origin = action(page, "lc-ref:stock:available")
    origin.scroll_into_view_if_needed()
    start_y = page.locator(".lc-page").evaluate("e=>e.scrollTop")
    origin.press("Enter")
    member("stock", "available")
    expect(page.locator("#root")).to_have_attribute("inert", "")
    for key in ("Shift+Tab", "Tab"):
        page.keyboard.press(key)
        expect(dialog.locator(":focus")).to_have_count(1)
    modal("lc-ref:stockTable:available").click()
    member("stockTable", "available")
    expect(dialog).to_contain_text("数据库表")
    modal("lc-expand").click()
    expect(page.locator(".lr-full")).to_be_visible()
    shot("stock-table")
    modal("lc-code:balance").click()
    check_code(page, "CHECK(available >= 0)")
    modal("close").click()
    member("stockTable", "available")
    modal("lc-ref:stock:available").click()
    member("stock", "available")
    page.go_back()
    member("stockTable", "available")
    page.go_forward()
    member("stock", "available")
    close_all(page)
    expect(origin).to_be_focused()
    assert abs(start_y - page.locator(".lc-page").evaluate("e=>e.scrollTop")) < 2
    expect(page).to_have_url(route)

    click("lc-code:riskCheck")
    check_code(page, "if (available < qty)")
    page.keyboard.press("Escape")
    expect(dialog).to_have_count(0)
    click("lc-code:riskWrite")
    check_code(page, "stock.setAvailable")
    close_all(page)
    proof_routes(page, view)

    # Compare the same six schedules on all five implementations.
    for mode in ("risk", "fixed", "base", "split", "cas"):
        click("lc-mode:" + mode)
        expect(action(page, "lc-mode:" + mode)).to_have_attribute("aria-pressed", "true")
        expect(stage).to_contain_text("教学" if mode in ("split", "cas") else "双连接")
        for run in ("AABB", "BBAA", "ABBA", "BAAB", "BABA", "ABAB"):
            click("lc-run:" + run)
            expect(action(page, "lc-run:" + run)).to_have_attribute("aria-pressed", "true")
            oversold = mode in ("risk", "split") and run not in ("AABB", "BBAA")
            final = "已扣" if mode in ("split", "cas") else "已占"
            expect(step_button(page, 3)).to_have_attribute(
                "aria-label", re.compile(final + r"\s*" + str(2 if oversold else 1)))
            check_width(page)
        if mode in ("fixed", "cas"):
            member_name, source, statement = (("stock:take", "take", "AND available >= ?")
                if mode == "fixed" else ("atomicStock:reserved", "cas", "Atomics.compareExchange"))
            click("lc-ref:" + member_name)
            member(*member_name.split(":"))
            modal("lc-code:" + source).click()
            check_code(page, statement)
            shot("code-" + mode)
            modal("lc-ref:" + member_name).click()
            member(*member_name.split(":"))
            close_all(page)

    click("lc-step:0")
    expect(action(page, "lc-prev")).to_be_disabled()
    click("lc-next")
    page.keyboard.press("ArrowRight")
    expect(page).to_have_url(route + "/cas~ABAB~2")
    page.reload()
    expect(stage.locator('[data-act="lc-step:2"]:is([aria-current="step"],[aria-pressed=true])')).to_be_visible()
    page.keyboard.press("ArrowLeft")
    expect(page).to_have_url(route + "/cas~ABAB~1")
    click("lc-flow:yes")
    expect(page).to_have_url(route + "/cas~ABAB~2")
    click("lc-play")
    expect(action(page, "lc-next")).to_be_disabled(timeout=4500)
    expect(page).to_have_url(route + "/cas~ABAB~3")

    # Virtual grouping retains both original parameters and no fictitious DTO.
    click("lc-topic:account")
    expect(stage).to_contain_text("虚拟实体")
    check_width(page)
    shot("account")
    click("lc-ref:credentials:name")
    member("credentials", "name")
    expect(dialog).to_contain_text("虚拟实体")
    expect(dialog).to_contain_text("password")
    modal("lc-code:credentials").click()
    check_code(page, "update(name, password)")
    close_all(page)
    click("lc-run:missing")
    expect(stage).to_contain_text("false")
    click("lc-run:valid")
    expect(stage).to_contain_text("已调用")

    # An unanswered transfer and a declined one have different recovery paths.
    click("lc-topic:payment")
    expect(stage).to_contain_text("待退")
    shot("payment")
    click("lc-ref:transfer:state")
    member("transfer", "state")
    expect(dialog).to_contain_text("中间层")
    modal("lc-ref:payer:pay").click()
    member("payer", "pay")
    modal("lc-ref:payee:receive").click()
    member("payee", "receive")
    close_all(page)
    for mode, outcome, key, statement in [
        ("failed", "待退", "declined", "refund_pending"),
        ("compensate", "已退回", "refund", "!== 'refund_pending'"),
        ("unknown", "待核对", "unknown", "'unknown'"),
        ("success", "转账完成", "settled", "'settled'"),
    ]:
        click("lc-mode:" + mode)
        expect(stage).to_contain_text(outcome)
        check_width(page)
        click("lc-code:" + key)
        check_code(page, statement)
        close_all(page)
    print(f"Lens {view} @ {width}: five modes × six schedules, both inputs, four payment outcomes", flush=True)


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", help="use a running Invaria server instead of the standalone HTML")
    parser.add_argument("--chromium", default=os.getenv("CHROMIUM") or shutil.which("chromium"))
    parser.add_argument("--screenshots", type=Path, help="optional output directory")
    args = parser.parse_args()
    if args.screenshots:
        args.screenshots.mkdir(parents=True, exist_ok=True)
    base = args.url or "http://127.0.0.1:4173/"
    if not args.url:
        html = (ROOT / "index.html").read_bytes()
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium)
        print("Chromium", browser.version, "service" if args.url else "standalone HTML")
        for width, height in VIEWPORTS:
            page = browser.new_page(viewport={"width": width, "height": height}, locale="zh-CN")
            page.set_default_timeout(10000)
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
            if not args.url:
                # Fulfill only the HTML request. A dependency on another asset or API is a failure.
                def respond(route):
                    if route.request.url == base:
                        route.fulfill(body=html, content_type="text/html; charset=utf-8")
                    else:
                        errors.append(route.request.url)
                        route.abort()
                page.route("**/*", respond)
            try:
                saleor_traces(page, base)
                virtual_entities(page, base)
                share_links(page, base)
                old_routes(page, base, width == VIEWPORTS[0][0])
                for view in "abc":
                    lens_routes(page, base, view, args.screenshots)
                assert not errors, errors
                print(f"{width}×{height} OK", flush=True)
            except Exception:
                print("Failure at", page.url, errors, flush=True)
                if args.screenshots:
                    page.screenshot(path=args.screenshots / f"failure-{width}.png")
                raise
            finally:
                page.close()
        browser.close()


if __name__ == "__main__":
    run()
