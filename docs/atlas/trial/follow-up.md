# 补充试读 · 打开清单先看见什么

两名智能体分别从[原题和同一固定提交](README.md)开始，均未读过前案。第三次与第四次试读所用技能只改了主说明和两份参考文字，校验与查看脚本的指纹相同。这次单独检查 `reading` 清单的排序，不计入 A/B 评分。

## 默认 24 行能否看到决定结果的判断

| 试读材料 | 默认已展开 | 完整显示主线程的结束判断 | 整份清单 |
| --- | --- | --- | --- |
| 第三次 · [图](study3/cover.flow.json) · [说明](study3/README.txt) · [技能指纹](final.sha256) | 按钮、导入与格式配置，共 3 段 20 行 | 第 18 段 `finish`，累计 152 行 | 32 段 250 行，标记 172 行 |
| 第四次 · [图](study4/cover.flow.json) · [说明](study4/README.txt) · [技能指纹](current.sha256) | 首次结束判断、成功回调与取消监听，共 2 段 21 行 | 第 1 段 `finishOnce`，累计 11 行 | 10 段 97 行，标记 57 行 |

两图都定位到 [avifEncoder.ts 第 45–55 行](https://github.com/Hubujiu/cover-atelier/blob/fc3b12b3a944f45b5a1d19963e29307d95b120fb/src/lib/avifEncoder.ts#L45-L55)。按清单从头展开时，每次只取能放入剩余预算的完整片段。也可以跳过清单，直接按片段 ID 打开。

第三次的 9 个业务节点已能说明两次 58% 和三种结束结果。读码清单却把进度、取消、提示、下载和其他格式放在一起。默认展示结束时还有 29 段待查，仍未出现取消判断。

第四次的 8 个节点继续回答原题。清单单独追问“整图成功和取消，哪种顺序会下载”，前提是取消监听已生效，后续操作正常。首段显示主线程只接受第一个结束事件，第二段解释成功与取消如何共用这个判断。**要确认下载请求，仍需展开后面的编码等待和链接点击。** 主评审认为这比先展示导入和配置更有用，次要分支也保留了可查入口。

两份清单覆盖的问题范围不同，250 行和 97 行不能用于估计同题的阅读量变化。每版仅一次试读，未测量真人理解速度。[正式图](../cover.md)另选了“取消先到时的提示与下载”作为核查题，独立记录。

## 拆分建议

先选一个会改变答案的问题，写明前提。第四次的图可从 `stages` 和 `encodeBranch` 核对两次 58%，从 `modalProps` 和 `cancelButton` 查其他格式能否取消，从 `cancelNotice` 查询界面提示。只有导入或配置会改变答案时，才把它放在首组依据里。

## 复核

在本目录执行 `sha256sum -c follow-up.sha256` 核对六份补充材料。说明原文字节不变，仅改为 `.txt` 后缀。两份技能的目录名依次是 `final` 和 `current`，名称只用来标识试读快照。

把 `REPO` 指向固定提交的工作树，`SKILL` 指向对应技能目录。选择 `study3` 或 `study4`。默认预算查看首批片段，指定 400 行预算可核对全部片段。将预算改成 151 和 152、10 和 11，可复查两次的首次完整显示位置。

```sh
graph=study4/cover.flow.json
python3 -B "$SKILL/scripts/check_graph.py" "$graph" --repo "$REPO"
python3 -B "$SKILL/scripts/context.py" "$graph" --repo "$REPO" --reading
python3 -B "$SKILL/scripts/context.py" "$graph" --repo "$REPO" --reading --lines 400
```

展开行数按 `entries` 中的 `lines` 统计，标记行数按 `highlights` 统计，本次按文件和行号去重后数值均不变。`pending` 是本次预算下仍未展开的片段。
