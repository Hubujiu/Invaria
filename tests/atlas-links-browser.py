"""Browser checks for a custom --links HTML. No network or repository needed."""
import argparse
import json
from pathlib import Path
import shutil

from playwright.sync_api import expect, sync_playwright


def verify(page, data, width, images, opaque=False):
    graphs = {g["id"]: g for g in data["atlas"]}

    def snap(name):
        if images:
            page.screenshot(path=images / f"{name}-{width}.png")

    def fits():
        clipped = page.evaluate("""()=>[...document.querySelectorAll(
            'body,#root,.at-work,.at-aside-scroll,.ap-compact,.ap-detail,.ap-text,.ap-links'
          )].filter(n=>n.clientWidth && n.scrollWidth>n.clientWidth+1).map(n=>n.className)""")
        assert not clipped, (page.url, clipped)

    def goto(hash_):
        page.evaluate("""async hash=>{
          if (location.hash===hash) return;
          const ready=new Promise(resolve=>addEventListener('hashchange',resolve,{once:true}));
          location.hash=hash;
          await ready;
        }""", hash_)

    def source():
        return page.locator(".at-new .at-snippet")

    def offset():
        return page.evaluate("""()=>['.at-aside-scroll','.at-path-scroll'].map(sel=>document.querySelector(sel).scrollTop)""")

    def verify_anchor(p):
        g = graphs[p["graph"]]
        r = next(r for r in [*(r for n in g["nodes"] for r in n["refs"]), *g["context"]] if r["id"] == p["ref"])
        expect(source()).to_have_attribute("data-piece", p["ref"])
        expect(source().locator(".at-mark")).to_have_attribute("data-line", str(r["line"]))
        assert r["match"] in source().locator(".at-mark code").text_content()
        expect(page.locator(".at-pin code")).to_have_text(p["pin"][:7])
        assert page.url.split("#atlas/")[1].split("/")[0] == p["graph"]

    for i, pair in enumerate([] if opaque else data["comparisons"]):
        for reverse in (False, True):
            edge = 2*i+int(reverse)
            start, end = (pair["to"], pair["from"]) if reverse else (pair["from"], pair["to"])
            g = graphs[start["graph"]]
            run = next((r for r in g["scenarios"] if start["owner"] in r["walk"]), None)
            step = run["id"]+"~"+str(run["walk"].index(start["owner"])) if run else "_"
            node = "#atlas/"+g["id"]+"/"+start["owner"]+"/"
            owner=next(n for n in g["nodes"] if n["id"]==start["owner"])
            if not i and not reverse and any(r["id"]==start["ref"] for r in owner["refs"]):
                goto(node+"_/"+step)
                if width <= 820:
                    page.locator(".at-now").click()
                expect(page.locator(f'[data-ref="{start["ref"]}"] .ap-hint')).to_be_visible()
                page.locator(f'[data-ref="{start["ref"]}"]').click()
            else:
                goto(node+start["ref"]+"/"+step+("/full" if i == 1 else ""))
            verify_anchor(start)
            detail = page.locator(f'.ap-detail[data-ap="{edge}"]')
            expect(detail).to_contain_text(pair["why"])
            expect(detail).to_contain_text(end["pin"][:7])
            assert end["pin"] in detail.get_attribute("title")
            compact = page.locator(f'.ap-compact[data-ap="{edge}"]')
            link = compact if i == 0 and compact.count() else detail
            if not i and not reverse:
                if not compact.count():
                    page.locator('[data-ap-list]').click()
                    expect(detail).to_be_focused()
                expect(link).to_be_in_viewport()
                snap("source")
            fits()
            link.evaluate("n=>n.scrollIntoView({block:'center'})")
            link.focus()
            original, scroll = page.url, offset()
            if reverse:
                link.press("Enter")
            else:
                link.click()
            expect(page.locator("[data-ap-return]")).to_be_visible()
            verify_anchor(end)
            expect(page.locator(f'.ap-detail[data-ap="{edge ^ 1}"]')).to_contain_text(pair["why"])
            fits()
            if not i and not reverse:
                snap("target")
            if i % 3 == 1:
                page.go_back()
            elif reverse:
                page.locator(f'.ap-detail[data-ap="{edge ^ 1}"]').click()
            else:
                page.locator("[data-ap-return]").click()
            expect(page).to_have_url(original)
            verify_anchor(start)
            expect(link).to_be_focused()
            assert all(abs(a-b) <= 1 for a,b in zip(scroll,offset())), (original,scroll,offset())
            if not i and not reverse:
                snap("returned")
    if not opaque:
        print(width, len(data["comparisons"])*2, "directions, exact anchors, focus and scroll OK", flush=True)

    # A local definition can be several history entries away. Returning from it
    # should reach the original entry, without inserting a duplicate on top.
    pair=data["comparisons"][0]
    start,end=pair["from"],pair["to"]
    source_hash="#atlas/"+start["graph"]+"/"+start["owner"]+"/"+start["ref"]
    target_hash="#atlas/"+end["graph"]+"/"+end["owner"]+"/"+end["ref"]
    base_hash="#atlas/"+start["graph"]
    for reload in ([False] if opaque else [False, True]):
        goto(base_hash)
        goto(source_hash)
        link=page.locator('.ap-detail[data-ap="0"]')
        link.evaluate("n=>n.scrollIntoView({block:'center'})")
        link.focus()
        original,scroll=page.url,offset()
        link.click()
        expect(page.locator("[data-ap-return]")).to_be_visible()
        local=page.locator(".at-new .at-dep")
        if local.count():
            ref=local.first.get_attribute("data-dep")
            local.first.click()
            expect(source()).to_have_attribute("data-piece",ref)
        if reload:
            page.reload()
        expect(page.locator("[data-ap-return]")).to_be_visible()
        page.locator("[data-ap-return]").click()
        expect(page).to_have_url(original)
        verify_anchor(start)
        expect(link).to_be_focused()
        assert all(abs(a-b)<=1 for a,b in zip(scroll,offset())), (original,scroll,offset())
        page.go_back()
        expect(page).to_have_url(original.split("#")[0]+base_hash)
        expect(page.locator("[data-ap-return]")).to_have_count(0)

    goto(source_hash)
    page.locator('.ap-detail[data-ap="0"]').click()
    expect(page.locator("[data-ap-return]")).to_be_visible()
    goto("#atlas/"+end["graph"])
    goto(target_hash)
    expect(page.locator("[data-ap-return]")).to_have_count(0)
    goto(source_hash)
    expect(page.locator("[data-ap-return]")).to_have_count(0)
    print(width, "opaque" if opaque else "intercepted", "nested back and detached URLs OK", flush=True)


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--reader", type=Path, required=True)
    parser.add_argument("--screenshots", type=Path)
    parser.add_argument("--chromium", default=shutil.which("chromium"))
    args=parser.parse_args()
    if args.screenshots:
        args.screenshots.mkdir(parents=True,exist_ok=True)
    body=args.reader.read_bytes()
    data=json.loads(body.decode().split("const DATA=")[1].split(";\nconst ICONS=")[0])
    assert data.get("comparisons")
    errors=[]
    url="https://reader.invalid/"
    with sync_playwright() as engine:
        browser=engine.chromium.launch(executable_path=args.chromium)
        for w,h in [(1366,768),(390,844),(320,650)]:
            page=browser.new_page(viewport={"width":w,"height":h})
            page.set_default_timeout(5000)
            page.on("pageerror",lambda exc:errors.append(str(exc)))
            page.on("console",lambda msg:errors.append(msg.text) if msg.type in ("warning","error") else None)
            page.route("**/*", lambda route: route.fulfill(content_type="text/html",body=body)
                       if route.request.url==url else (errors.append(route.request.url),route.abort()))
            page.goto(url)
            page.evaluate("document.fonts.ready")
            verify(page,data,w,args.screenshots)
            page.close()
        page=browser.new_page(viewport={"width":390,"height":844})
        page.set_default_timeout(5000)
        page.on("pageerror",lambda exc:errors.append(str(exc)))
        page.route("**/*",lambda route:(errors.append(route.request.url),route.abort()))
        page.set_content(body.decode())
        page.evaluate("document.fonts.ready")
        assert page.url=="about:blank" and page.evaluate("location.origin")=="null"
        verify(page,data,390,None,opaque=True)
        page.close()
        browser.close()
    assert not errors,errors


if __name__=="__main__":
    main()
