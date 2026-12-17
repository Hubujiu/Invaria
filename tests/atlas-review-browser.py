"""Walk the local standalone review using Chromium. Optional Python + Playwright."""
import argparse
import os
import shutil
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


URL = "https://review.invalid/"
ROOT = Path(__file__).resolve().parents[1]


def verify_width(page):
    oversize = page.evaluate("""() => [...document.querySelectorAll(
      'html,main,#grid,.row,.case-top,.box,.piece,.ranges,.subscores,.trial-switch,#viewer,#help'
    )].filter(n=>n.clientWidth && n.scrollWidth>n.clientWidth+1).map(n=>n.className||n.tagName)""")
    assert not oversize, oversize


def test_review(browser, path, dimensions, output, all_links):
    width, height = dimensions
    page = browser.new_page(viewport=dict(width=width, height=height))
    page.set_default_timeout(4500)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type in ["error", "warning"] else None)
    html = path.read_bytes()

    def offline(route):
        if route.request.url != URL:
            errors.append(route.request.url)
            route.abort()
        else:
            route.fulfill(content_type="text/html;charset=utf-8", body=html)

    def action(name):
        return page.locator(f'[data-action="{name}"]').first

    def save(name):
        verify_width(page)
        if output:
            page.screenshot(path=str(output / f"{name}-{width}.png"))

    def open_reader(button, selector):
        button.click()
        frame = page.frame_locator("#viewer iframe")
        expect(frame.locator(selector).first).to_be_visible()
        return frame

    def back():
        page.locator("#return").click()
        expect(page.locator("#viewer iframe")).to_have_count(0)

    page.route("**/*", offline)
    page.goto(URL)
    page.evaluate("document.fonts.ready")
    choices = page.locator("#grid button")
    expect(choices).to_have_count(10)
    save("home")
    action("mode:scores").click()
    save("scores")
    action("mode:lines").click()
    page.select_option("#order", "first")
    assert choices.first.locator(".first").inner_text() == "11"
    page.select_option("#order", "repo")
    action("help").click()
    expect(page.locator("#help")).to_contain_text("410")
    verify_width(page)
    page.keyboard.press("Escape")
    for scenario, counts in enumerate([(13, 4), (16, 5)]):
        action("tab:trial").click()
        action(f"scenario:{scenario}").click()
        for i, count in enumerate(counts):
            expect(page.locator("ol").nth(i).locator("li")).to_have_count(count)
        save("trial" + ("" if not scenario else "-success"))
    open_reader(page.locator("#trials .primary"), ".at-shell")
    back()
    expect(page.locator("#trials")).to_be_visible()
    action("tab:table").click()
    routes = choices.evaluate_all("items=>items.map(b=>b.dataset.action)")
    count = 0
    for route in routes:
        id_ = route.split(":")[1]
        page.locator(f'#grid [data-action="{route}"]').click()
        expect(page.locator("#detail")).to_be_visible()
        verify_width(page)
        if id_ == "scau-logs":
            save("logs")
        detail = page.locator("#detail")
        frame = open_reader(detail.locator(".primary"), ".at-node-focus")
        assert f"#atlas/{id_}/" in page.url
        assert frame.locator(".at-picker").inner_text().strip() == detail.locator(".case-name strong").inner_text()
        back()
        frame = open_reader(detail.locator(".secondary"), ".at-bundle-card")
        if id_ == "scau-logs":
            save("bundle")
        back()
        detail.locator("summary").click()
        pieces = page.locator(".piece")
        ids = pieces.evaluate_all("items=>items.map(b=>b.dataset.action)")
        for i in (range(len(ids)) if all_links else [len(ids)-1]):
            ref = ids[i].split("~")[-1].split("/")[-1]
            frame = open_reader(pieces.nth(i), f'.at-new [data-piece="{ref}"]')
            assert page.url.endswith(ids[i]), (page.url, ids[i])
            if id_ == "scau-logs" and i == len(ids)-1:
                save("piece")
                frame.locator('[data-at="back"]:visible').first.click()
                page.wait_for_function("old=>!location.href.endsWith(old)", arg=ids[i])
                assert page.url.startswith(URL + "#atlas/")
            back()
            assert page.url.endswith("#compare/" + id_)
            expect(pieces.nth(i)).to_be_focused()
            expect(pieces.nth(i)).to_be_visible()
            count += 1
        if id_ == "scau-logs":
            save("returned")
        if width <= 950:
            action("list").click()
        verify_width(page)
    assert count == (75 if all_links else 10), count
    frame = open_reader(action("#formal/risk/ABAB/4"), ".at-formal")
    expect(frame.locator("body")).to_contain_text("旧值写回")
    save("formal")
    back()
    page.goto(URL + "#atlas/pi/batch/allStop")
    expect(page.frame_locator("iframe").locator('.at-new [data-piece="allStop"]')).to_be_visible()
    page.reload()
    expect(page.frame_locator("iframe").locator('.at-new [data-piece="allStop"]')).to_be_visible()
    back()
    expect(page.locator("#detail")).to_contain_text("Pi")
    page.close()
    assert not errors, errors[:5]
    print(f"{width}x{height} · 10 graphs, 10 evidence dialogs, {count} excerpts, A/B, formal, deep links · offline")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--file", type=Path, default=ROOT/"output/Invaria-Review.html")
    parser.add_argument("--images", type=Path)
    parser.add_argument("--all-links", action="store_true", help="Check every mobile excerpt too")
    args = parser.parse_args()
    if args.images:
        args.images.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        executable = os.environ.get("CHROMIUM") or shutil.which("chromium")
        browser = p.chromium.launch(executable_path=executable, headless=True)
        for size in [(1366, 768), (390, 844), (320, 650)]:
            test_review(browser, args.file, size, args.images, size[0] == 1366 or args.all_links)
        browser.close()
