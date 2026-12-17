"""Optional e2e checks. Build the two HTML files first. Uses no live service."""
import argparse
import json
import os
import shutil
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
BASE = "https://reader.invalid/"
SIZES = [(1366, 768), (390, 844), (320, 650)]


def button(page, key):
    return page.locator(f'[data-at="{key}"]:visible').first


def goto(page, hash_):
    page.evaluate("""async hash => {
      if (location.hash === hash) return;
      const ready = new Promise(resolve => window.addEventListener('hashchange',resolve,{once:true}));
      location.hash = hash;
      await ready;
    }""", hash_)


def fits(page):
    return page.evaluate("""() => {
      return [...document.querySelectorAll('body,#root,.at-top,.at-work,.at-aside-scroll,.at-path-scroll,.at-dialog-body,.at-code')]
        .filter(n=>n.clientWidth && n.scrollWidth > n.clientWidth + 1)
        .map(n=>[n.className,n.clientWidth,n.scrollWidth])
    }""")


def open_page(browser, filename, size, errors, hash_=""):
    page = browser.new_page(viewport=dict(zip(("width", "height"), size)))
    page.set_default_timeout(3500)
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.on("console", lambda msg: errors.append(msg.text) if msg.type in ("error", "warning") else None)
    body = filename.read_bytes()

    def respond(route):
        if route.request.url == BASE:
            route.fulfill(body=body, content_type="text/html; charset=utf-8")
        else:
            errors.append(route.request.url)
            route.abort()

    page.route("**/*", respond)
    page.goto(BASE + hash_)
    page.evaluate("document.fonts.ready")
    return page


def read_ui(page, narrow):
    expect(page.locator(".at-picker")).to_contain_text("SCAU-Link")
    expect(page.locator(".at-node-focus")).to_have_attribute("data-node", "budget")
    if narrow:
        button(page, "menu").click()
    rail = page.locator(".at-menu-dialog" if narrow else "#root>.at-rail")
    expect(rail.locator(".at-formal-link")).to_be_in_viewport()
    expect(rail.locator('[data-at="about"]')).to_be_in_viewport()
    if narrow:
        page.keyboard.press("Escape")
    if narrow:
        expect(page.locator(".at-now")).to_contain_text("24.49")
        button(page, "paths").click()
        expect(page.locator(".at-path-dialog .at-choice")).to_have_count(6)
        page.keyboard.press("Escape")
        page.locator(".at-now").click()
    source = button(page, "source:wholePeriods")
    source.click()
    expect(page.locator(".at-new .at-mark")).to_have_attribute("data-line", "178")
    direct = page.locator(".at-inline[data-at='dep:feeChoice']")
    direct.click()
    expect(page.locator(".at-new [data-piece]")).to_have_attribute("data-piece", "feeChoice")
    expect(page.locator(".at-new .at-original")).to_have_attribute("target", "_blank")
    button(page, "compare").click()
    expect(page.locator(".at-old [data-piece]")).to_have_attribute("data-piece", "wholePeriods")
    expect(page.locator(".at-compare-on")).to_be_visible()
    assert not fits(page), fits(page)
    page.reload()
    expect(page.locator(".at-compare-on")).to_be_visible()
    page.keyboard.press("Escape")
    expect(page.locator(".at-compare-on")).to_have_count(0)
    page.keyboard.press("Escape")
    expect(page.locator(".at-new [data-piece]")).to_have_attribute("data-piece", "wholePeriods")
    direct.press("Enter")
    expect(page.locator(".at-origin")).to_be_visible()
    page.keyboard.press("Escape")
    expect(direct).to_be_focused()
    button(page, "close").click()
    if narrow:
        button(page, "graph").click()
    expect(page.locator(".at-node-focus")).to_have_attribute("data-node", "budget")
    button(page, "edge:budget-fallback:2").click()
    expect(page.locator(".at-fact")).to_contain_text("本期")
    assert "/fallback/" in page.url
    if narrow:
        button(page, "graph").click()
    button(page, "start").click()
    expect(page.locator(".at-node-focus")).to_have_attribute("data-node", "bill")
    button(page, "end").click()
    expect(page.locator(".at-node-focus")).to_have_attribute("data-node", "remaining")
    button(page, "run:").click()
    expect(page.locator(".at-all .at-block")).to_have_count(9)
    expect(page.locator(".at-all .at-route-edge")).to_have_count(8)
    page.keyboard.press("Control+k")
    page.locator("#at-query").fill("package_fee")
    page.keyboard.press("Enter")
    expect(page.locator(".at-code-panel")).to_be_visible()
    goto(page, "#atlas/scau-logs")
    button(page, "bundle").click()
    assert page.locator(".at-bundle-card").count() >= 4
    first = page.locator(".at-bundle-card code").first
    assert first.text_content().startswith("  ")
    assert first.locator(".at-indent").evaluate("n => n.offsetWidth") == 0
    # Back and explicit return both restore the precise card, expansion,
    # keyboard focus and scroll position across files.
    more = page.locator(".at-bundle-more")
    if more.count():
        more.locator("summary").click()
    middle = page.locator(".at-bundle-more .at-from-source").first if more.count() else page.locator(".at-from-source").nth(2)
    middle.scroll_into_view_if_needed()
    middle.focus()
    y = page.locator(".at-dialog-body").evaluate("e => e.scrollTop")
    for explicit in (False, True):
        middle.press("Enter")
        expect(button(page, "return-card")).to_be_visible()
        if explicit:
            button(page, "return-card").click()
        else:
            page.go_back()
        expect(middle).to_be_focused()
        assert abs(page.locator(".at-dialog-body").evaluate("e => e.scrollTop") - y) < 2
        if more.count():
            assert more.evaluate("e => e.open")
    page.locator('[data-at="card:countText"]').click()
    expect(page.locator(".at-new [data-piece]")).to_have_attribute("data-piece", "countText")
    page.locator(".at-reverse-link:visible").first.click()
    expect(page.locator(".at-node-focus")).to_have_attribute("data-node", "limited")


def check_long_card_label(page):
    """A wide reverse link must not squeeze the symbol into one letter per row."""
    measurements = page.locator(".at-focus-label").first.evaluate("""head => {
      const sample = head.cloneNode(true);
      head.after(sample);
      try {
        const symbol = sample.querySelector('strong'), owner = sample.querySelector('button');
        const number = sample.querySelector('small');
        number.textContent = '04';
        symbol.textContent = 'avifEncoder.encodeAvif.worker.onmessage';
        owner.firstChild.textContent = '58% · 正在编码 AVIF，哪件事先处理？';
        const lines = document.createRange();
        const rows = element => { lines.selectNodeContents(element); return lines.getClientRects().length; };
        return {rows: rows(symbol), numberRows: rows(number),
          stacked: owner.getBoundingClientRect().top >= symbol.getBoundingClientRect().bottom,
          overflow: sample.scrollWidth - sample.clientWidth};
      } finally { sample.remove(); }
    }""")
    assert measurements["numberRows"] == 1, measurements
    assert 1 <= measurements["rows"] <= 2 and measurements["overflow"] <= 1, measurements
    if page.viewport_size["width"] <= 540:
        assert measurements["stacked"], measurements


def check_catalog(page, graphs, questions, thorough):
    total = 0
    for graph in graphs:
        gid = graph["id"]
        base = "#atlas/" + gid
        goto(page, base)
        expect(page.locator(".at-heading h1")).to_have_text(graph["title"])
        expect(page.locator(".at-node-focus")).to_be_in_viewport()
        assert page.locator(".at-scenarios").evaluate("n => n.clientHeight<42")
        assert not fits(page), (gid, fits(page))
        if gid == "cover":
            button(page, "paths").click()
            expect(page.locator(".at-path-dialog .at-choice")).to_have_count(len(graph["scenarios"]) + 1)
            page.locator(".at-path-dialog .at-choice").last.click()
            expect(page.locator(".at-scenarios .at-choice").last).to_be_in_viewport()
        if gid in questions:
            button(page, "bundle").click()
            expect(page.locator(".at-bundle-card")).to_have_count(len(questions[gid]["required"]))
            if gid == "cover":
                check_long_card_label(page)
            if "first" in questions[gid]:
                assert page.locator(".at-bundle-card:visible").evaluate_all("ns => ns.map(n=>n.dataset.card)") == questions[gid]["first"]
            if gid == "mysql":
                expect(page.locator(".at-checks-toggle")).to_have_count(0)
            if gid in ("pi", "cover"):
                target = "parallel" if gid == "pi" else "abortName"
                assert not page.locator(".at-bundle-more").evaluate("n => n.open")
                button(page, "checks").click()
                expect(page.locator("#at-checks")).to_be_visible()
                assert not page.locator(".at-bundle-more").evaluate("n => n.open")
                button(page, "jump-card:" + target).click()
                jumped = page.locator(f'[data-card="{target}"]')
                expect(jumped).to_be_focused()
                expect(jumped).to_be_in_viewport()
                expect(page.locator("#at-checks")).to_be_hidden()
                button(page, "card:" + target).click()
                expect(page.locator(".at-new [data-piece]")).to_have_attribute("data-piece", target)
                button(page, "return-card").click()
                expect(button(page, "card:" + target)).to_be_focused()
            assert not fits(page), (gid, fits(page))
            page.keyboard.press("Escape")
            expect(page.locator(".at-bundle")).to_have_count(0)
        focus = graph.get("focus", graph["start"])
        goto(page, f"{base}/{focus}/_/_")
        expect(page.locator(".at-all .at-block")).to_have_count(len(graph["nodes"]))
        expect(page.locator(".at-all [data-edge]")).to_have_count(len(graph["edges"]))
        assert not fits(page), (gid, fits(page))
        for run in graph.get("scenarios", []):
            route = run["walk"]
            at = len(route) - 1
            goto(page, f"{base}/{route[-1]}/_/{run['id']}~{at}")
            expect(page.locator(".at-node-focus")).to_have_attribute("data-node", route[-1])
            expect(page.locator(".at-node-focus")).to_be_in_viewport()
            expect(page.locator(".at-selected")).to_be_in_viewport()
            assert not fits(page), (gid, run["id"], fits(page))
        refs = [(n["id"], r) for n in graph["nodes"] for r in n["refs"]]
        refs.extend((focus, r) for r in graph.get("context", []))
        for owner, ref in refs if thorough else refs[:1]:
            goto(page, f"{base}/{owner}/{ref['id']}")
            view = page.locator(".at-new [data-piece]")
            expect(view).to_have_attribute("data-piece", ref["id"])
            expect(view.locator(".at-mark")).to_have_attribute("data-line", str(ref["line"]))
            assert ref["match"] in view.locator(".at-mark code").text_content()
            assert not fits(page), (gid, ref["id"], fits(page))
            total += 1
    return total


def old_to_new(page):
    for mode, run, index in (("risk", "ABBA", 2), ("cas", "ABAB", 3)):
        old = f"#saleor/lens/stock/c/{mode}~{run}~{index}"
        goto(page, old)
        expect(page.locator(".lc-archive")).to_contain_text("历史实测仅供对照")
        page.locator(".lc-archive a").click()
        expect(page.locator(".fm-root")).to_be_visible()
        assert f"#formal/{mode}/{run}" in page.url
        if page.viewport_size["width"] < 820:
            button(page, "menu").click()
        page.locator('.at-home[href^="#saleor/lens/stock/"]:visible').click()
        expect(page.locator(".lens-c")).to_be_visible()
        expect(page).to_have_url(BASE + old)
    goto(page, "#atlas/mysql")
    expect(page.locator(".at-picker")).to_contain_text("MySQL")
    page.keyboard.press("Control+k")
    expect(page.locator("#at-query")).to_be_focused()
    page.keyboard.press("Escape")
    page.go_back()
    expect(page.locator(".lens-c")).to_be_visible()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--reader", type=Path, default=ROOT / "output/Invaria-reader.html")
    parser.add_argument("--standalone-only", action="store_true")
    args = parser.parse_args()
    graphs = [json.loads(f.read_text("utf-8")) for f in sorted((ROOT / "examples/atlas").glob("*.flow.json"))]
    questions = json.loads((ROOT / "docs/atlas/questions.json").read_text("utf-8"))
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get("CHROMIUM") or shutil.which("chromium"))
        for w, h in SIZES:
            page = open_page(browser, args.reader, (w, h), errors)
            read_ui(page, w < 820)
            total = check_catalog(page, graphs, questions, w != 390)
            page.close()
            if not args.standalone_only and w != 320:
                page = open_page(browser, ROOT / "index.html", (w, h), errors, "#saleor/lens/stock")
                old_to_new(page)
                page.close()
            print(f"{w}x{h} · {len(graphs)} graphs · {total} source locations · OK", flush=True)
        browser.close()
    assert not errors, errors


if __name__ == "__main__":
    main()
