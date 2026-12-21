# 在业务仓库接入 GitHub PR 门禁

[业务工作流模板](../../compiler/templates/consumer.yml)适用于工具和业务分开维护的团队。默认检查业务仓库根目录的 `invaria.json` 和 `src/`。模板将工具与业务基线分别检出到 `tool/` 和 `app/`。只有工具目录会安装依赖。候选合并只以 Git 对象读取，不执行应用构建、安装脚本或测试。

## 配置一次

1. 准备经过审阅、包含此模板的独立工具仓库。默认需要 GitHub Actions 可以读取的公开仓库。在可信工具检出目录执行 `git rev-parse --verify 'HEAD^{commit}'`，核对该提交对应的[评测与验收记录](verification.md)。业务仓库无需复制编译器或评测材料。
2. 在业务仓库的 **Settings → Secrets and variables → Actions → Variables** 或组织策略中设置 `INVARIA_TOOL_REPOSITORY` 为工具仓库的 `组织名/仓库名`，`INVARIA_TOOL_SHA` 为已审提交的完整 40 位小写十六进制 SHA。将修改权限限于受信维护者。模板拒绝同名业务仓、空值、分支和标签。私有工具仓还需为工具检出单独配置只读授权，默认业务仓令牌通常无法跨私有仓库使用。
3. 先将业务架构声明纳入受信基线。复制模板到业务仓的 `.github/workflows/invaria.yml`。多项目仓库可将其中的门禁命令改为下文示例。目录和 `INVARIA_SOURCES` 必须由受保护的工作流固定。
4. 配置 `invaria-policy` 环境并指定独立审批人。开启禁止自审，限制管理员绕过。确认实际启用保护后，在**该环境**中设置变量 `INVARIA_POLICY_REVIEW_ENABLED=true`。此变量只能防止遗漏配置，无法证明 GitHub 已启用审批。
5. 按[可信计算边界](production.md#可信计算边界)配置组织规则集、强制 Code Owner 审核和过期批准失效，保护工作流、CODEOWNERS 和架构配置。要求分支更新到最新基线，并将 `Invaria / required` 设为合并条件。仅凭检查名称无法阻止提案者更换 `pull_request` 工作流。

多项目示例按同一套相对目录设置检查两个项目，各自保留独立的 `invaria.json`。若代码目录为 `src` 与 `lib`，将模板的 `INVARIA_SOURCES` 设为 `src,lib`。

```sh
bash "$GITHUB_WORKSPACE/tool/compiler/gate.sh" services/orders "$BASE" "$GITHUB_SHA" services/catalog
```

Git 检出和工具安装需要网络。模板使用 Ubuntu 24.04、Node.js 24.22.3 及镜像中的 Python 3、JDK 21 和 Go。执行分析时可按[生产指南](production.md)进一步隔离网络。应用工作流不运行 Invaria 工具仓的 `eval:diff` 或 `eval:check`，这些工作依赖工具仓自身的 Git 历史和已审文件指纹。升级时先在受信环境复测工具，再由独立维护者调整固定 SHA，并复核模板差异。

## 在启用合并限制前演练

在受信工具仓根目录或解压后的 `Invaria/` 目录运行。需要 Node.js 24、npm、Git、Bash 和 Python 3。新检出的工具仓若只做这项演练，可先运行 `npm ci --omit=dev --ignore-scripts --no-audit`。离线包已经包含依赖，请直接运行测试，避免 `npm ci` 清除随包依赖。

测试创建临时工具仓、业务仓和本地合并引用，执行模板中的版本校验、Git 获取、门禁与结果判断脚本，不需要 GitHub 令牌或额外分析器。

```sh
npm run test:consumer
```

| 提案 | 编译结果 | 合并条件 |
| --- | --- | --- |
| 走库存公开入口或修复绕行 | 0 | 通过 |
| 订单模块直接改库存 | 1 | 阻断，SARIF 指向写入行 |
| 基线已有绕行，仅放宽规则 | 1 | 仍阻断，保留规则变更 |
| 代码合规，仅修改规则 | 3 | 等待独立审批 |
| `src` 外新增 TypeScript 文件 | 0 | 范围检查要求独立审批 |

本地演练模拟审批结果。上线时还需用测试 PR 核对环境确实等待另一人批准，确认拒绝、取消和无审批均无法通过。默认上传 `invaria-review`，包含摘要、SARIF、报告清单和需复核的文件路径。源码模型和完整地图仅在运行器本地生成。
