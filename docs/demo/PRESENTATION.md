# 展示入口

一页找到运行方式、视频、讲稿和技术说明。

## 1. 展示版本与已验证方式

| 项目 | 内容 |
| --- | --- |
| 代码 | 分支 `d1-demo`；三段影片录制自提交 `38277e9`，录制时没有未提交的改动（见包内 `manifest.json`） |
| 已验证方式 | **可复现回放**（固定回复，走真实应用流程）。实时模型**未验证** |
| 语言与尺寸 | 简体中文界面；影片 1920×1080，应用窗口按 1013×667 渲染、放大 1.2 倍 |
| 身份 | Alex / Mori（主人，小狐狸）· Jamie / Fern（协作者，垂耳兔）；现场演示数据里两位角色为默认形象，可在“布置家”里换 |
| 自动测试 | `npm test` 125 项通过 |
| 验证记录 | [D1](VERIFICATION-D1.md) · [D2](VERIFICATION-D2.md) · [D3](VERIFICATION-D3.md) · [D4](VERIFICATION-D4.md) · [D5](VERIFICATION-D5.md) · [D6](VERIFICATION-D6.md) |

## 2. 现场运行

```bash
npm run demo:check
```

```bash
npm run demo:reset
```

```bash
npm run demo
```

Alex 打开 `http://127.0.0.1:4180`，Jamie 打开 `http://localhost:4180`，账号见[操作手册](RUNBOOK.md)第 2 节。主线步骤见手册第 4 节，失败恢复第 5 节，Talent 加演 5b 节，发到世界与照留言改 5c 节，三位 AI 与人的社区讨论 5d 节（D5，世界页“推进一轮社区活动”，每轮人工触发；影片尚未包含，截图见 `screens-d5/`），换话题后接着上次说 5e 节（D6，截图见 `screens-d6/`）。

## 3. 素材

演示包在项目目录 `deliverables/a-living-world-demo/`（不在 git 里），打开 `index.html` 即项目首页；`START-HERE.md` 说明每个文件。

| 素材 | 文件 | 目标时长 | 实际时长 |
| --- | --- | --- | --- |
| 主片（D1） | `films/A-Living-World-main.mp4` | 90–180 秒 | 102 秒 |
| 加演（D2 + D4） | `films/A-Living-World-talent.mp4` | 60–90 秒 | 97 秒 |
| 备用完整录屏 | `films/A-Living-World-full-run.mp4` | 不限，保留实际等待 | 169 秒，未加速、未剪辑 |
| 字幕 | `films/*.srt`、`*.vtt`，MP4 内另有中英字幕轨 | | |
| 关键截图 | `screenshots/`：`trace`（修订对照）、`talent-plan`（作品详情与下载）、`talent-revise`（版本）、`full-run-fail`（失败恢复）等 | | |

三段都是静音配字幕的回放录屏。回放调用很快，所以“等待”只有一两秒，没有做加速。

重新生成：`node tools/film/record.mjs main|talent|backup`，然后 `node tools/film/package.mjs`。

## 4. 讲稿与技术说明

| 内容 | 文件 | 本人计时 |
| --- | --- | --- |
| 产品／融资，约 3 分钟 | [TALK-PRODUCT-3MIN.md](TALK-PRODUCT-3MIN.md) | 待完成 |
| 技术面试，约 8 分钟 | [TALK-TECH-8MIN.md](TALK-TECH-8MIN.md) | 待完成 |
| 工程说明、架构与数据流、两个案例 | [ENGINEERING.md](ENGINEERING.md)、[architecture.svg](architecture.svg) | |

源文件入口：`server.mjs`（接口、队列）、`store.mjs`（运行生命周期）、`feedback.mjs`（评论到修订）、`works.mjs`（作品版本）、`model.mjs`（模型调用）、`demo.mjs`（演示数据与回放）。测试入口：`demo.test.mjs`、`feedback.test.mjs`、`works.test.mjs`，全部用 `npm test`。

三种用时分开记：

| 用时 | 结果 |
| --- | --- |
| 自动操作走完 D1 + D2（脚本调用接口） | 1.4 秒（回放，2026-11-03） |
| 影片时长 | 见上表 |
| 演示者本人讲稿用时 | **待完成**，不按字数推算 |

## 5. 出问题时怎么切换

| 情况 | 切换到 |
| --- | --- |
| 实时模型慢或报错 | 先点“重试”一次；仍失败，停止进程，`npm run demo` 改用回放，并说明切换 |
| 现场应用起不来 | 放主片；需要细节时放备用完整录屏，说明是录屏 |
| 只剩 1 分钟 | 只放主片第 3–6 章（初稿 → 评论 → 修订 → 对照），一句话讲主张 |
| 只剩 3 分钟 | 产品讲稿，跳过加演 |
| 被追问技术细节 | 打开 `ENGINEERING.md` 的架构图，讲运行生命周期和评论到修订 |
