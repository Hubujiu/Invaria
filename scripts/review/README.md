# 在一个离线页面里验收库存写入

打开 `Invaria-review.html`，先选「订单绕写」。右栏展示 `checkout.ts` 第 9 行及 PR 的增删行。点源码位置，查看订单怎样绕过库存所有者。再选「修复」「动态调用」「放宽规则」「独立审批」，比较每种状态的合并条件。

- 「全部地图」可切换项目和版本，沿依赖、公开入口和实际写入点下钻。用「Agent 导航」查看相同模型给出的源码片段。
- 「测评看板」可按语言和证据筛选。展开案例可以看到分析结果、真实运行观测或归档记录。预期拦截也计入通过。
- 「实测对照」分别列出接口查询、终端原始命令与输出、首次 MCP 通信的成本，还可查看数据库误拦和同源 AEL 对照。「导出当前页」保存对应的独立 HTML 原件。

## 浏览器限制直接打开本地文件时

把从可信渠道获取的 `Invaria-review.html` 和 [serve.mjs](serve.mjs) 放在同一文件夹，在该目录用 Node.js 24 运行 `node serve.mjs`。也可在源码仓指定生成的文件。

```sh
node scripts/review/serve.mjs output/Invaria-review.html
```

用浏览器打开终端打印的 `http://127.0.0.1:端口/`。服务只监听本机的临时端口，只提供启动时读入的单个页面，没有目录列表，不依赖 npm 包或外网。浏览结束按 Ctrl+C 停止。若重新生成页面，请重启服务。脚本只做文件类型检查，不会替你验证发布者身份。请先核对可信摘要，在私人设备上使用，同一台机器的其他用户也可能连接此端口。

## 在 Git 源码仓生成

按[仓库说明](../../README.md#覆盖与复验)准备工具链，在受信任的检出目录使用 **Node.js 24.22.3** 完成 `npm run verify:all`。构建器会比对[已审阅的商店报告](../../docs/gate/evidence/report.json)，包括生成时的 Node.js 补丁版本。若版本有差异，切换版本后重跑验收。直接打开已生成的页面无需 Node.js。此脚本是演示仓交付入口，使用已审阅的固定样例和汇总，不读取个人业务仓。下面从仓库根目录执行。输出文件名固定为 `Invaria-review.html`。请用新目录，构建器会拒绝覆盖已有文件。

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

生成前对照当前版本、测评输入和页面摘要、六组门禁退出码、诊断位置及审批状态。脚本核验[终端计量](../releases/0.6.0/README.md)的模型摘要、13 条路由原文和 Token 合计。运行 `--check` 会按本地数据重新生成并比对完整字节。自动测试在临时副本中改变 HTML 和失败标记，确认过期产物被拒绝。浏览器验收分别使用内存提供的测试地址和无域名页面，在断网环境核对交互和导出文件，产出 `checks/review.json` 与三张截图。浏览器测试不修改管理策略，也不代表已测过每台电脑的本地文件权限。

## 用本机 HTTP 复验

从源码仓运行以下测试。命令会创建一个只启用本地回环接口的网络命名空间。下例沿用上方的 `page` 与 `dir`，需要 `ip` 和 `setpriv`。测试先单独比对完整的 HTTP 响应正文，再让浏览器直接打开同一地址，依次查看订单违规、[批发库存的写入路径](../../docs/gate/evidence/review-path.png)和重复扣减的测评。输出目录须是新路径。省略最后的输出目录时只做检查。

```sh
unshare -Ucn --keep-caps --pid --fork --mount-proc bash -ec '
  ip link set lo up
  setpriv --ambient-caps=-all --inh-caps=-all node --test scripts/review/serve-test.mjs
  exec setpriv --ambient-caps=-all --inh-caps=-all node scripts/review/loopback-test.mjs "$1" "$2"
' _ "$page" "$dir/loopback"
```

浏览器使用真实回环请求。测试完成后进程关闭端口。[实测记录](../../docs/gate/evidence/loopback.json)与上面的断网导出验证分开保存。

## 慢加载和连续切页

进入「全部地图」时，审阅页先解压地图选择器，再由选择器载入仓库场景。浏览器验收依次核对独立子页加载完成、默认仓库和版本就绪、内层地图真实显示通过状态，三步共享 30 秒。普通点击和选择仍限时 15 秒。检查器会在失败时给出当前页、视口和等待阶段。

生成上面的 `$page` 后可单独运行慢加载对照。测试只在断网的浏览器中延迟地图解压结果，保留真实页面和地图，不改生产页面的响应时序。

```sh
unshare -Ucn --pid --fork --mount-proc node scripts/review/navigation-test.mjs "$page"
```

[一次实测](navigation-result.json)在 320 × 844 视口上人为延迟 16 秒。旧等待在 15,005 毫秒超时，新等待在 16,967 毫秒确认默认场景 `warehouse/good`。随后再挂起一次地图，切回「公开入口」后才允许旧结果返回，检查当前页面、导出地址和导出内容都没有改变。禁用浏览器的 `Uint8Array.fromBase64` 后再打开地图，两种解码路径的导出与原文件逐字节一致。时间取决于运行环境。

## 使用条件

使用支持 `DecompressionStream` 的现代浏览器。子页运行在限制脚本权限范围的独立沙箱中。展示和搜索不依赖在线资源。HTML 和导出页含示例源码，真实仓库的同类报告应按源码权限保管。只在受信任的源码与归档上运行构建和浏览器脚本。摘要用于发现文件变化，发布者身份仍须通过受信的 Git 版本或分发渠道确认。

该页面单独随验收材料提供。CLI 包和 `Invaria-16.zip` 各自保持原有入口，离线包用户也可以直接打开 `Invaria-16.html` 和 `reports/eval/index.html`。
