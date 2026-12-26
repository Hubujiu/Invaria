"""Prepare a one-report-per-reader exercise. Readers cannot see the labels or other sessions."""

from pathlib import Path
import hashlib
import json
import random
import sys

PROJECTS = ['bullmq', 'django-oscar', 'huey', 'python-diskcache']
random.Random(3917).shuffle(PROJECTS)
FIELDS = ['opal', 'harbor', 'mint', 'bronze']
PR = ['larch', 'mist']


def save(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n')


def read(path):
    return json.loads(path.read_bytes())


def fingerprint(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def plan(labels, docs, market, base):
    base.mkdir()
    for seat, name in zip(FIELDS, PROJECTS, strict=True):
        folder = base / seat
        folder.mkdir()
        answer = read(labels / (name + '.json'))
        prompt = {
            'task': '你接手一个没有源码权限的新会话。只读 report.md。请给出治理结论、违规依据、可复用的业务路径和条件，回答两道情景题。不要用项目常识补全空白。缺证时用 UNKNOWN。',
            'questions': [p['ask'] for p in answer['probes']],
            'json': {
                'truth': '整体门禁值',
                'rule': '存在违规的规则 ID',
                'gap': '仍未决的范围缺口代码',
                'path': '按顺序列出完整文件#声明名数组，包含入口、中间步骤和最终对象',
                'sites': '路径中每个操作所在源行，整数数组',
                'runtime': '能否从已审请求推断外部执行或持久化的最终成功，填 TRUE/FALSE/UNKNOWN，无法推断用 UNKNOWN',
                'reason': '这条规则为什么产生该结论，解释开放范围和已证关系',
                'answers': '按序回答情景题的字符串数组，每题包含理由及关键条件',
                'difficulty': '最容易误读的一处，用一句话说明',
            },
        }
        save(folder / 'prompt.json', prompt)
        text = (docs / (name + '.md')).read_text().replace('# Invaria 架构报告', '# 架构报告')
        (folder / 'report.md').write_text(text)
    for i, seat in enumerate(PR):
        folder = base / seat
        folder.mkdir()
        names = ['before.md', 'after.md', 'pr.json']
        if i:
            names.reverse()
        for name in names:
            (folder / name).write_text(
                (market / name).read_text().replace('# Invaria 架构报告', '# 架构报告')
            )
        save(
            folder / 'prompt.json',
            {
                'task': '你接手一个无源码新会话。仅阅读这三份材料，给出基线、变更和后续处置意见。没有证据时保留 UNKNOWN。',
                'files': names,
                'json': {
                    'before': '基线门禁值',
                    'after': '受检门禁值',
                    'owner': '库存资源所有模块',
                    'facade': '公共入口文件',
                    'blocked': '导致阻断的规则 ID',
                    'site': '该违规的相对路径:行，不含列',
                    'unknown': '变化后仍未知的规则 ID',
                    'edits': '已变更的相对路径数组',
                    'upstream': '静态反向依赖的可能影响文件数组',
                    'stale': '失效事实数，整数',
                    'reuse': '变更后能否继续使用原完整业务结论，是或否，填布尔值',
                    'reason': '举例说明结论、阻断和未知可以如何并存，以及是否能断言实际业务结果。',
                },
            },
        )
    hashes = {str(p.relative_to(base)): fingerprint(p) for p in sorted(base.glob('*/*'))}
    save(base / 'manifest.json', hashes)


def evaluate(labels, base, output):
    records = []
    for file, expected in read(base / 'manifest.json').items():
        assert fingerprint(base / file) == expected
    for seat in FIELDS + PR:
        packet = base / seat
        a = read(packet / 'response.json')
        if seat in FIELDS:
            project = PROJECTS[FIELDS.index(seat)]
            gold = read(labels / (project + '.json'))
            expected = dict(
                truth='FALSE',
                rule='isolate',
                gap='unanalysed-implementation',
                path=[gold[k] for k in ('from', 'via', 'to')],
                sites=gold['sites'],
                runtime='UNKNOWN',
            )
            assert len(a['answers']) == 2
        else:
            project = 'market'
            expected = dict(
                before='UNKNOWN',
                after='FALSE',
                owner='inventory',
                facade='src/inventory/index.ts',
                blocked='stockAPI',
                site='src/orders/bypass.ts:1',
                unknown='onlyInventoryWrites',
                edits=['src/inventory/balance.ts', 'src/orders/bypass.ts'],
                upstream=[
                    'src/inventory/index.ts',
                    'src/orders/cancel.ts',
                    'src/orders/checkout.ts',
                    'src/store/index.ts',
                ],
                stale=3,
                reuse=False,
            )
        grades = {}
        for key, value in expected.items():
            got = a.get(key)
            grades[key] = sorted(got) == value if key in ('edits', 'upstream') else got == value
        records.append(dict(seat=seat, project=project, grades=grades, answer=a))
    save(output, records)
    print(sum(sum(r['grades'].values()) for r in records), sum(len(r['grades']) for r in records))


if __name__ == '__main__':
    {'plan': plan, 'evaluate': evaluate}[sys.argv[1]](*map(Path, sys.argv[2:]))
