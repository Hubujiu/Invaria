# 在两张图之间核对源码

一张图可以把某个输入交给另一个项目处理。想知道后者如何解释输入，先把它的一小段代码整理到另一张图，再用 `--links` 明确指出要对照的两处原文。读者可以从任一端进入，在另一端继续阅读本地定义，再返回最初的行和路径。

**对照由作者指定。** 阅读器核对两端版本、图和片段，不能据此证明软件安装了哪个依赖、运行时实际调用了哪个实现，或测试通过。版本选择依据与不确定性应写在图的 `boundary` 或对照的 `why` 中。如果只知道库名，保留普通外部依赖说明即可。

## 导出

在工具包或工程根目录下执行。以下用两个本地 Git 检出举例。把文件名和目录换成自己的位置。阅读器仍只读取两个图指定的原文和许可文件，不启动目标工程。

```sh
node scripts/build-atlas.mjs output/compare.html --graph app.flow.json --repo /path/to/app --graph parser.flow.json --repo /path/to/parser --links links.json
```

每一组 `--graph` 与 `--repo` 都可独立使用 `--index`。例如同一份源码索引中的两个问题可以这样对照。

```sh
node scripts/build-atlas.mjs output/compare.html --graph display.flow.json --repo ./source --index ./scan --graph cleanup.flow.json --repo ./source --index ./scan --links links.json
```

在 `links.json` 中声明每一对。下例的两个版本号仅用于展示格式，需要换成各图已有的完整 `pin`。

```json
{
  "schema": "invaria-links/1",
  "links": [
    {
      "from": {
        "graph": "app",
        "pin": "1111111111111111111111111111111111111111",
        "ref": "passOptions"
      },
      "to": {
        "graph": "parser",
        "pin": "2222222222222222222222222222222222222222",
        "ref": "rejectUnknown"
      },
      "why": "遇到未知选项时，解析器继续处理后续输入，还是直接返回错误？"
    }
  ]
}
```

- 文档只接受 `schema` 和非空的 `links` 数组。每项只接受 `from`、`to` 和非空文本 `why`，每端只接受 `graph`、`pin` 和 `ref`。`why` 按纯文本显示。
- `graph` 是此次导出的图 ID，`pin` 是这张图的完整提交号或索引摘要。`ref` 匹配本图节点的 `refs` 或可沿本地关系到达的 `context` 片段。源、目标必须是两张不同的图。图 ID 不同的同仓库图可以使用相同版本。两张图的相同函数名、相同版本号或相同文件名都不会自动生成关系。
- 一对原文只填一次，正反方向都会显示。同向重复、反向重复、缺图、缺片段、版本不匹配或出现额外字段，都会中止导出并保留原有的输出文件。同图中的关系请使用已有的 `deps`。
- 只有个人导出时才可添加 `--links`。省略它会生成普通阅读器，无需额外文件。也无需调整 Skill 或评审清单。

## 阅读与返回

节点的源码入口会标出“可跨图核对”。打开后，片段上方有对照快捷入口。多项对照可点击数量跳到列表。下方列表说明对照原因、另一张图的版本、符号与原始行号。点击后进入对应图的同一份代码。完整版本可从“来源与范围”查看。

“返回来源”可以越过在目标片段下继续打开的本地定义，恢复原来的场景、片段、焦点和滚动。浏览器后退键则逐项返回。切换仓库、脱离原分支或在新标签页单独粘贴目标地址后，不假设你有先前来源。仍可使用片段上的双向对照。分享哈希地址时，接收者需有同一份 HTML。

## 复核

```sh
node --test tests/atlas-links.test.mjs
python tests/atlas-links-browser.py --reader output/compare.html
```

第二条是可选的 Chromium 与 Python Playwright 走查。测试使用已有 HTML 字节并拒绝额外网络请求。另以 `about:blank` 的空来源页面核对同文档跳转与返回。这不能代表所有浏览器对直接打开本地文件的策略。

