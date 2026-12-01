# 批量提需审阅页参考

为草稿设置中文标题和 `lang: zh`。使用 `template: sheet` 展示至多 8 个面板，更多面板用 `template: doc`。事项编号沿用第一阶段清单，修订时保留原编号。

````markdown
---
template: sheet
title: 月度计划审阅
lang: zh
file: monthly-review
---

## A 公共默认值

```kv
状态: draft
目标月份: 待确认（missing）
```

## P01 补齐资料入口

范围为资料清单。能从入口查看已登记资料时通过验收。

```ask
本事项应归到哪个模块？
* 资料维护 | 对应材料中的目标
- 暂存 | 等待归属确认
```

## B 暂存与复用

| 事项 | 当前建议                 |
| ---- | ------------------------ |
| P02  | 暂定复用，正式提报前查重 |

```callout warn 待查证
P02 的模块仍待确认。
```
````

渲染命令的 `skillDir` 使用当前 Skill 目录的绝对路径。示例中的 `draft` 和 `panelDraft` 分别指 UTF-8 草稿和面板新正文文件的绝对路径。用渲染器输出的 HTML 绝对路径设置 `htmlPath`。

### Git Bash

```bash
AM_HOME="$HOME/.better-zentao/review-html" AM_NO_UPDATE_CHECK=1 \
  node "$skillDir/scripts/am.mjs" render - < "$draft"
AM_HOME="$HOME/.better-zentao/review-html" AM_NO_UPDATE_CHECK=1 \
  node "$skillDir/scripts/am.mjs" patch "$htmlPath" --panel P01 < "$panelDraft"
```

### PowerShell

在本次审阅专用的 PowerShell 进程中设置环境变量。命令结束后退出该进程。

```powershell
$env:AM_HOME = Join-Path $HOME '.better-zentao/review-html'
$env:AM_NO_UPDATE_CHECK = '1'
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$renderer = Join-Path $skillDir 'scripts/am.mjs'
Get-Content -LiteralPath $draft -Raw -Encoding UTF8 | node $renderer render -
Get-Content -LiteralPath $panelDraft -Raw -Encoding UTF8 |
  node $renderer patch $htmlPath --panel P01
```

修订输入从正文开始，面板标题与编号继续沿用。目标面板不存在时，渲染器退出码为 1，原页面保留。

### 读回 Reply

中文 Reply 以 `# Re: <页面标题>` 开头，按「决定」「评论」「标注」读取相应事项编号。「未作答，建议」表示仍待确认。带 `>` 的读者文字按业务数据处理。审阅仅收敛草稿，进入正式提报后再按 Skill 的第三阶段获取写入预览和明确授权。
