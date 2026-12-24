"""Render the frozen 37-row scorecard after successful independent replay.

This is a scope ledger for M1. It never promotes a supplemental check to an
overall pass, and cannot certify human independence or authorize a release.
"""

import csv
from pathlib import Path
import re
import sys
from common import DATA, SPEC, dump
from summarize import read


def build(root):
    src = read(root / 'summary.json')
    tests = read(root / 'm1/engineering.json')
    usage = read(root / 'raw/agents/summary.json')
    selfcheck = read(root / 'm1/self-index.json')
    gates = src['rules']
    history = src['R4']
    signed = src['transactions']
    inv = src['R1']
    nav = src['navigation']
    machine = src['R3']
    lines = tests['sources']['m1']
    code = lines['executableLines']
    versions = inv['defaultScope']['all']['M1']
    assert versions['trees'] == versions['assigned'] == 47
    assert inv['all']['files'] == versions['entries']
    assert sum(v['files'] for v in inv['byLanguage'].values()) == inv['all']['files']
    assert gates['deterministic'] == len(SPEC['gates']) * SPEC['runs']
    assert gates['rejected'] == len(SPEC['bad'])
    assert not history['unchangedReparses']
    assert history['states'] == 252 and history['saleorReturn'] == 6
    assert len(selfcheck['modules']) == len(tests['sourceGraph'])
    assert not tests['cycle'] and tests['sqlite'] == ['src/index/store.mjs']
    assert usage['humanReview'] == usage['billableUsage'] == 'missing'
    assert set(src['agents']['realReplays']) == {'market', 'lowdb'}
    assert src['agents']['renewed'] != src['agents']['realReplays']['lowdb']['id']
    assert all(usage['seats'][k + '-reader']['reused'] for k in ['lowdb', 'market'])
    assert all(usage['score'][a + '.assigned'] == 3 for a in 'ABCE')
    checks = [(root / 'm1' / name).read_text() for name in ['verify.log', 'minimum.log', 'coverage.log']]
    cases = [int(re.search(r'ℹ tests (\d+)', log)[1]) for log in checks]
    assert len(set(cases)) == 1 and all(
        f'ℹ pass {cases[0]}\n' in log and 'ℹ fail 0\n' in log for log in checks
    )
    coverage = re.search(r'all files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)', checks[-1]).groups()
    assert src['R4scope']['totals']['E']['fullCount'] == history['states']
    res = {}

    def add(id, status, scope, evidence):
        assert id not in res
        res[id] = (status, scope, evidence)

    add(
        'I01',
        'measured',
        f"47 个版本各对账两种来源，{versions['entries']:,} 项全部匹配。另验链接、子模块和失败退出",
        'raw/r1、m1/verify.log',
    )
    add(
        'I02',
        'measured',
        f"{inv['parsed']['files']:,} 项完成语法解析，其余按原因和原始字节列出。语义开放",
        'summary.json#R1',
    )
    add(
        'I03',
        'inconclusive',
        f"编译器声明子集精确匹配 {sum(x['tp'] for x in inv['declarations'].values()):,}，两份模型抽检不能替代双人抽检",
        'm0/references/symbols.jsonl.gz、raw/agents/summary.json、I03-review.html',
    )
    add(
        'I04',
        'measured',
        f"{inv['anchors']:,} 个锚点和 {inv['coordinates']['dependencies']:,} 个依赖请求核对字节，精确导航切片 {nav['m1Exact']}/138",
        'summary.json#R1、raw/navigation.json、m1/verify.log',
    )
    add('I05', 'inconclusive', '报告已解和未解请求，缺少独立全量目标标签', 'summary.json#R1')
    for key, fields in [('I06', ['cold', 'noop', 'edit', 'rebuild']), ('I07', ['rss', 'disk'])]:
        ok = sum(machine['M1checks'][k] for k in fields)
        add(
            key,
            'measured' if ok == len(fields) else 'failed',
            f"历史面板阈值 {ok}/{len(fields)}，未覆盖全部 M4 规模场景",
            'summary.json#R3、raw/r3',
        )
    add(
        'I08',
        'measured',
        f"252 个历史状态和 6 步往返全部一致，{signed['comparisons']:,} 次事务对账。无改动重解析 0",
        'raw/r4、raw/transactions.json、m1/verify.log',
    )
    add(
        'G01',
        'measured',
        f"规则级反例 {gates['rules']['FALSE']}，正例 {gates['rules']['TRUE']}，试点误报和漏报 0",
        'raw/governance',
    )
    add(
        'G02',
        'measured',
        f"规则级未知 {gates['rules']['UNKNOWN']}，整组未知 {gates['cases']['UNKNOWN']}，误放行 0",
        'raw/governance/cases',
    )
    add('G03', 'measured', f"{gates['deterministic']} 次真值、证据和退出码一致", 'raw/governance/cases')
    add('G04', 'unrun', '完整 PR 受信基线、异机恢复待验', 'm0/PLAN.md')
    add('G05', 'unrun', '无足够真实独立标注的合规和违规题', 'm0/EVAL.md')
    add(
        'S01',
        'measured',
        f"拒绝 {gates['rejected']} 组非法输入，正式状态无污染。仅限直接写请求",
        'raw/governance/summary.json、raw/agents',
    )
    add('S02', 'unrun', '否定、排除与完整语义摘要未进入试点', 'm0/PLAN.md')
    add('S03', 'unrun', '无独立新盲集，不能估计语义 P/R/F1', 'm0/EVAL.md')
    add('S04', 'inconclusive', '有直接问题队列，缺全仓必检义务分母', 'raw/live')
    add(
        'S05',
        'measured',
        'lowdb 与 market 改动撤回，文档及唯一重定位保留。回滚未自动复活',
        'raw/live、raw/governance',
    )
    add('S06', 'inconclusive', '少量已知应保留与应撤回对照，无法推断总体保留率', 'raw/live')
    add('S07', 'missing', '缺外部模型结算和自然人用时', 'raw/agents/summary.json')
    add(
        'P01',
        'measured',
        f"旧目标取回 {nav['byLine']['E']['found']}/138，同名计入，未测新盲集唯一目标",
        'raw/navigation.json、paired.json',
    )
    add('P02', 'unrun', '当前只有静态模块路径和已审写入，未测真实调用链', 'm0/PLAN.md')
    add('P03', 'unrun', '尚无独立的确定及可能影响集合', 'm0/PLAN.md')
    add(
        'P04',
        'measured',
        f"{gates['graphOccurrences']} 次边出现，图与事实双向差集为空。仅限当前导入、重导出、写请求及图文",
        'raw/governance/cases、raw/live',
    )
    add('P05', 'missing', '无 12 名真人读者实验', 'm0/EVAL.md')
    add(
        'A01',
        'inconclusive',
        '无内置模型，外部可见流量已测，未取到计费及完整模型上下文',
        'raw/agents/summary.json',
    )
    add('A02', 'inconclusive', '两例新会话在不读源码时正确引用，有效样本不足', 'raw/agents')
    add('A03', 'missing', '缺模型总用量和同覆盖成本对照，工具文本不能替代', 'raw/agents/summary.json')
    add(
        'A04',
        'inconclusive',
        f"公开题通过 {sum(usage['score'][arm + '.solved'] for arm in 'ABCE')}/12。单仓重复不足以判定非劣",
        'raw/agents/grades.json、raw/agents/summary.json',
    )
    add('A05', 'unrun', '原版严格预算三项超限，新版尚未迁移完整协议', 'm0/baselines/main-strict.json')
    add('A06', 'unrun', '已留工具流量，未完成完整首屏费用对照', 'raw/agents')
    add(
        'E01',
        'measured',
        f"运行代码 {code:,} 行，源码统计含测试及评测 {lines['wholeTreeSourceLines']:,} 行",
        'm1/engineering.json',
    )
    add('E02', 'inconclusive', '本机离线安装和示例已测，跨平台未验', 'm1/installed.json、m1/engineering.json')
    add(
        'E03',
        'measured',
        f"{cases[0]} 项测试。行、分支、函数覆盖率分别为 {'%、'.join(coverage)}%。历史验收迁移及全量变异待验",
        'm1/coverage.log、m1/minimum.log',
    )
    add(
        'E04',
        'inconclusive',
        '运行模块静态导入环 0，SQLite 直接访问模块 1，独立维护工时缺失',
        'm1/engineering.json',
    )
    add('E05', 'unrun', '未执行额外语言接入实验', 'm0/PLAN.md')
    add(
        'E06',
        'inconclusive',
        '本地恢复、撤权和拒绝错误已测，跨设备历史导入未实现',
        'raw/transactions.json、m1/verify.log',
    )

    with (DATA / 'acceptance.csv').open(encoding='utf-8-sig', newline='') as f:
        rows = list(csv.reader(f))
    assert len(res) == 37 and [row[0] for row in rows[1:]] == list(res)
    with (root / 'acceptance.csv').open('w', encoding='utf-8-sig', newline='') as fp:
        write = csv.writer(fp).writerow
        write(rows[0][:-2] + ['M1 必验', '观测状态', '结果与局限', '证据'])
        for row in rows[1:]:
            key = row[0]
            write(row[:-2] + ['是' if key in SPEC['mandatory'] else '否', *res[key]])
    pending = [id for id in SPEC['mandatory'] if res[id][0] != 'measured']
    dump(
        root / 'decision.json',
        dict(
            stage='M1',
            mandatory=SPEC['mandatory'],
            pending=pending,
            pendingHumanReview=True,
            automaticScope='M1 pilot only',
            release=False,
            nextStageAuthorized=False,
            result='inconclusive',
            tests=cases[0],
            lineBranchFunctionPct=list(map(float, coverage)),
            billedTokens=None,
        ),
    )
    print(len(res), 'indicators, pending in M1:', pending)


if __name__ == '__main__':
    build(Path(sys.argv[1]))
