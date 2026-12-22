# 在业务仓库接入 GitHub PR 门禁

[业务工作流模板](../../compiler/templates/consumer.yml)适用于工具和业务分开维护的团队。默认检查业务仓库根目录的 `invaria.json` 和 `src/`。模板将工具与业务基线分别检出到 `tool/` 和 `app/`。只有工具目录会安装依赖。候选合并只以 Git 对象读取，不执行应用构建、安装脚本或测试。

## 配置一次

1. 准备经过审阅、包含此模板的独立工具仓库。默认需要 GitHub Actions 可以读取的公开仓库。在可信工具检出目录执行 `git rev-parse --verify 'HEAD^{commit}'`，核对该提交对应的[评测与验收记录](README.md)。业务仓库无需复制编译器或评测材料。
2. 在业务仓库的 **Settings → Secrets and variables → Actions → Variables** 或组织策略中设置 `INVARIA_TOOL_REPOSITORY` 为工具仓库的 `组织名/仓库名`，`INVARIA_TOOL_SHA` 为已审提交的完整 40 位小写十六进制 SHA。将修改权限限于受信维护者。模板拒绝同名业务仓、空值、分支和标签。私有工具仓还需为工具检出单独配置只读授权，默认业务仓令牌通常无法跨私有仓库使用。
3. 先将业务架构声明纳入受信基线。复制模板到业务仓的 `.github/workflows/invaria.yml`。多项目仓库可将其中的门禁命令改为下文示例。目录和 `INVARIA_SOURCES` 必须由受保护的工作流固定。
4. 配置 `invaria-policy` 环境并指定独立审批人。开启禁止自审，限制管理员绕过。确认实际启用保护后，在**该环境**中设置变量 `INVARIA_POLICY_REVIEW_ENABLED=true`。此变量只能防止遗漏配置，无法证明 GitHub 已启用审批。
5. 配置组织规则集、强制 Code Owner 审核和过期批准失效，保护工作流、CODEOWNERS 和架构配置。要求分支更新到最新基线，并将 `Invaria / required` 设为合并条件。仅凭检查名称无法阻止提案者更换 `pull_request` 工作流。用已完成的 Check Run 核对真实名称及来源 App。

管理员可以在可信 Git 工具仓运行 `node scripts/github/check.mjs OWNER/REPO main --context required --app-id 15368`。上例使用 GitHub Actions 和 `required` 任务名，按仓库真实配置替换。命令只读取远端设置。返回 0 表示看到了五项配置证据，1 表示有明确缺项，2 表示无法核实或参数错误。详见[GitHub 检查工具说明](../../scripts/github/README.md)。生产启用前仍需检查绕过权限、审查人独立性和真实合并限制。

多项目示例按同一套相对目录设置检查两个项目，各自保留独立的 `invaria.json`。若代码目录为 `src` 与 `lib`，将模板的 `INVARIA_SOURCES` 设为 `src,lib`。

```sh
bash "$GITHUB_WORKSPACE/tool/compiler/gate.sh" services/orders "$BASE" "$GITHUB_SHA" services/catalog
```

## PR 判定和报告

模板使用 Ubuntu 24.04、Node.js 24.22.3 和 Python 3.12。Git 检出和工具安装需要网络。`npm ci --omit=dev --ignore-scripts` 与 `compiler/setup.py` 只在固定的工具检出中执行。模板保留 GitHub 提供的基准工作树，检查合并提交正好有两个父提交，分别对应事件中的基准和提案。

[门禁脚本](../../compiler/gate.sh)只接受新检出的工作区。它会拒绝已存在的 `output/review`、项目内已有的 `.invaria` 和提交到 Git 的本地状态。每个项目先从基准检出显式导入受信 `invaria.json`，再调用 `pr`。候选对策略、分析配置、`invaria.bindings.json` 和 `invaria.resolutions.json` 的修改都会列入审批清单。两侧都按基准分析配置扫描，不能通过删除构建变体或放宽所有权规则消除既有违规。

### 可选的基准裁决

默认只检验静态事实。若需复用已批准的[业务绑定](../business-bindings.md)，先在可信环境审查全部裁决，再用 `resolutions export` 生成默认归档。把声明和归档一起放入受保护基准，确保每个受检项目都有 `invaria.resolutions.json`。归档可包含普通人工和 AI 裁决，摘要不认证来源，需对文件本身进行独立审阅。

在受信模板调用 `gate.sh` 的步骤中，将以下一行加在 `env` 的 `INVARIA_SOURCES` 同级。只设置同名仓库变量不会自动启用。

```yaml
INVARIA_USE_BASE_RESOLUTIONS: "true"
```

门禁会先同步基准 Git 对象，从同一提交显式导入归档，并把导入结果写入报告目录的 `base-resolutions.json`。基准文件缺失或核验失败会退出 2。随后分别用基准与候选的代码和声明重验这些裁决。工作区文件及候选归档不能提供新批准。候选改变业务依据时，检查 `resolutionsBecameStale`，原补充关系不再用于候选判定。

启用后，合并改变依据的代码前，请在对应版本执行 `sync`，复核或保留过期状态，再导出并审查更新后的归档。旧归档若仍声称已失效的裁决有效，下一次从新基准恢复时会被拒绝。归档中明确标为 `stale` 的记录会跳过。

### 判定示例

| 提案 | 命令结果 | 合并条件 |
| --- | --- | --- |
| 使用公开入口或修复绕行 | `pass`，退出 0 | 通过 |
| 业务模块绕过入口，直接写入受保护实体 | `blocked`，退出 1 | 阻断，SARIF 指向写入行 |
| 基线已有违规，提案只放宽规则 | `blocked`，退出 1 | 仍阻断，保留规则变更 |
| 代码合规，仅修改策略或分析配置 | `review`，退出 0 | 等待独立审批 |
| 新增在选定目录之外的源码或构建文件 | 源码可得到 `pass` | 范围检查要求独立审批 |
| 缺少可信策略、检出不一致或分析失败 | 非零退出 | 门禁失败，不放行 |

工作流以 `review=true` 请求环境审批。审批未启用、被拒绝、取消或跳过均不能满足已请求的审批。审批不能覆盖分析失败或违规阻断。`required` 汇总两个任务的结论。

输出目录为 `output/review/`。多项目按序号和目录名分开。默认上传 `report.md`、`report.sarif`、`verdict.json`、`trusted-changes.txt` 与 `scope-changes.txt`。这些文件可能包含业务符号、路径和诊断摘要，请限制制品的访问权限。含源码的 `model.json` 和 `index.html` 仅保留在业务工作流的运行器中。

## 上线前的本地演练

在可信工具仓根目录运行。首次检出后按[安装说明](../../README.md)准备依赖，另需 Git 和 Bash。测试使用临时 Git 仓库与模拟审批，不需要 GitHub 凭据。

```sh
npm run test:consumer
npm run test:workflow
node --test compiler/test/github-*.test.mjs
```

`test:consumer` 直接执行模板中的固定版本检查、候选对象获取、门禁、独立审批和最终判定步骤。`test:workflow` 包含上述演练，并检查嵌套项目的 SARIF 路径、缓存拒绝、候选清单与 Git 内容指纹。最后一条命令使用本地模拟的 `gh` 检查设置判定与读取逻辑。

业务仓无需运行工具仓的评估套件。升级时先在可信环境复测工具，再由维护者调整固定 SHA 与工作流。上线时请用实际测试 PR 核对规则集和审批人独立性，包括拒绝、取消和重新推送后的行为。本地演练无法验证远端设置。
