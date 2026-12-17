"""Run source loading and inspector history checks against a running Invaria service."""
import argparse
import gzip
import json
import os
import shutil
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
STOCK = "#saleor/lens/stock/b/risk~ABBA~2"
FIELD = "!entity~stock~available"
COLUMN = "!entity~stockTable~available"


def action(page, name, scope=".dialog"):
    return page.locator(f'{scope} [data-act="{name}"]:visible').first


def source_loading(page, base):
    """Hold one local source request until after navigation. No upstream fetches."""
    with gzip.open(ROOT / "vendor/saleor-index.json.gz") as stream:
        index = json.load(stream)
    file_id = index["files"].index("saleor/warehouse/channel_stock_availability.py")
    url = base + "#saleor/file/" + str(file_id)
    link = url + f"!file~{file_id}~1"
    endpoint = f"**/api/source?id={file_id}"
    held = []
    page.route(endpoint, lambda route: held.append(route))
    page.goto(url)
    action(page, f"show-sfile:{file_id}:1", "#file-detail").click()
    expect(page).to_have_url(link)
    expect(page.locator(".dialog-body")).to_contain_text("正在读取源码")
    assert len(held) == 1
    page.goto(base + STOCK)
    expect(page.locator(".lens-b")).to_be_visible()
    expect(page.locator(".dialog")).to_have_count(0)
    with page.expect_request_finished(predicate=lambda req: req.url == held[0].request.url):
        held[0].fulfill(json={"source": "# delayed response\n"})
    # Let the response handler and its resulting render run before asserting absence.
    page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
    expect(page.locator(".dialog")).to_have_count(0)
    expect(page).to_have_url(base + STOCK)
    page.unroute(endpoint)
    reads = []

    def respond(route):
        reads.append(route.request.url)
        route.fulfill(json={"source": "# refreshed source\n"})

    page.route(endpoint, respond)
    page.goto(link)
    expect(page.locator(".dialog")).to_be_visible()
    count = len(reads)
    page.reload()
    expect(page.locator(".dialog .code-line.marked")).to_contain_text("refreshed source")
    assert len(reads) == count + 1, reads
    expect(page).to_have_url(link)
    page.unroute(endpoint)
    print("Delayed source and direct link reload OK", flush=True)


def references(page, url):
    page.goto(url + "!orm~Stock~fields~warehouse")
    action(page, "dm-view:db").click()
    expect(page).to_have_url(url + "!orm~Stock~db~warehouse_id")
    expect(page.locator(".dialog .db-column h3")).to_have_text("warehouse_id")
    action(page, "dm-view:fields").click()
    expect(page).to_have_url(url + "!orm~Stock~fields~warehouse")
    expect(page.locator(".dialog .field-card h3")).to_contain_text("仓库")

    # A bad address on a valid base must not leave a stale card or highlight.
    page.goto(url + FIELD)
    expect(page.locator(".lr-hit")).to_have_attribute("data-member", "available")
    for target in ("entity~missing", "entity~stock~absent", "orm~Stock~db~unknown",
                   "orm~Stock~fields~missing", "orm~Stock~tree~Product", "orm~Stock~methods~x"):
        page.goto(url + "!" + target)
        expect(page).to_have_url(url)
        expect(page.locator(".dialog")).to_have_count(0)
        expect(page.locator("#root")).to_have_js_property("inert", False)
    print("Foreign key mapping and invalid references OK", flush=True)


def history(page, url):
    page.goto(url)
    opener = action(page, "lc-ref:stock:available", ".lb-members")
    opener.click()
    action(page, "lc-ref:stockTable:available").click()
    action(page, "lc-ref:stock:available").click()
    expect(page).to_have_url(url + FIELD)
    page.go_back()
    expect(page).to_have_url(url + COLUMN)
    page.go_forward()
    expect(page).to_have_url(url + FIELD)
    # The last card has the same URL as the first, but still has a parent.
    expect(action(page, "close")).to_be_visible()
    page.reload()
    action(page, "close").click()
    expect(page).to_have_url(url + COLUMN)
    action(page, "close-all").click()
    expect(page).to_have_url(url)
    expect(page.locator(".dialog")).to_have_count(0)

    # Chromium can evict the first entry once 50 items are in history.
    opener.click()
    page.evaluate("""async () => {
        for (let i = 0; i < 54; i++) {
            const key = i % 2 ? 'stock' : 'stockTable';
            document.querySelector('.dialog [data-act="lc-ref:' + key + ':available"]').click();
            await new Promise(requestAnimationFrame);
        }
    }""")
    expect(page).to_have_url(url + FIELD)
    action(page, "close-all").click()
    expect(page).to_have_url(url)
    expect(page.locator(".dialog")).to_have_count(0)
    expect(opener).to_be_focused()
    print("Cyclic references, history restoration and 55-level close OK", flush=True)


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:4173/", help="running Invaria service")
    parser.add_argument("--chromium", default=os.getenv("CHROMIUM") or shutil.which("chromium"))
    parser.add_argument("--screenshots", type=Path, help="optional output directory for failures")
    args = parser.parse_args()
    base = args.url.rstrip("/") + "/"
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium)
        page = browser.new_page(viewport={"width": 1366, "height": 768}, locale="zh-CN", reduced_motion="reduce")
        page.set_default_timeout(10000)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
        try:
            source_loading(page, base)
            references(page, base + STOCK)
            history(page, base + STOCK)
            assert not errors, errors
        except Exception:
            print("Failure at", page.url, errors, flush=True)
            if args.screenshots:
                args.screenshots.mkdir(parents=True, exist_ok=True)
                page.screenshot(path=args.screenshots / "source-failure.png")
            raise
        finally:
            browser.close()


if __name__ == "__main__":
    run()
