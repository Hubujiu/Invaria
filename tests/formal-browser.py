"""Optional local browser walkthrough for the standalone reader or full HTML."""
from argparse import ArgumentParser
from pathlib import Path
import shutil

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PARSER = ArgumentParser(description=__doc__)
PARSER.add_argument("--file", type=Path, default=ROOT / "output/Invaria-reader.html")
PARSER.add_argument("--chromium", default=shutil.which("chromium"))
PARSER.add_argument("--screenshots", type=Path)
BASE = "http://localhost:31219/"
MATRIX = """
async () => {
  const seen = {};
  const get = sel => document.querySelector(sel);
  const list = sel => [...document.querySelectorAll(sel)];
  const check = (ok,message) => {if (!ok) throw new Error(location.hash+' '+message);};
  const go = async hash => {
    if (location.hash === hash) return;
    const ready = new Promise(resolve => addEventListener('hashchange',resolve,{once:true}));
    location.hash=hash;
    await ready;
  };
  const chosen = cls => get('.fm-'+cls+'[aria-pressed=true]');
  const read = key => get('[data-fm-key="'+key+'"]');
  const policies = {risk:[13,14,4],fixed:[14,14,0],base:[14,14,0],split:[13,14,4],cas:[14,16,0]};
  for (const [key,[n,m,bad]] of Object.entries(policies)) {
    const nodes=new Set(), arcs=new Set(), refs=new Set();
    let visits=0;
    for (const order of ['AABB','ABAB','ABBA','BAAB','BABA','BBAA']) {
      const overlap=!['AABB','BBAA'].includes(order);
      const length=key==='cas'&&overlap ? 5 : 4;
      for (let i=0;i<=length;i++) {
        const here='#formal/'+key+'/'+order+'/'+i;
        await go(here);
        const id=chosen('state').querySelector('b').textContent;
        const steps=list('.fm-step');
        check(chosen('step')===steps[i]&&steps.length===length+1,'step count');
        check(chosen('order').textContent.trim()===order,'schedule selection');
        check(chosen('state').getAttribute('aria-label').startsWith(id+'，'),'status label');
        check(chosen('step').querySelector('small').textContent===id,'timeline state');
        check(get('.fm-head h2').textContent.startsWith(id+'　'),'implementation state');
        check(list('.fm-state').length===n,'state count');
        check(list('.fm-orders .fm-violates').length===bad,'violation count');
        check(get('.fm-right .fm-code-mark'),'source focus');
        check(get('.fm-counts').children.length===4,'two reads and aggregate values');
        check(!get('.fm-root').innerText.includes('undefined'),'missing text');
        const overflow = list('.fm-root *').filter(el=>el.offsetHeight>0&&el.clientWidth>0&&el.scrollWidth>el.clientWidth+2);
        check(!overflow.length,'overflow in '+overflow.map(e=>e.className).join());
        for(const node of list('.fm-state')) {
          const box=node.getBoundingClientRect();
          check(box.width>=50 && box.height>=40,'state target too small');
          check(node.getAttribute('aria-label').includes('成功'),'state description');
        }
        nodes.add(id);
        if (i) arcs.add(steps[i-1].querySelector('small').textContent+'>'+id);
        visits++;
        if (i===length) {
          const vals=list('.fm-counts b').map(el=>el.textContent);
          const fails=bad&&overlap;
          check(vals[3]===(fails?'2':'1'),'success count');
          check(vals[2]===(fails&&key==='split'?'−1':'0'),'final balance');
        }
        for(const ref of list('.fm-ref-list button')) {
          const dest=ref.dataset.fm;
          const name=ref.dataset.fmKey;
          if (refs.has(name)) continue;
          refs.add(name);
          await go('#formal/'+dest);
          check(read(name).getAttribute('aria-pressed')==='true','active source');
          check(get('.fm-right .fm-code-mark'),'unmarked source');
        }
        await go(here+'/spec');
        check(get('.fm-file span').textContent.includes('SharedLimit.tla'),'unmapped action');
        check(get('.fm-code-mark'),'missing definition');
      }
    }
    check(nodes.size===n&&arcs.size===m,'every state and transition must occur');
    for(const node of list('.fm-state')) {
      const dest=node.dataset.fm, id=node.querySelector('b').textContent;
      await go('#formal/'+dest);
      check(chosen('state').querySelector('b').textContent===id,'reachable node');
    }
    await go('#formal/'+key+'/ABAB/4/checks');
    check(list('.fm-test').length===4,'invariants');
    check(list('.fm-test .fm-bad').length===(bad?2:0),'counterexample count');
    await go('#formal/'+key+'/ABAB/4/bounds');
    check(get('.fm-bounds').textContent.includes('C(4, 2) = 6'),'assumption panel');
    seen[key]={nodes:n,arcs:m,visits,refs:refs.size};
  }
  return seen;
}
"""


def test(args, browser, width, height):
    page = browser.new_page(viewport={"width": width, "height": height})
    page.set_default_timeout(6000)
    errors = []
    used = []

    def serve(request):
        if request.request.url == BASE:
            request.fulfill(path=args.file, content_type="text/html")
        else:
            used.append(request.request.url)
            request.abort()

    def click(key):
        item = page.locator('[data-fm-key="' + key + '"]')
        dest = item.get_attribute("data-fm")
        item.click()
        page.wait_for_function("hash => location.hash === hash", arg="#formal/" + dest)
        page.wait_for_selector(".fm-state[aria-pressed=true]")

    def image(name):
        if args.screenshots:
            args.screenshots.mkdir(exist_ok=True, parents=True)
            page.screenshot(path=args.screenshots / f"formal-{name}-{width}.png")

    page.route("**/*", serve)
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.on("console", lambda msg: errors.append(msg.text) if msg.type in ("error", "warning") else None)
    page.goto(BASE + "#formal/risk/ABAB/4", wait_until="domcontentloaded")
    page.wait_for_selector(".fm-state[aria-pressed=true]")
    page.evaluate("document.fonts.ready")
    image("risk")
    assert "await onRead(available)" in page.locator(".fm-source-lines").inner_text()
    assert page.locator(".fm-state[aria-pressed=true] b").inner_text() == "S11"
    if width <= 820:
        page.locator('[data-act="formal-jump"]').click()
        assert page.locator(".fm-right").bounding_box()["y"] < 300
        image("source")
        page.locator('[data-act="formal-back"]').click()
    click("state-7")
    assert "读数仍是 1" in page.locator(".fm-status p").inner_text()
    click("line-5")
    assert page.url.endswith("risk/ABAB/1")
    page.go_back()
    page.wait_for_selector('[data-fm-key="state-7"][aria-pressed=true]')
    click("step-4")
    click("source-write")
    assert "stock.setAvailable" in page.locator(".fm-code-mark").first.inner_text()
    page.reload()
    page.wait_for_selector('[data-fm-key="source-write"][aria-pressed=true]')
    click("compare")
    assert page.url.endswith("fixed/ABAB/4")
    assert "拒绝" in page.locator(".fm-head h2").inner_text()
    click("mode-cas")
    click("step-4")
    image("cas")
    click("tab-spec")
    assert "Retry" in page.locator(".fm-file").inner_text()
    click("tab-source")
    click("source-retry")
    assert "seen = actual" in page.locator(".fm-code").first.inner_text()
    click("move-1")
    assert "冲突后" in page.locator(".fm-status p").inner_text()
    click("mode-split")
    click("tab-checks")
    image("checks")
    page.locator(".fm-test").first.locator("summary").click()
    assert "Invariant NoOversell is violated." in page.locator(".fm-test .fm-raw").first.inner_text()
    click("proof-NoOversell")
    assert page.url.endswith("split/ABAB/4")
    click("order-AABB")
    assert "没有重叠" in page.locator(".fm-result").inner_text()
    page.locator('[data-fm-key="order-ABBA"]').focus()
    page.keyboard.press("Enter")
    page.wait_for_selector('[data-fm-key="order-ABBA"][aria-pressed=true]')
    assert page.evaluate("document.activeElement.dataset.fmKey") == "order-ABBA"
    result = page.evaluate(MATRIX)
    assert sum(m["visits"] for m in result.values()) == 154
    assert not errors and not used, (errors, used)
    print(width, result)
    page.close()


def main():
    args = PARSER.parse_args()
    with sync_playwright() as engine:
        browser = engine.chromium.launch(executable_path=args.chromium)
        for size in ((1366, 768), (390, 844), (320, 700)):
            test(args, browser, *size)
        browser.close()


if __name__ == "__main__":
    main()

