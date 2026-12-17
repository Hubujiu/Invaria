"""Acceptance against generated reports, never used by the scanner."""

import argparse
import os
import re
import shutil
import subprocess
import threading
from contextlib import contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

p = argparse.ArgumentParser()
p.add_argument("scau", type=Path)
p.add_argument("tiny", type=Path)
p.add_argument("--screens", type=Path, default=Path("output/screens"))
p.add_argument("--checkout", type=Path)
args = p.parse_args()
args.screens.mkdir(exist_ok=True, parents=True)


@contextmanager
def serve(folder):
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=str(folder)))
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/"
    finally:
        server.shutdown()
        server.server_close()


def shot(name):
    page.mouse.move(10, 10)
    page.screenshot(path=args.screens / (name + ".png"), animations="disabled")
    assert page.evaluate("document.documentElement.scrollWidth<=innerWidth"), name


def click(name):
    page.get_by_role("button", name=name, exact=True).first.click()


def home():
    click("项目全景")
    expect(page.locator("#plot")).to_be_visible()


def find(text, sel="button"):
    return page.locator(sel).filter(has_text=text).first


def at_top():
    page.evaluate("window.scrollTo(0,0)")


def scau():
    expect(page.locator("h1")).to_have_text("SCAU-Link")
    assert page.locator(".tile").count() <= 18
    assert page.locator(".wires path").count() > 0
    shot("01-scau")
    click("入口与边界")
    expect(page.locator("main")).to_contain_text("3 个生产入口")
    for name in [
        "scau-link · wWinMain",
        "scau-auth · wmain",
        "scau-update · wWinMain",
        "scau_nsh_run",
        "Rust 静态库",
    ]:
        expect(find(name, "main *")).to_be_visible()
    shot("02-build")
    expect(page.locator("main")).to_contain_text("C++ 宿主")
    find("scau-nsh", "button.item").click()
    expect(page.locator("h1")).to_have_text("scau-nsh")
    home()
    expect(find("scau-nsh", "button.item")).to_be_visible()
    page.locator("#filter").fill("日志")
    find("查看与筛选日志", ".tile").click()
    shot("03-logs")
    click("展开 / 收起规则")
    expect(page.locator(".step")).to_have_count(12)
    expect(page.locator(".steps")).to_contain_text("循环")
    expect(page.locator(".steps")).to_contain_text("条件")
    find("按级别、时间", "h3 button").click()
    expect(page.locator(".code")).to_contain_text("record.level")
    shot("04-action")
    click("← 返回")
    expect(page.locator(".steps details[open]").first).to_be_visible()
    find("一次日志读取请求", "aside button.item").click()
    expect(page.locator("main")).to_contain_text("Backend.load_logs → query")
    expect(page.locator("main")).to_contain_text("Backend.load_logs → request")
    home()
    expect(page.locator("#filter")).to_have_value("日志")
    page.locator("#filter").fill("LogRecord")
    find("LogRecord", ".entity").click()
    expect(page.locator("aside")).to_contain_text("查看与筛选日志")
    expect(page.locator("aside")).to_contain_text("解析并读取本地记录")
    home()
    page.set_viewport_size(dict(width=390, height=844))
    page.locator("#filter").fill("")
    at_top()
    shot("05-mobile")
    page.set_viewport_size(dict(width=1440, height=1000))


def tiny():
    expect(page.locator("h1")).to_have_text("tinydb")
    shot("06-tiny")
    find("展开全部").click()
    page.locator("#filter").fill("插入")
    page.evaluate("scrollTo(0,160)")
    y = page.evaluate("scrollY")
    find("插入单条文档", ".tile").click()
    find("下一个文档编号", "aside button.item").click()
    expect(page.locator("aside")).to_contain_text("批量写入文档")
    expect(page.locator("aside")).to_contain_text("删除文档与清空表")
    expect(page.locator("main")).to_contain_text("直接读取")
    expect(page.locator("main")).to_contain_text("统一入口候选 2")
    expect(page.locator("main")).to_contain_text("直接写入 · 8")
    find("经写入方法", "summary").scroll_into_view_if_needed()
    page.evaluate("scrollTo(0,440)")
    shot("07-state")
    find("经 Table._get_next_id", "button.item").click()
    expect(page.locator(".code .hl")).to_contain_text("self._get_next_id()")
    home()
    expect(page.locator("#filter")).to_have_value("插入")
    expect(find("收起分组")).to_be_visible()
    assert abs(page.evaluate("scrollY") - y) < 3, (y, page.evaluate("scrollY"))
    page.locator("#filter").fill("")
    click("收起分组")
    at_top()
    click("对照 PR #660 ↗")
    expect(page.locator(".prstrip")).to_contain_text("55 行未映射")
    shot("08-overlay")
    click("PR #660")
    expect(page.locator(".patch")).to_be_visible()
    find("item.startswith", ".patchline").click()
    expect(page.locator("#selection")).to_contain_text("Query.__getattr__")
    expect(page.locator("#selection")).to_contain_text("构造字段查询条件")
    shot("09-pr")
    click("查看另一侧")
    expect(page.locator(".source")).to_contain_text("811910ccf")
    click("← 返回")
    expect(page.locator("#selection")).to_contain_text("Query.__getattr__")
    click("查看此侧源码")
    expect(page.locator(".code .hl")).to_contain_text("item.startswith")
    find("定位原始 diff").click()
    expect(page.locator(".patchline.pick")).to_contain_text("item.startswith")
    find("tests/test_queries.py", ".tabs button").click()
    expect(page.locator("#selection")).to_contain_text("无法映射")
    find("未映射", "summary").click()
    shot("10-unmapped")
    page.set_viewport_size(dict(width=390, height=844))
    shot("11-pr-mobile")
    page.set_viewport_size(dict(width=1440, height=1000))


def web(checkout):
    proc = subprocess.Popen(
        ["node", "server.mjs"], env={**os.environ, "PORT": "0"}, stdout=subprocess.PIPE, text=True
    )
    try:
        origin = re.search(r"http://\S+", proc.stdout.readline())[0]
        page.goto(origin)
        shot("00-start")
        page.locator("[name=repo]").fill(str(checkout.resolve()))
        page.locator("[name=rev]").fill("c5d602a24805188c891c7ca4f2a813e798045bbc")
        click("生成项目全景 →")
        expect(page.locator("h1")).to_have_text("tinydb", timeout=30000)
        click("打开 PR")
        page.locator("[name=pr]").fill("660")
        page.locator("[name=base]").fill("811910ccf6eeb84a76bf5fdd8ce36800737edf22")
        click("核对版本并打开")
        expect(page.locator(".patch")).to_be_visible(timeout=30000)
        expect(page.locator("h1")).to_contain_text("PR #660")
    finally:
        proc.terminate()
        proc.wait(timeout=5)


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=shutil.which("chromium"))
    page = browser.new_page(viewport=dict(width=1440, height=1000))
    page.set_default_timeout(5000)
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    try:
        for folder, trial in [(args.scau, scau), (args.tiny, tiny)]:
            with serve(folder) as url:
                page.goto(url + "index.html")
                trial()
                print("OK", trial.__name__)
        if args.checkout:
            web(args.checkout)
            print("OK localhost form + PR")
    except Exception:
        print("Browser errors", errors)
        page.screenshot(path=args.screens / "failure.png")
        raise
    assert not errors, errors
    browser.close()
