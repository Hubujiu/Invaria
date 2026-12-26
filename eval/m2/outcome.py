"""Produce the trial-only disposition and all 37 M0 indicators from checked observations."""

import csv
import json
from pathlib import Path
import sys

from frozen.score import GATES


def classify(root):
    def read(file):
        return json.loads((root / file).read_bytes())

    data = read('results.json')
    m = data['metric']
    r = read('regression.json')
    q, jobs, gov = r['quality'], r['R4'], r['gov']
    index, speed = r['R1'], r['R3']
    e = read('engineering/inventory.json')
    code = e['sources']['delivery']
    tests = q['controls']
    assert tests == {k: len(v) for k, v in GATES['controls'].items()}
    assert not e['cycle'] and len(e['sqlite']) == 1
    assert data['billableTokens'] is data['modelCharges'] is data['humanMinutes'] is None
    assert m == read('metrics.json') and data['records'] == read('records.json')
    history = data['globalChange']
    expected = sum(group['syntax']['known'] for group in data['replay'].values())
    cost = data['cost'].values()
    calls = sum(c['calls'] for c in cost)
    errors = sum(c['errors'] for c in cost)
    checks = speed['M2checks']
    elapsed = ['cold', 'noop', 'edit', 'rebuild']
    sizes = ['rss', 'disk']
    text = read('optimization/payload-summary.json')
    pairs = read('optimization/read-1/pair-summary.json')
    tail = read('optimization/tsyringe/summary.json')
    assert tail['n'] == 200 and pairs['pairs'] == 540
    assert sum(map(len, read('optimization/read-1/byte-replay.json').values())) == calls
    evidence = sum(len(read('supplement/' + k + '.json')) for k in ('stock', 'lowdb'))
    discovery = read('discovery/result.json')
    continuity = read('qualification/continuity.json')
    trials = continuity['cases']
    repair = read('repair/result.json')
    corrections = {key: repair[key]['pass'] for key in ('north', 'south')}
    corrected = sum(corrections.values())
    for arm, result in trials.items():
        assert result == read(arm + '/result.json')['pass']
    for line, record in continuity['versions'].items():
        assert e['sources'][line]['commit'] == record['commit']
    assert continuity['versions']['qualified']['resourcePass'] == all(checks.values())
    extra = '通过' if trials['south'] else '未通过'
    dimensions = {}
    measured, pending, missing, later = 'measured', 'inconclusive', 'missing', 'unrun'

    def observation(k, status, description, location='regression.json'):
        assert k not in dimensions and all((root / path).exists() for path in location.split())
        dimensions[k] = [status, description, location]

    def thresholds(names):
        return measured if all(checks[k] for k in names) else 'failed'

    observation('I01', measured, f'47 版两种来源逐项对账，共 {index["all"]["files"]:,} 项', 'regression/r1')
    observation(
        'I02', measured, f'{index["parsed"]["files"]:,} 项完成语法解析，其他条目按原因列出。语义覆盖开放'
    )
    n = sum(v['tp'] for v in index['declarations'].values())
    observation(
        'I03',
        pending,
        f'编译器可比声明 {n:,} 项命中，缺双人自然人抽检',
        'regression.json baselines/I03-review.html',
    )
    observation(
        'I04',
        measured,
        f'{index["anchors"]:,} 个锚点、{index["coordinates"]["dependencies"]:,} 个请求核对原文',
    )
    observation('I05', pending, f'解析到目标的请求 {index["requests"]["resolved"]:,}，缺全量独立目标标签')
    observation(
        'I06',
        thresholds(elapsed),
        f'候选 R3 时间条件 {sum(checks[k] for k in elapsed)}/4。'
        f'单文件更新 P95 为 {speed["arms"]["edit"]["E"]["ms"]["p95"]} ms，门槛 500 ms。未测完全部规模和扇出',
        'regression.json regression/r3/edit.json',
    )
    observation(
        'I07', thresholds(sizes), f'R3 资源条件 {sum(checks[k] for k in sizes)}/2。另列临时磁盘峰值'
    )
    observation(
        'I08',
        measured,
        f'{jobs["states"]} 个历史状态、额外 {jobs["saleorReturn"]} 步往返，{r["transactions"]["comparisons"]:,} 次事务对账，另核语义签署',
        'regression.json observations',
    )
    observation(
        'G01',
        measured,
        f'试点违规 {gov["rules"]["FALSE"]}，合法 {gov["rules"]["TRUE"]}，均与独立预期一致。完整规则库待验',
    )
    observation('G02', measured, f'规则级未知 {gov["rules"]["UNKNOWN"]} 个，误放行 0')
    observation('G03', measured, f'{gov["deterministic"]} 次真值、依据、退出码均一致')
    observation('G04', later, '跨机器授权、干净 CI 与 PR 迁移待验', 'm0/PLAN.md')
    observation(
        'G05', pending, '两项人为指定的所有者政策验证机制，缺独立业务合规政策与正负样本', 'observations'
    )
    observation(
        'S01',
        measured,
        f'{tests["S01"]} 项固定对照，{data["evidenceQuotes"]} 份主试点引文复核。另有 {gov["rejected"]} 组原非法输入',
        'quality/coverage.log observations',
    )
    observation(
        'S02',
        measured,
        f'{tests["S02"]} 项风险对照。完整排除限于严格界定的字面量函数体和直接委托',
        'quality/coverage.log',
    )
    micro = m['micro']
    observation(
        'S03',
        measured,
        f'定点 TP/FP/FN 为 {micro["tp"]}/{micro["fp"]}/{micro["fn"]}。未测全仓发现与 R5',
        'metrics.json',
    )
    observation(
        'S04',
        pending,
        f'已审正确 {micro["tp"]}/{m["reusable"]}，指定问题共 {m["assigned"]}，另有 {expected} 个语法候选。'
        f'无预设问题的 lowdb 与库存扣减补测均未通过。新版释放占用题{extra}。全仓义务总数未知',
        'results.json discovery/result.json qualification/continuity.json',
    )
    observation(
        'S05',
        measured,
        f'应撤回 {history["expected"]}，实际撤回 {history["observed"]}。另做 {evidence} 次独立撤销或争议模拟',
        'results.json supplement',
    )
    observation(
        'S06',
        pending,
        f'文档与空同步保留 {data["other"]["retained"]} 个实例。{history["configurationOnly"]} 项仅因全局配置重验，未测总体误撤回',
        'results.json',
    )
    observation('S07', missing, '没有外部会话计费和自然人工时，保留工具可见用量', 'results.json')
    observation(
        'P01',
        measured,
        f'同名导航精确切片 {r["navigation"]["exact"]}/138，未测试陌生仓库',
        'regression/navigation.json',
    )
    observation(
        'P02', measured, '两条真实条件路径核对每跳与撤回。无盲集路径召回率', 'observations supplement'
    )
    observation('P03', later, '尚无独立的确定和可能影响集合', 'm0/EVAL.md')
    observation(
        'P04',
        measured,
        f'{gov["graphOccurrences"]} 个边实例逐项一致。补充核对受信写入、条件摘要及其失效。全图集尚未迁移',
        'regression/governance observations',
    )
    observation('P05', missing, '无 12 位自然人读图实验', 'm0/EVAL.md')
    observation(
        'A01',
        pending,
        f'CLI 无内置模型。外部会话 {calls} 次调用，{errors} 次非零退出。无客户端分项计费',
        'traffic.json',
    )
    observation(
        'A02',
        measured,
        f'定点引用正确 {m["reused"]}/{m["reusable"]}，错误复用 {m["wrongReuse"]}',
        'results.json',
    )
    observation('A03', missing, '缺少计费用量及相同交付物的无复用成本对照', 'results.json')
    observation(
        'A04',
        measured,
        f'公开定点题按时完成 {m["solved"]}/{m["assigned"]}。另有反馈的更正演练完成 {corrected}/2，不计入首次答题',
        'results.json repair/result.json',
    )
    observation('A05', later, '旧版三项超预算，未迁移完整工具协议', 'm0/baselines')
    observation(
        'A06',
        pending,
        f'已审列表可见输出减少 {text["reduction"]:.1%}，缺端到端成本实验',
        'optimization/payload-summary.json',
    )
    observation(
        'E01',
        measured,
        f'运行 {code["executableLines"]:,} 行，全库同口径 {code["wholeTreeSourceLines"]:,} 行',
        'engineering/inventory.json',
    )
    observation(
        'E02',
        pending,
        f'直接依赖 {len(code["npm"]["dependencies"])} 项，锁定安装共 {len(e["installed"])} 项，仅测 Linux',
        'engineering/inventory.json quality/installed.json',
    )
    observation(
        'E03',
        measured,
        f'{q["tests"]} 项测试，行 {q["line"]}%，分支 {q["branch"]}%，函数 {q["functions"]}%。完整变异待验',
        'quality/coverage.log quality/min-node.log',
    )
    observation(
        'E04', pending, '模块内静态导入环 0，SQLite 访问模块 1。无独立工时', 'engineering/inventory.json'
    )
    observation('E05', later, '新语言接入待验', 'm0/PLAN.md')
    observation(
        'E06',
        pending,
        '本地安装、签署、故障恢复已测，未验异机恢复与全部旧工作流',
        'regression/transactions.json quality/installed.json',
    )
    assert len(dimensions) == 37
    status = dict(
        stage='M2',
        scope='public targeted pilot only',
        runtime=e['sources']['qualified']['commit'],
        readingRuntime=e['sources']['optimized']['commit'],
        diagnosticRuntime=e['sources']['scope']['commit'],
        retainedPilot=e['sources']['retained']['commit'],
        candidateBranch='evaluation/m2-scope',
        delivery=code['commit'],
        originalSessionRuntime=e['sources']['functional']['commit'],
        pilotChecks=data['checks'],
        mechanismControls=tests,
        supplementalSimulations=evidence,
        separateDiscoveryExample=dict(passed=discovery['pass'], assigned=1, previouslySeenRepo=True),
        unseededTrials=trials,
        assistedCorrections=corrections,
        correctionEligible=continuity['eligible'] and all(data['checks'].values()) and all(checks.values()),
        readingPerformance=pairs['checks'],
        readingFollowUp=tail['withinLimit'],
        resourceChecks=checks,
        resourceChecksByRuntime={
            key: read(path + 'regression.json')['R3']['M2checks']
            for key, path in [
                ('optimized', 'optimization/verified/'),
                ('scope', 'scope/'),
                ('qualified', ''),
            ]
        },
        passingPilot=all(data['checks'].values()),
        passingReads=all(pairs['checks'].values()) and tail['withinLimit'],
        passingR3=all(checks.values()),
        openPilotQuestions=['I03', 'S04 (discovery)', 'S06 (generalization)', 'S07', 'A01', 'A03'],
        modelCharges=None,
        billableTokens=None,
        humanMinutes=None,
        R5='unrun',
        release=False,
        nextStageAuthorized=False,
    )
    return dimensions, status


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('Enable assertions')
    base = Path(sys.argv[1])
    metrics, decision = classify(base)
    with (base / 'm0/eval/m1/frozen/acceptance.csv').open(encoding='utf-8-sig', newline='') as src:
        header, *rows = list(csv.reader(src))
    assert list(metrics) == [r[0] for r in rows]
    with (base / 'acceptance.csv').open('w', encoding='utf-8-sig', newline='') as out:
        writer = csv.writer(out)
        writer.writerow(header[:7] + ['M2 观测状态', '结果与适用边界', '证据文件'])
        writer.writerows(row[:7] + metrics[row[0]] for row in rows)
    (base / 'decision.json').write_text(
        json.dumps(decision, ensure_ascii=False, sort_keys=True, indent=2) + '\n'
    )
