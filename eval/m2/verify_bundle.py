"""复核受信的 Invaria M2 评测包。默认离线，在临时副本中运行包内脚本。"""

from argparse import ArgumentParser
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parent


def require(value, reason):
    if not value:
        raise SystemExit(reason)


def read(file):
    return json.loads(file.read_bytes())


def verify(manifest, directory, dest=None):
    files = set()
    for row in manifest.read_text().splitlines():
        digest, path = row.split('  ', 1)
        name = Path(path)
        require(not name.is_absolute() and '..' not in name.parts and name not in files, path)
        src = directory / name
        require(src.is_file() and src.resolve().is_relative_to(directory) and not src.is_symlink(), path)
        value = src.read_bytes()
        require(hashlib.sha256(value).hexdigest() == digest, '摘要不一致　' + path)
        if dest:
            target = dest / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(value)
        files.add(name)
    require(files, '清单为空')
    return len(files)


def package(folder, source, docs=None):
    [meta] = read(folder / 'pack.json')
    bundle = folder / meta['filename']
    require(bundle.parent == folder and bundle.is_file(), '安装包不存在')
    digest = base64.b64encode(hashlib.sha512(bundle.read_bytes()).digest()).decode()
    require(meta['integrity'] == 'sha512-' + digest, '安装包摘要不一致')
    expected = {r['path']: r['size'] for r in meta['files']}
    with tarfile.open(bundle, 'r:gz') as package:
        for file in package:
            path = file.name.removeprefix('package/')
            require(file.isfile() and path in expected and expected.pop(path) == file.size, path)
            require((source / path).resolve().is_relative_to(source), path)
            base = docs if docs and path in ('docs/semantics.md', 'skills/invaria/SKILL.md') else source
            require(package.extractfile(file).read() == (base / path).read_bytes(), path)
    require(not expected, '安装包少文件')


def delivery(root, src):
    release = read(root / 'decision.json')['delivery']
    inventory = read(root / 'engineering/inventory.json')['sources']['delivery']
    require(inventory['commit'] == release, '交付提交不一致')
    selftest = read(root / 'quality/self-delivery.json')
    require(selftest['sync']['revision'] == selftest['check']['revision'] == release, '自检版本不一致')
    require(selftest['check']['truth'] == 'UNKNOWN' and selftest['cost'][1]['exit'] == 3, '自检缺口不一致')
    with tarfile.open(root / 'invaria-m2-source.tar.gz', 'r:gz') as source:
        require(source.pax_headers.get('comment') == release, '归档提交不一致')
        remaining = {p.relative_to(src).as_posix() for p in src.rglob('*') if p.is_file()}
        require(len(remaining) == inventory['trackedFiles'], '归档文件数不一致')
        for row in source:
            if row.isdir():
                continue
            require(row.isfile() and row.name in remaining, row.name)
            require(source.extractfile(row).read() == (src / row.name).read_bytes(), row.name)
            remaining.remove(row.name)
        require(not remaining, '源码归档缺项')
    history = (root / 'quality/remote-check.txt').read_text().splitlines()
    for name, ref in [
        ('main', 'main'),
        ('refactor/m1-governance', 'm1'),
        ('refactor/m2-semantics', 'retained'),
        ('evaluation/m2-scope', 'delivery'),
    ]:
        sha = read(root / 'engineering/inventory.json')['sources'][ref]['commit']
        require(sha + '\trefs/heads/' + name in history, '远端记录与版本不一致 ' + name)


def retained(root, tmp):
    folder = root / 'retained'
    item = read(root / 'engineering/inventory.json')['sources']['retained']
    expected = item['commit']
    require(expected == read(root / 'decision.json')['retainedPilot'], '试点判定版本不一致')
    require((folder / 'runtime-commit.txt').read_text().strip() == expected, '试点检出不一致')
    verify(folder / 'invaria-m2-pilot.tar.gz.sha256', folder)
    source = tmp / 'retained'
    with tarfile.open(folder / 'invaria-m2-pilot.tar.gz', 'r:gz') as tar:
        require(tar.pax_headers.get('comment') == expected, '试点归档提交不一致')
        count = 0
        for row in tar:
            if row.isdir():
                continue
            name = Path(row.name).relative_to('invaria-m2-pilot')
            require(row.isfile() and '..' not in name.parts and not name.is_absolute(), row.name)
            target = source / name
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open('xb') as f:
                f.write(tar.extractfile(row).read())
            count += 1
        require(count == item['trackedFiles'], '试点归档文件数不一致')
    previous = root / 'optimization/verified'
    verify(previous / 'quality/runtime.sha256', source)
    package(previous / 'quality', source)
    checks = (folder / 'verify.log').read_text().splitlines()
    n = read(previous / 'regression.json')['quality']['tests']
    for entry in [f'ℹ tests {n}', f'ℹ pass {n}', 'ℹ skipped 0', 'ℹ fail 0']:
        require(entry in checks, '试点测试与存档不一致')
    print(f'保留试点 {expected[:7]} 的归档、运行指纹、安装包与 {n} 项测试通过核对。', flush=True)


def negative(root, cli):
    # Deliberately change copies, evaluate the underlying checks, then restore the original bytes.
    tally = []

    def example(title, file, change, command):
        path = root / file
        backup = path.read_bytes()
        try:
            data = json.loads(backup)
            change(data)
            path.write_text(json.dumps(data, ensure_ascii=False))
            result = cli(*command, expect_success=False)
            require(result.returncode and 'AssertionError' in result.stderr.decode(), title)
        finally:
            path.write_bytes(backup)
        tally.append(title)

    audit = ('check_evidence', root)
    example(
        '事实条件变化',
        'observations/stock/stock-final.json',
        lambda o: o['claimList']['items'][0].update(condition='changed'),
        audit,
    )
    example('重放签署缺项', 'observations/flask/replay.json', lambda a: a[0]['full']['events'].pop(), audit)
    example('原始读取答卷缺题', 'seats/lowdb-reader/read.json', lambda o: o['answer'].pop('effect'), audit)
    example(
        '摘要错误复活',
        'supplement/lowdb.json',
        lambda o: o['write-revoke']['report']['graph'].update(pathTruth='TRUE'),
        ('withdrawal',),
    )
    example('省略审批票', 'judging/one.json', lambda o: o.pop('stock.line'), ('score_run', root))
    example(
        '破坏配对输出一致性',
        'optimization/read-1/pairs.json',
        lambda a: a[0]['candidate'].update(sha='changed'),
        ('perf', root / 'optimization/read-1', '--score'),
    )
    example(
        '篡改补测轮次顺序',
        'optimization/tsyringe/pairs.json',
        lambda a: a[0].update(first=1 - a[0]['first']),
        ('stratum', root / 'optimization/tsyringe', '--score'),
    )
    example(
        '补测偷带预设任务',
        'discovery/observations/discovery/policy.json',
        lambda o: o['questions'].append(dict(id='seeded')),
        ('discovery', 'check'),
    )
    example(
        '读者未引用事实',
        'discovery/seats/discovery-reader/read.json',
        lambda o: o['answer'].update(path='无可用事实'),
        ('discovery', 'check'),
    )
    example(
        '把签过的类级事实重写成字段级',
        'west/observations/west/west-final.json',
        lambda o: next(q for q in o['claimList']['items'] if q['predicate'] == 'write').update(
            to='saleor/warehouse/models.py#Stock.quantity'
        ),
        ('discovery', 'west', 'check'),
    )
    example(
        '忽略超时',
        'east/result.json',
        lambda o: o.update(withinBudget=True),
        ('continuity', root),
    )
    example(
        '指引伪造资源绑定',
        'qualification/guidance.json',
        lambda o: o['west']['candidate']['detail']['governance']['resources'][0].update(binding='fake#id'),
        ('guidance',),
    )
    example(
        '重新绑定后恢复过期字段事实',
        'qualification/private-field.json',
        lambda o: o['active'].__setitem__(2, o['active'][1]),
        ('private_field', '--qualified'),
    )
    example(
        '变更后增量状态偏离强制重建',
        'regression/r4/lowdb.json',
        lambda o: o[-1].update(incremental='wrong'),
        ('continuity', root),
    )
    example(
        '新题回到原提交时复活旧路径',
        'south/rollback/5-initial.json',
        lambda o: o['summaries'][0]['export']['graph'].update(pathTruth='TRUE'),
        ('rollback',),
    )
    example(
        '更正后改写原有事实',
        'repair/observations/north/read.json',
        lambda o: next(v for v in o['claimList']['items'] if v['review'] == 'revoked').update(
            reason='rewrite'
        ),
        ('repair', 'check'),
    )
    example(
        '更正后的正式视图恢复了旧摘要',
        'repair/observations/south/confirm.json',
        lambda o: next(v for v in o['claimList']['items'] if v['applicability'] == 'stale').update(
            active=True
        ),
        ('repair', 'check'),
    )
    example(
        '相同 ID 重复入库',
        'repair/observations/south/leaf.json',
        lambda o: o['claimList']['items'].append(o['claimList']['items'][0]),
        ('repair', 'check'),
    )
    example(
        '撤销后恢复旧调用',
        'repair/observations/north/confirm.json',
        lambda o: next(v for v in o['claimList']['items'] if v['review'] == 'revoked').update(active=True),
        ('repair', 'check'),
    )
    example(
        '仅在读取简表中修改条件',
        'south/observations/south/leaves.json',
        lambda o: o['active']['items'][0].update(condition=''),
        ('discovery', 'south', 'check'),
    )
    example(
        '简表重复列出生效记录',
        'observations/lowdb/lowdb-leaves.json',
        lambda o: o['active']['items'].append(o['active']['items'][0]),
        audit,
    )
    example(
        '撤回写请求后仍有违规依据',
        'repair/observations/south/withdraw.json',
        lambda o: o['check']['rules'][0]['witnesses'].append({'claim': 'old'}),
        ('repair', 'check'),
    )
    print(f'评测器拒绝了 {len(tally)} 个额外反例，原始记录保持不变。', flush=True)


def run(tmp, options):
    folder = tmp / 'copy'
    root = options.bundle.resolve()
    manifest = root / 'SHA256SUMS'
    n = verify(manifest, root, folder)
    src = folder / 'source'
    require(
        (src / 'eval/m2/verify_bundle.py').read_bytes()
        == (folder / 'verify.py').read_bytes()
        == Path(__file__).read_bytes(),
        '评测器版本不一致',
    )
    if ROOT != root:
        # A trusted Git checkout can also verify the public anchor and the exact scoring code.
        checkout = ROOT.parents[1]
        for path in [src / 'docs/evaluation/m2-evidence.sha256', *(src / 'eval').rglob('*')]:
            if path.is_file():
                relative = path.relative_to(src)
                require(path.read_bytes() == (checkout / relative).read_bytes(), str(relative))
    verify(src / 'docs/evaluation/m2-evidence.sha256', folder)
    anchored = verify(folder / 'OBSERVATIONS.sha256', folder)
    print(f'与评测分支的观测清单摘要一致，共 {anchored} 个文件。', flush=True)
    env = dict(os.environ, RUN=str(tmp), REPORT=str(folder), TMPDIR=str(tmp), PYTHONDONTWRITEBYTECODE='1')
    for var in ('NODE_OPTIONS', 'NODE_PATH', 'CANDIDATE', 'MAIN', 'SAMPLES', 'SALEOR'):
        env.pop(var, None)
    if options.main:
        env['MAIN'] = str(options.main.resolve())
        pkg = read(options.main / 'node_modules/gpt-tokenizer/package.json')
        require(pkg['version'] == '3.4.0', '仅接受 gpt-tokenizer 3.4.0')
    for base in (folder / 'm0/eval/m1', src / 'eval/m1', src / 'eval/m2/frozen'):
        verify(base / 'SHA256SUMS', base)
    verify(folder / 'optimization/read-1/prototype.sha256', folder / 'optimization/verified/source')
    inventory = read(folder / 'engineering/inventory.json')['sources']
    versions = {
        'functional': 'foundation',
        'optimized': 'optimization/verified',
        'scope': 'scope',
        'qualified': '',
    }
    for version, sub in versions.items():
        base = folder / sub
        runtime = (base / 'quality/runtime-commit.txt').read_text().strip()
        require(inventory[version]['commit'] == runtime, version + ' 运行提交不一致')
        verify(base / 'quality/runtime.sha256', base / 'source')
        if version == 'optimized':
            docs = base / 'pack-docs'
            require(
                (docs / 'revision.txt').read_text().strip() == 'b50973e884954cac1e621f81f55b9d7332edae31',
                '文档提交',
            )
            package(base / 'quality', base / 'source', docs)
        elif version == 'scope':
            package(base / 'quality', base / 'source')
    for key in ('a', 'b'):
        require(
            (folder / 'qualification' / (key + '.json')).read_bytes()
            == (src / 'eval/m2/qualification' / (key + '.json')).read_bytes(),
            '双标注不一致',
        )
    aux = folder / 'qualification/extra'
    for item, digest in read(aux / 'source.json')['sha256'].items():
        require(hashlib.sha256((aux / (item + '.txt')).read_bytes()).hexdigest() == digest, item)
    package(folder / 'quality', src)
    delivery(folder, src)
    retained(folder, tmp)
    print(f'{n} 份交付文件摘要、冻结合同、四个运行版本和三个安装包通过核对。', flush=True)

    def python(name, *args, expect_success=True):
        path = src / 'eval/m2' / (name + '.py')
        p = subprocess.run(
            [sys.executable, '-E', '-B', str(path), *args],
            cwd=src,
            env=env,
            capture_output=True,
            timeout=90,
        )
        if expect_success:
            require(p.returncode == 0, name + '\n' + p.stderr.decode()[-1200:])
            return p.stdout
        return p

    def node(name, *args):
        return subprocess.check_output(
            ['node', src / 'eval/m2' / (name + '.mjs'), *args], cwd=src, env=env, timeout=90
        )

    def equal(value, path):
        require(value == (folder / path).read_bytes(), '复算差异　' + path)

    for name, sub in [('../m1/score', 'm1'), ('frozen/score', 'm2')]:
        controls = json.loads(python(name, '--controls'))
        require(controls == read(folder / ('quality/' + sub + 'ctrl.json')), '控制样本错误')
    print(python('check_evidence', folder).decode().strip(), flush=True)
    print(python('withdrawal').decode().strip(), flush=True)
    equal(python('discovery', 'check'), 'discovery/result.json')
    arms = ['east', 'west', 'north', 'south']
    for arm in arms:
        equal(python('discovery', arm, 'check'), arm + '/result.json')
    equal(python('continuity', folder), 'qualification/continuity.json')
    print(python('rollback').decode().strip(), flush=True)
    equal(python('repair', 'check'), 'repair/result.json')
    print('五组无预设问题试验及两次失败回放、签署、引文和跨会话引用均与档案一致。', flush=True)
    node('traffic', folder, '--verify-only', '--supplement', '--private-field', '--qualified-field')
    payload = folder / 'optimization/payloads'
    node('payloads', payload, '--verify-only')
    if options.main:
        equal(node('traffic', folder), 'traffic.json')
        equal(node('traffic', folder / 'repair', '--repair'), 'repair/traffic.json')
        for arm in ['discovery', *arms]:
            equal(node('traffic', folder / arm), arm + '/traffic.json')
        equal(node('payloads', payload), 'optimization/payload-summary.json')
        print('按 o200k_base 重新分词并匹配原始输出。')
    else:
        print('默认复核交互、计时和列表明细，分词使用存档值。使用 --main 可重新分词。')
    equal(python('score_run', folder), 'results.json')
    equal((src / 'eval/m2/records.json').read_bytes(), 'records.json')
    equal(python('frozen/score', folder / 'records.json'), 'metrics.json')
    for sub in ['foundation', 'optimization/verified', 'scope']:
        for label in ['m0', 'baselines']:
            (folder / sub / label).symlink_to(folder / label, target_is_directory=True)
        if sub == 'foundation':
            equal(python('regression', folder / sub, '--no-perf'), sub + '/summary.json')
        else:
            equal(python('regression', folder / sub), sub + '/regression.json')
    equal(python('regression', folder), 'regression.json')
    after = read(folder / 'regression.json')
    before = read(folder / 'foundation/summary.json')
    require(all(before[k] == after[k] for k in before if k != 'quality'), '优化后功能回归')
    if not options.skip_controls:
        negative(folder, python)
    python('perf', folder / 'optimization/read-1', '--score')
    python('stratum', folder / 'optimization/tsyringe', '--score')
    python('outcome', folder)
    require(verify(manifest, folder) == n, '复算后档案不完整')
    decision = read(folder / 'decision.json')
    print('逐字复现评分、回归、性能、37 项指标与判定。')
    print('无预设题', decision['unseededTrials'], '本轮修正通过试点门槛', decision['correctionEligible'])
    print(
        '定点试点',
        decision['passingPilot'],
        '语义读取',
        decision['passingReads'],
        'R3 面板',
        decision['passingR3'],
        '生产迁移',
        decision['release'],
    )


if __name__ == '__main__':
    args = ArgumentParser(description=__doc__)
    args.add_argument('bundle', type=Path, nargs='?', default=ROOT, help='评测包解压后的 m2 目录')
    args.add_argument('--main', type=Path, help='可选，已安装冻结依赖的受信 main 检出路径')
    args.add_argument('--skip-controls', action='store_true', help='省略额外负对照')
    with TemporaryDirectory() as temp:
        run(Path(temp).resolve(), args.parse_args())
