# 跨项目写入复核

[逐位置核对表](gate/evidence/django-review.html) · [抽样程序](../compiler/test/django/holdout-sites.py) · [预测与计分](../compiler/test/validate-django-holdout.mjs) · [全部冻结意见](../compiler/test/django/) · [Saleor 原始对照](saleor-ai.md)

**最后一组留出样本有 28 个位置，其中 21 个有潜在写入。首次只识别到 8 个，另 13 个没有给出结论。** 事后补入两个模型文件，写入命中增至 14 个。新增的 6 个命中全部漏掉了由信号触发的历史表写入。此前权限和审计组首次预测有 1 处明确漏判。账号和定时任务组还出现了 1 个多报的写入目标。

下载核对表后可离线打开。先选“首次留出 · 权限与审计”，定位明确漏判，再切换同组复测。选“版本与历史记录 · 补入模型定义”，按“已识别写入但漏报目标”筛选可查看 6 个遗漏。表中保留同一位置的链成员、两份意见、已知资源、未匹配项和独立标注。各轮均未批准 AI 意见或将其写入关系图。

## 分母与结果

共 8 个应用仓库、222 个 Python 文件、237 个调用表达式位置。按批次报告，同组复测不增加样本量。权限与审计的各轮共用 87 个位置。最后一组另取两个仓库，首次预测冻结后才对照标注。所有同组复测都已经用过该组的信息。

| 组别与归档 | 位置 | 写入命中 | 无写入命中 | 明确误报 / 漏判 | 未决（其中有写入） | 命中已知资源对 | 多报目标 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 账号与定时任务 [初次](gate/evidence/django-holdout-first.json) | 58 | 4/5 | 39/53 | 0 / 0 | 15（1） | 4/7 | 0 |
| 同组 [复测](gate/evidence/django-holdout.json) | 58 | 5/5 | 50/53 | 0 / 0 | 3（0） | 7/7 | 1 |
| 文件与标签 [初次](gate/evidence/django-second-first.json) | 64 | 1/14 | 5/50 | 0 / 0 | 58（13） | 1/15 | 0 |
| 同组 [复测](gate/evidence/django-second.json) | 64 | 6/14 | 18/50 | 0 / 0 | 40（8） | 6/15 | 0 |
| 权限与审计 [首次留出](gate/evidence/django-final.json) | 87 | 4/33 | 2/54 | 0 / 1 | 80（28） | 4/86 | 0 |
| 同组 [加入前序操作](gate/evidence/django-chain.json) | 87 | 4/33 | 2/54 | 0 / 1 | 80（28） | 4/86 | 0 |
| 同组 [再补入框架源码](gate/evidence/django-framework.json) | 87 | 11/33 | 15/54 | 0 / 0 | 61（22） | 14/86 | 0 |
| 同组 [只调整指令，无框架源码](gate/evidence/django-chain-prompt.json) | 87 | 4/33 | 2/54 | 0 / 0 | 81（29） | 4/86 | 0 |
| 版本与历史记录 [另取留出](gate/evidence/django-history.json) | 28 | 8/21 | 3/7 | 0 / 0 | 17（13） | 8/27 | 0 |
| 同组 [补入模型定义](gate/evidence/django-history-models.json) | 28 | 14/21 | 3/7 | 0 / 0 | 11（7） | 14/27 | 0 |

每项均采用 `scores.consensusTriage`。写入命中数除以参考写入总数是 `decisions.overallRecall`，包含未覆盖的写入。无写入命中仅用于二元计分。AI 无写入意见不能关闭疑点或产生读边。按「位置、目标符号」单独计资源对。目标集开放时只计已知目标，无法核实的额外目标列在 `unverified`。只有位置和资源对都核对过，才容易发现“写入判断正确，目标却有偏差”的情形。

资源对的明确漏报另计。权限与审计前两轮在同一处各漏掉 1 个目标。版本与历史记录补入模型后，27 对中命中 14 对，明确漏报 6 对，余下 7 对未决。静态写入按原计分规则核对已知目标，不能事后把遗漏改记成弃权。

这些项目的目标标注按已知数据库模型计分，不能用来估算外部存储的覆盖率。`targetsComplete` 也只在该标注范围内解释。例如 django-filer [导入文件的两个调用](https://github.com/django-cms/django-filer/blob/6ea5d6d49563563453102938266152ec2ab3e463/filer/management/commands/import_files.py#L34-L46)把文件传给 `Image` 或 `File`，还可能由[自定义字段选择公开或私有存储](https://github.com/django-cms/django-filer/blob/6ea5d6d49563563453102938266152ec2ab3e463/filer/fields/multistorage_file.py#L90-L120)。两处在初次和复测中均未匹配，标注没有枚举这些外部目标。只有 [Saleor 的单独核验](saleor-reference.md#文件写入的独立核验)把原标注中的 5 个文件目标计入分母。

### 哪些地方会出错

- **把查询链末尾当成整次调用。** [auditlog/mixins.py 第 142–144 行](https://github.com/jazzband/django-auditlog/blob/d87b92923ee253317a6ff81b9b3a5cd4bb6e47a8/auditlog/mixins.py#L142-L144) 最后只排序。前面的 [get_for_object](https://github.com/jazzband/django-auditlog/blob/d87b92923ee253317a6ff81b9b3a5cd4bb6e47a8/auditlog/models.py#L146) 调用了 [get_for_model](https://github.com/django/django/blob/54df3f09f88092c5de84791051dbb421fce5443c/django/contrib/contenttypes/models.py#L35-L61)，缓存和数据库均未命中时可创建 ContentType。把 87 个表达式拆成 108 个成员后仍漏判。[两份意见](../compiler/test/django/chain-updates.json)都在理由中提到了潜在写入，却把“没有写入 LogEntry”填成了无写入。上下文没有可引用的 ContentType 符号。补入框架后，三步分别得到部分写入候选、无写入意见、无写入意见。此处只恢复了候选，未改变初次报告或加入框架方法白名单。
- **多报了另一个模型。** [allauth 119–121 行](https://github.com/pennersr/django-allauth/blob/0770788e9dc68a65a94262e5cbf90fce8ee73c5a/allauth/account/internal/flows/email_verification_by_code.py#L119-L121) 显式传入 `send_verification=False`。两路意见把删除旧地址可能触发的 EmailConfirmation 级联也包括进来。参考范围只计该链显式写入的 EmailAddress。保留 1 个目标多报，不改写标注。
- **没有可匹配的操作。** 文件与标签组复测的 40 个未决包含 31 个未匹配位置和 9 个弃权。权限组有模型工厂、设置决定的权限模型和运行时挂接。即使补入框架源码，61 处仍未决。没有进入 AI 请求的调用也计入分母。
- **抽样包含测试代码。** 最后一组有 52 个链成员。初次有 16 个位置未匹配，另 1 处双路复核后弃权。13 个未覆盖写入中有 8 个来自 `simple_history/registry_tests/tests.py`。作为敏感性分析，去掉这 8 处后还有 20 个位置，写入命中 8/13，无写入命中 3/7，9 个未决，其中 5 个有写入。已知资源对命中 8/11。正式分母仍为 28。[第一份标注](../compiler/test/django/history-review.json)与[第二份标注](../compiler/test/django/history-second-opinion.json)在 28 个行为判断上一致。对 `manager.py:257` 与 `models.py:736` 的动态模型，第二份列出可能的测试实例，第一份保留空的开放集。计分沿用第一份，未把示例当成已知目标。
- **识别到模型，漏掉信号。** 补入 `simple_history/tests/models.py` 和 `simple_history/tests/custom_user/models.py` 后，仍取原来 28 个位置、52 个链成员，11 份 AI 上下文与两路意见没有变化。[注册测试的第 44、45、64、65、67、74 行](https://github.com/django-commons/django-simple-history/blob/6afee6dc7f23a45e4f1198bb908dd5659ae1a7a3/simple_history/registry_tests/tests.py#L44-L74)新增 6 处静态写入。未追踪到 `post_save` 路径上的 `HistoricalPoll` 和 `HistoricalChoice` 各 2 处、`HistoricalVoter` 和 `HistoricalUUIDRegisterModel` 各 1 处。另 2 处通过 `get_user_model()` 选择模型，仍未匹配。

### 输入范围与方法定位的影响

[目标文件核对](gate/evidence/django-target-scope.json)按每个项目实际分析的路径，检查参考目标所在文件是否进入快照。账号与定时任务组缺 0/7 对。文件与标签组缺 6/15 对，其中 5 对来自 Django 的 ContentType，1 对来自 easy-thumbnails。权限与审计组前两轮缺 28/86 对，补入框架后为 0/86。版本与历史记录初次缺 16/27 对，补入测试模型后为 0/27。即使输入包含对应文件，也可能无法确定动态符号或触发路径。所有这些位置都保留在正式分母中。

优先选取实际管理器实现后，7 份不同的上下文改变，包括 1 处 `add_email`、两种输入范围下的 `log_create` 和 4 处 `get_for_model`。两个角色分别重新分析这 7 份输入，保留[14 份新回答](../compiler/test/django/bound-answers.json)。[账号](gate/evidence/django-holdout-bound.json)、[权限与审计](gate/evidence/django-final-bound.json)、[前序操作](gate/evidence/django-chain-bound.json)、[补入框架](gate/evidence/django-framework-bound.json)四次复测的位置判断和已知资源对命中数均与上表对应轮次相同，原来的漏判和多报仍在。补入框架后，4 处 `get_for_model` 的两路意见未同时确认完整性，均改为部分候选。11 个写入命中中，目标完全匹配从 7 处降至 3 处，不完整从 4 处增至 8 处。各轮旧记录均保留。

### 只改指令能否避免漏判

以方法消歧后的[完整接收链组](gate/evidence/django-chain-bound.json)为对照，保留所有位置、静态事实和 6 份相同的上下文。新的[两路指令](../compiler/ai/analysts.mjs)要求检查所有可能被写入的资源。发现可能写入但无法引用任何写入目标时应弃权，能列举部分目标时只报已知目标并保留不完整标记。重新取得两路共 [12 份回答](../compiler/test/django/chain-prompt-answers.json)，保存请求协议与各份上下文的摘要。未混入旧票。

只有 `get_for_object` 一处状态变化，两路从无写入改为弃权。明确漏判从 1 降为 0，未覆盖写入仍为 29 处，命中保持 4/33。缺少框架定义时，指令本身无法提供缺失的资源 ID。在这 8 个应用仓库中仅这一轮实验使用调整后的指令。另对 [Saleor 的全部 23 处](saleor-ai.md#用当前指令重新分析全部-23-处)做了同样的对照。这些位置经过问题排查后再次使用，不能作为独立泛化证明。

## 如何避免用答案抽题

| 应用仓库 | 取样目录 | Python 文件 | 调用位置 |
| --- | --- | ---: | ---: |
| django-allauth | `allauth/account` | 46 | 45 |
| django-celery-beat | `django_celery_beat` | 11 | 13 |
| django-filer | `filer` | 70 | 45 |
| django-taggit | `taggit` | 11 | 19 |
| django-guardian | `guardian` | 27 | 75 |
| django-auditlog | `auditlog` | 21 | 12 |
| django-reversion | `reversion` | 14 | 12 |
| django-simple-history | `simple_history` | 22 | 16 |
| 合计 | | 222 | 237 |

1. 从固定 Git 对象读取表中目录的 Python 文件。只排除目录名恰为 `test`、`tests` 和 `migrations` 的路径。`testapp`、`registry_tests` 都保留。框架依赖另计。整个过程不加载或执行这些应用。
2. 独立 CPython AST 程序从名称或点属性起始的 `.objects` 连续调用链取最外层表达式。实参里的调用另取样。工厂返回值、下标、分开赋值后再操作、其他管理器名字和没有 `.objects` 的写入不在此样本框内。文件、起始行、UTF-16 列、结束行与方法一起标识位置，另用方法标记的精确坐标区分同名嵌套。外层调用的参考判断可包括实参的效果，例如 taggit/views.py 第 31、32 行可共享一次写入。这 237 个位置不能解释为独立运行事件。
3. 从 L2 读取已证实的操作，逐项核对静态边。匹配不到时保留 `missing`。已识别的疑点按现有命令提取证据。提议者和复核者使用相互隔离的 AI 会话，只见各自的角色请求和相同上下文。保留独立回答、上下文摘要和意见状态。各批使用同一种会话模型，存在共同偏差。没有调用远程模型 API，也没有人工真值认证。
4. 前两组和首次权限组按最后一次调用预测。后续链实验将每个接收链成员按原流程分析。任一步有写入就保留已知写入的并集，前序步骤不明时不能推出无写入或完整目标集。该汇总仅供评测。补充框架时把固定 Django 5.2.20 的 `django/contrib/auth/models.py` 和 `django/contrib/contenttypes/models.py` 当普通输入，其他依赖不会自动下载。
5. 独立的源码标注依据固定源码、调用点和可见条件，不读取预测或另一会话的意见。首次权限组及最后一组先冻结预测，`predictionsDigest` 分别以 `96671441dc27` 和 `c5b36e309fca` 开头。脚本只在预测完成后加载标注。另核对全部标注所引 Git 内容和行号，共 1,735 条引用，包含最后一组的两份标注。引用存在本身不能证明推断正确。

## Django 框架的存储字段

为了检验逻辑存储归因能否迁移，另从 [Django 5.2.20](https://github.com/django/django/tree/54df3f09f88092c5de84791051dbb421fce5443c/tests) 取出 `tests/**/models.py` 共 182 个文件。全部解析成功。这里核对的是**字段声明能否关联到正确的存储对象**，与上面的 237 个调用以及 Saleor 的 223 个位置分别计分。[逐字段记录](gate/evidence/django-storage-fields.json)保存了源码和事实摘要、位置、源码依据、预期与实测目标。

独立用 CPython 3.12 的 AST 枚举每个类，包括条件分支中的类。只取类体直接包含的赋值或带注解赋值，右侧本身须为带显式 `storage=` 关键字的调用。按声明计一次，不以插件支持的字段类型筛选。共 5 个文件、17 个类、31 处声明。预测只读取 L2，冻结后对照另一位 AI 分析者独立给出的源码标注。标注仍待人工核验。

| 源码中传入的存储 | 声明数 | 与标注一致 | 字段存在但目标未定 | 缺字段 |
| --- | ---: | ---: | ---: | ---: |
| 直接传入本文件模块级创建的存储实例 | 26 | 17 | 0 | 9 |
| 函数返回上述存储实例 | 1 | 0 | 1 | 0 |
| 默认代理、传入类、就地构造实例 | 4 | 0 | 3 | 1 |

按标注，27 处声明使用本文件模块级创建的存储实例，排除从 Django 导入的 `default_storage` 代理。与该标注比对，**17 处匹配，10 处未覆盖，0 处指错**。5 个同名 `temp_storage` 按文件分开，全部仍带有 `storageInputsIncomplete`，临时目录等运行时输入未确定。其余 4 处也保留在表内，不充当无写入样本。单凭这些声明产生的存储访问为 0。

未覆盖的 10 处中，9 处受图像库可用性等条件影响，含 6 处[自定义图像字段](https://github.com/django/django/blob/54df3f09f88092c5de84791051dbb421fce5443c/tests/model_fields/models.py#L290-L376)。另 1 处由[工厂函数返回本文件的存储实例](https://github.com/django/django/blob/54df3f09f88092c5de84791051dbb421fce5443c/tests/file_storage/models.py#L23-L27)，[字段传入函数本身](https://github.com/django/django/blob/54df3f09f88092c5de84791051dbb421fce5443c/tests/file_storage/models.py#L63-L65)。扩大枚举范围到类体内的分支，还会多出 [Student.photo](https://github.com/django/django/blob/54df3f09f88092c5de84791051dbb421fce5443c/tests/admin_widgets/models.py#L190-L194) 一处缺字段，单列为 `extraBranch`。后续需分别验证分支可达性、字段子类与工厂返回值，避免把有条件的声明提升为确定关系。

## 复现

离线重算不依赖上游检出或模型。旧版输入的六份历史结果使用冻结数据重算。以下七组和一次指令复测可用当前分析器从 Git 重新生成。

```sh
node --test compiler/test/django-holdout.test.mjs compiler/test/django-sampling.test.mjs compiler/test/django-report.test.mjs
mkdir -p output
node compiler/test/django/report.mjs > output/django-review.html
cmp output/django-review.html docs/gate/evidence/django-review.html
```

以下操作从公开仓库下载指定标签，分析器按[固定的提交和文件摘要](../compiler/test/validate-django-holdout.mjs)校验内容。已经有本地 Git 库时只要把 `--sources` 指向包含这些同名目录的上级目录即可。

```sh
set -eu
mkdir -p output/sources
while read -r project tag; do
  repo="output/sources/${project##*/}"
  git init -q "$repo"
  git -C "$repo" fetch --depth=1 --no-tags "https://github.com/$project.git" "refs/tags/$tag:refs/tags/$tag"
done <<'PROJECTS'
pennersr/django-allauth 65.13.1
celery/django-celery-beat v2.8.1
django-cms/django-filer 3.4.4
jazzband/django-taggit 6.1.0
django-guardian/django-guardian 3.2.0
jazzband/django-auditlog v3.3.0
etianen/django-reversion v6.0.0
django-commons/django-simple-history 3.11.0
django/django 5.2.20
PROJECTS
node compiler/test/django-reference.mjs --sources output/sources
node compiler/test/django-reference.mjs --sources output/sources --scope > output/django-target-scope.json
cmp output/django-target-scope.json docs/gate/evidence/django-target-scope.json
for pair in accounts:holdout-bound files:second final:final-bound chain:chain-bound framework:framework-bound history:history history-models:history-models; do
  out="django-${pair#*:}.json"
  npm run test:django-holdout -- --sources output/sources --cohort "${pair%:*}" --out "output/$out" > /dev/null
  cmp "output/$out" "docs/gate/evidence/$out"
done
npm run test:django-holdout -- --cohort chain --prompt-replay --out output/django-chain-prompt.json > /dev/null
cmp output/django-chain-prompt.json docs/gate/evidence/django-chain-prompt.json
```

新一轮实验可加 `--predict-only` 单独保存无标注的预测，再独立计分。默认重放仍会验证每个输入的摘要。使用 `--live` 前按[模型配置](ai-provider.md)确认授权和费用，单独保存结果。此模式使用新的两路分析，不能将已有冻结意见混入本轮。覆盖率需与明确误报、明确漏判、错误目标和未决写入同时报告。

### 复查字段归因

获取上面的 Django 标签后，先在分析器之外独立核对 31 处声明的位置、字段名和存储实参。只需 Django 的 Git 对象，无需安装或执行 Django。

```sh
python3 -I - <<'PY'
import ast, json, subprocess
from pathlib import Path
r = json.loads(Path("docs/gate/evidence/django-storage-fields.json").read_bytes())
def git(*args):
    return subprocess.check_output(["git", "--no-replace-objects", "-C", "output/sources/django", *args])
tree = git("ls-tree", "-r", "--name-only", "-z", r["rev"], "--", "tests").decode().split("\0")
files = [f for f in tree if f.endswith("/models.py")]
assert len(files) == r["files"] == 182
sites = []
for f in files:
    module = ast.parse(git("show", r["rev"] + ":" + f), filename=f)
    for cls in (n for n in ast.walk(module) if isinstance(n, ast.ClassDef)):
        for s in cls.body:
            if not isinstance(s, (ast.Assign, ast.AnnAssign)) or not isinstance(s.value, ast.Call):
                continue
            for arg in s.value.keywords:
                if arg.arg == "storage":
                    target = s.targets[0] if isinstance(s, ast.Assign) else s.target
                    sites.append((f, s.lineno, cls.name, ast.unparse(target), ast.unparse(arg.value)))
                    break
assert sorted(sites) == sorted((p["file"], p["line"], p["model"], p["field"], p["storageArg"]) for p in r["rows"])
print(len(sites), "declarations")
PY
```

再重建 L2 快照，逐条核对这 31 处声明和额外的 1 处。以下断言同时检查存储资源的身份、输入完整性标记及其访问边。

```sh
node --input-type=module <<'JS'
import fs from 'node:fs'
import assert from 'node:assert/strict'
import {bus} from './compiler/commands/index.mjs'
import {gitFiles} from './compiler/core/snapshot.mjs'
import {digest} from './compiler/core/util.mjs'
import {fixture} from './compiler/test/helpers.mjs'
const r=JSON.parse(fs.readFileSync('docs/gate/evidence/django-storage-fields.json'))
const {entries}=gitFiles('output/sources/django',r.rev,['tests'],f=>f.endsWith('/models.py'))
const files=Object.fromEntries(entries.map(([f,b])=>[f,b.toString()]))
assert.equal(entries.length,182)
assert.equal(digest(files),r.sourceSha)
await fixture(files,async root=>{
  const build=await bus.dispatch('sync',{src:'tests'},{root})
  assert.equal(build.factsSha,r.factsSha)
  const {facts}=await bus.dispatch('facts',{},{root})
  assert.equal(facts.parseErrors.length,0)
  const fields=new Map(facts.resources.flatMap(m=>(m.fileFields??[]).map(f=>[m.id+'.'+f.name,f.storage])))
  for (const p of [...r.rows,r.extraBranch]) {
    const key=p.file+'#'+p.model+'.'+p.field
    assert.equal(fields.get(key),p.result==='missing-field'?undefined:p.observedStorage)
    if (p.observedStorage) assert.equal(p.observedStorage,p.expectedLocal)
  }
  assert.equal(r.rows.length,31)
  assert.equal(r.rows.filter(p=>p.expectedLocal).length,27)
  assert.equal(r.rows.filter(p=>p.observedStorage).length,17)
  const stores=facts.resources.filter(s=>s.storage==='django-file')
  assert.equal(stores.length,5)
  assert.deepEqual(stores.map(s=>s.id).sort(),Object.keys(r.definitions).sort())
  assert(stores.every(s=>s.storageInputsIncomplete))
  assert(!facts.accesses.some(a=>stores.some(s=>s.id===a.binding)))
})
JS
```
