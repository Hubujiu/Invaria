# 核对 GitHub 上的合并保护

仓库管理员可以在首次接入和更改规则后检查目标分支。先从可信 Git 提交读取此目录，用 Node.js 24 和已授权的 GitHub CLI 运行 [check.mjs](check.mjs)。命令只向 `github.com` 发起 GET 请求，不会修改设置。编译器、PR 对比、路由和固定测评都能单独断网运行。

## 从实际检查记录取值

在已审阅的工作流跑过一次的提交上，核对 Check Run 的 `name`、`app.id` 及来源工作流。界面里的 `Invaria / required` 同时显示工作流和任务名称，API 的检查名可能只有 `required`。用实际名称，注意大小写和空格。为工作流任务选用仓库内唯一的名字。即便名称和 App ID 都相同，也可能来自别的工作流。

在可信工具仓根目录运行。下面以 `OWNER/REPO` 的 `main` 分支、检查名 `required` 和 GitHub Actions 的 App ID `15368` 为例。`SHA` 代表已经跑过检查的完整提交号。请用实际参数替换。

```sh
gh api --hostname github.com --method GET repos/OWNER/REPO/commits/SHA/check-runs \
  --jq '.check_runs[] | [.name,.app.id,.app.slug,.details_url]'
node scripts/github/check.mjs OWNER/REPO main --context required --app-id 15368
```

只在受信的管理机上运行。凭据需要读取仓库元数据、分支保护、部署环境和指定环境变量的权限。请按需授予只读权限。请勿把管理凭据传入候选 PR 作业。输出包含仓库名、分支、当前提交、查询条件和接口响应码，不打印审批人的账户、变量内容、响应正文或认证信息。

## 怎样读结果

| 退出码 | 状态 | 含义 |
| --- | --- | --- |
| 0 | `observed` | 读到了下列五项配置证据。还需完成下方的人工核对 |
| 1 | `missing` | 至少一项明确不满足本检查的条件。其它项可能仍为未知 |
| 2 | `unknown` | 无法核实必要证据，例如读取受限、响应异常或无法使用 `gh`。参数错误也以 2 退出，并向标准错误打印用法 |

| 字段 | 需要的证据 |
| --- | --- |
| `branchProtected` | 返回的分支名称匹配，有 40 位提交号，且受保护 |
| `requiredCheck` | 必须保持目标分支最新，指定名称和正整数 App ID 绑定到同一项必需检查 |
| `ownerReview` | 合并需至少一人批准，强制代码所有者审核，推送新更改后撤销过期批准 |
| `policyReviewers` | `invaria-policy` 的同一条审批规则至少列出有效用户或团队，并且禁止部署发起人自审 |
| `policyFlag` | 该环境内的 `INVARIA_POLICY_REVIEW_ENABLED` 值恰好为字符串 `true` |

[判定逻辑](policy.mjs)读取[生效规则](https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch)和[经典保护](https://docs.github.com/en/rest/branches/branch-protection#get-branch-protection)。每项分支条件都要求至少一条规则或经典保护中的同一组字段足以证明它。不会把不同条目中的检查名、应用和更新条件拼起来。GitHub 可以叠加不同规则，这种保守检查可能要求额外复核。规则最多读取 10 页，每页最多 100 条。分页只在固定主机生成下一个请求，读取不完整时不使用部分结果。

未保护的分支直接标为缺少分支条件。若读取[环境](https://docs.github.com/en/rest/deployments/environments#get-an-environment)返回 404，只有完整列表能证实该环境不存在时才报告缺失。看不全列表时保留未知。[单项变量](https://docs.github.com/en/rest/actions/variables#get-an-environment-variable)返回 404 也保留未知，避免枚举无关变量。检查只反映读取时的设置，API 响应之间可能发生变更。

## 上线前仍需验证

1. 管理员检查管理员、团队、应用和规则集的绕过权限。GitHub 接口可能省略这些信息。核对目标分支的 `CODEOWNERS` 是否实际覆盖工作流、审核规则、工具和证据文件，审查人是否独立。
2. [环境审批](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments#required-reviewers)中有一名指定审查者批准就能继续。禁止自审约束的是发起部署的人。还要保证 PR 作者无法自己放行，尤其要检查团队成员、重新运行者和管理员权限。验证后才设置环境变量。
3. 依照[业务仓演练](../../docs/gate/consumer.md)实际开测试 PR。确认直接越权、只放宽规则、审批拒绝、取消和重新推送都不能绕过合并限制。即使本命令返回 0，也不要将它用作合并批准。

[配置判定测试](../../compiler/test/github-policy.test.mjs)和[命令行测试](../../compiler/test/github-reader.test.mjs)随 `npm test` 执行。也可在 Linux 上断网运行 `node --test compiler/test/github-*.test.mjs`。命令行测试只使用临时目录中的模拟 `gh`，不需要账户或令牌。
