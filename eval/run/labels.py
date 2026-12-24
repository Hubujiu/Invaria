"""Prepare an offline blind worksheet, or compare two completed worksheets.

A match is a mechanical check only. An organizer still has to confirm that two
different people worked independently. Never bundle a key in the blind file.
"""

import hashlib
import html
import json
from pathlib import Path
import re
import sys

HEAD = """<!doctype html>
<html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
<title>Invaria · I03 独立抽检</title>
<style>
body{max-width:900px;margin:auto;font:16px/1.65 system-ui;background:#f4f6f7;color:#152735;padding:1.5em}
h1{font-size:1.7em}h2{font-size:1em;overflow-wrap:anywhere}p{margin:.55em 0}
header,section{background:white;border:1px solid #d7e1e8;border-radius:.6em;padding:1.25em;margin-bottom:1em}
pre,textarea,code{font:14px/1.55 ui-monospace,monospace}pre{overflow:auto;padding:1em;background:#f1f5f6;tab-size:2}
textarea{box-sizing:border-box;width:100%;padding:.5em}input,button{font-size:1em;padding:.5em}
button{color:white;background:#006654;border:none;border-radius:.3em}progress{accent-color:#006654}
footer{position:sticky;bottom:0;padding:1em;background:#f4f6f7;display:flex;flex-wrap:wrap;align-items:center;gap:1em}
</style><body>
<header><h1>Invaria &nbsp;·&nbsp; I03 声明抽检</h1>
<p>请独立检查以下 18 个文件。只阅读本页源码，完成前请勿查看评测结果、他人答案或借助模型。请保留重复声明。页内填写仅用于导出，不会上传或自动保存。</p>
<p>记录 JS / TS 命名函数声明、具名方法及方法签名、构造器和访问器、直接绑定函数表达式或箭头函数的变量、类、接口、类型别名、枚举。仅收录标识符、私有标识符与 constructor。表达式内部自带的名称不另计。Python 记录函数、类与单名赋值的 lambda。</p>
<p>每项一行，写 <code>类别 父链.名称@行:列</code>，例如 <code>function Cart.add@3:7</code>。类别用 <code>function class type interface enum</code>，父链只放同口径的外层声明。名称首字符的行、列均从 1 开始，竖线后即为第 1 列，按 UTF-16 计列。无需填写结束位置。没有声明填 <code>-</code>。</p>
<p>有歧义时可写 <code>?</code> 后附原因。此类回答保留待裁定。</p>
<label>评阅代号 <input type="text" id="alias" maxlength="50" autocomplete="off" placeholder="使用独立匿名代号"></label></header>"""
TAIL = """
<footer><progress max="18" value="0"></progress><output></output><button id="save">导出本地 JSON</button></footer>
<script>
const items = Array.from(document.querySelectorAll('textarea'))
const alias = document.getElementById('alias')
function update() {
  const n = items.filter(x => x.value.trim()).length
  document.querySelector('progress').value = n
  document.querySelector('output').textContent = n + ' / ' + items.length
  document.getElementById('save').disabled = !alias.value.trim() || n !== items.length
}
document.addEventListener('input', update)
update()
document.getElementById('save').onclick = () => {
  const answers = Object.fromEntries(items.map(el => [el.id, el.value.trim()]))
  const body = JSON.stringify({worksheet:'__HASH__', reviewer:alias.value.trim(), answers}, null, 2)
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([body], {type:'application/json'}))
  a.download = 'I03-' + alias.value.replace(/[^a-zA-Z0-9_-]/g, '_') + '.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 3000)
}
</script></body></html>"""


def prepare(source):
    text = source.read_text()
    worksheet = hashlib.sha256(text.encode()).hexdigest()
    parts = re.split(r'(?m)^(F\d{2} [^\n]+)\n', text)
    assert len(parts) == 37
    docs = [HEAD]
    for title, body in zip(parts[1::2], parts[2::2]):
        label = title[:3]
        docs.append(
            f'<section><h2>{html.escape(title)}</h2><pre>{html.escape(body.rstrip())}</pre>'
            f'<label for="{label}">{label} 声明</label>'
            f'<textarea rows="3" id="{label}" spellcheck="false"></textarea></section>'
        )
    docs.append(TAIL.replace('__HASH__', worksheet))
    return worksheet, '\n'.join(docs)


def expected(key):
    return {
        tag: sorted(
            f"{kind} {'.'.join(owner + [name])}@{line}:{col}"
            for kind, owner, name, line, col, *_ in value['rows']
        )
        or ['-']
        for tag, value in key.items()
    }


def compare(worksheet, reference, rows):
    assert len(rows) == 2 and len({r['reviewer'].strip().casefold() for r in rows}) == 2
    for row in rows:
        assert row['reviewer'].strip() and row['worksheet'] == worksheet
        assert set(row['answers']) == set(reference) and all(s.strip() for s in row['answers'].values())
    disputes = {}
    for label, standard in reference.items():
        votes = [sorted(s.strip() for s in r['answers'][label].splitlines() if s.strip()) for r in rows]
        if votes[0] != standard or votes[1] != standard:
            disputes[label] = {'compiler': standard, 'submitted': votes}
    return {
        'worksheet': worksheet,
        'manualIdentityAndIndependence': 'organizer must verify',
        'files': len(reference),
        'bothMatch': len(reference) - len(disputes),
        'adjudicate': disputes,
    }


if __name__ == '__main__':
    folder = Path(sys.argv[1])
    worksheet, page = prepare(folder / 'declarations.txt')
    if len(sys.argv) == 3:
        Path(sys.argv[2]).write_text(page)
    elif len(sys.argv) == 4:
        key = expected(json.loads((folder / 'declarations.json').read_bytes()))
        result = compare(worksheet, key, [json.loads(Path(p).read_bytes()) for p in sys.argv[2:]])
        print(json.dumps(result, ensure_ascii=False, indent=2))
        sys.exit(int(bool(result['adjudicate'])))
    else:
        sys.exit('Usage: labels.py AGENT_FOLDER worksheet.html | first.json second.json')
