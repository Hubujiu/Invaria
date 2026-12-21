# 在一个离线页面里验收库存写入

打开 `Invaria-review.html`，先选「订单绕写」。右栏展示 `checkout.ts` 第 9 行及 PR 的增删行。点源码位置，查看订单怎样绕过库存所有者。再选「修复」「动态调用」「放宽规则」「独立审批」，比较每种状态的合并条件。

- 「全部地图」可切换项目和版本，沿依赖、公开入口和实际写入点下钻。用「Agent 导航」查看相同模型给出的源码片段。
- 「测评看板」可按语言和证据筛选。展开案例可以看到分析结果、真实运行观测或归档记录。预期拦截也计入通过。
- 「实测对照」列出导航成本、首次 MCP 通信、数据库误拦和同源 AEL 对照。「导出当前页」保存对应的独立 HTML 原件。

## 在 Git 源码仓生成

按[仓库说明](../../README.md#覆盖与复验)准备工具链，在受信任的检出目录完成 `npm run verify:all`。此脚本是演示仓交付入口，使用已审阅的固定样例和汇总，不读取个人业务仓。下面从仓库根目录执行。输出目录请用一个新目录，以免误覆盖已有的验收记录。

```sh
set -eu
dir=$(mktemp -d)
page="$dir/Invaria-review.html"
node scripts/review/build.mjs "$page"
node scripts/review/build.mjs "$page" --check
node --test scripts/review/test.mjs
unshare -Ucn --pid --fork --mount-proc node scripts/review/check.mjs "$page"
printf '%s\n' "$page"
```

生成前对照当前版本、测评输入和页面摘要、六组门禁退出码、诊断位置及审批状态。运行 `--check` 会按本地数据重新生成并比对完整字节。自动测试在临时副本中改变 HTML 和失败标记，确认过期产物被拒绝。浏览器验收分别使用内存提供的测试地址和无域名页面，在断网环境核对交互和导出文件，产出 `checks/review.json` 与三张截图。浏览器测试不修改管理策略，也不代表已测过每台电脑的本地文件权限。

## 使用条件

使用支持 `DecompressionStream` 的现代浏览器。子页运行在限制脚本权限范围的独立沙箱中。展示和搜索不依赖在线资源。HTML 和导出页含示例源码，真实仓库的同类报告应按源码权限保管。只在受信任的源码与归档上运行构建和浏览器脚本。摘要用于发现文件变化，发布者身份仍须通过受信的 Git 版本或分发渠道确认。

该页面单独随验收材料提供。CLI 包和 `Invaria-16.zip` 各自保持原有入口，离线包用户也可以直接打开 `Invaria-16.html` 和 `reports/eval/index.html`。
