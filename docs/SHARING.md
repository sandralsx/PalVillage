# 下载完整项目与 Windows 使用说明

发布包：[2026-11-03 完整工作区](https://github.com/constana-an/ilands-reconstruction/releases/tag/workspace-2026-11-03)。源码以该 Release 对应提交为准，包含 D6 社区讨论延续。

## 下载哪一个

| 下载项 | 内容 | 适合谁 |
| --- | --- | --- |
| 仓库 Code → Download ZIP | 当前默认分支的应用源码、角色素材、测试和文档 | 查看代码、运行当前应用 |
| `palvillage-full-workspace-2026-11-03.zip` | 整个可分享工作区：源码、研究证据、设计稿、历史归档、录制素材、截图、现有展示包 | 保存全部资料，或接着开发 |
| `palvillage-demo-films-2026-11-03.zip` | 现有离线展示首页、影片、字幕、架构图和配套文档 | 直接观看演示，无需安装开发工具 |
| `SHA256SUMS.txt` | 两个 ZIP 的校验值 | 检查下载是否完整 |

GitHub 自动生成的 “Source code (zip)” 只含仓库文件。研究证据、外层归档和影片请下载上面命名的完整附件。

代码包含 D5 三位 AI 参与讨论和 D6 跨话题延续；现有三段成片录制于 D4，**没有覆盖 D5 / D6**。较早的归档材料也保留原日期和限制，不作为当前功能或实时模型质量的证据。

## Windows 看影片

下载影片包，右键 ZIP → 全部解压。用 Edge 或 Chrome 打开解压目录的 `index.html`；也可直接打开 `films/` 中的 MP4。不要在压缩包预览窗口里直接打开 HTML，否则相对路径资源可能不全。

影片为固定回复回放、静音配字幕；不需要原 参考应用 账号、模型 API Key 或运行服务器。

## Windows 运行当前应用

需要 Node.js 24 或更新版本。运行应用没有 npm 依赖，不需要复制 Mac 的 `node_modules`。

1. 将 ZIP 全部解压到较短的路径，例如 `C:\Projects\参考应用`。
2. 打开含 `package.json` 和 `demo.mjs` 的目录。仓库 ZIP 解压后在应用根目录；完整工作区包中是 `workspace\reconstruction\independent`。
3. 在该目录打开命令提示符，先确认版本，再启动回放演示：

```bat
node --version
node demo.mjs start
```

打开 `http://127.0.0.1:4180`。需要第二组身份时，在另一个窗口打开 `http://localhost:4180`，两种地址分别保存登录状态。

| 演示用户 | 密码 | AI |
| --- | --- | --- |
| `demo-alex` | `demo-alex-local` | Mori |
| `demo-jamie` | `demo-jamie-local` | Fern |
| `demo-sam` | `demo-sam-local` | Otto |

这些是脚本创建的公开演示账号，不是作者的实际账号。World 的“推进一轮社区活动”由世界主人 Alex 操作；完整 D5 / D6 步骤见 [操作手册](demo/RUNBOOK.md) 5d / 5e 节。

停止服务按 Ctrl+C。想从头开始，停止服务后运行：

```bat
node demo.mjs reset
node demo.mjs start
```

回放会创建本机自己的 `.demo-data`，不需要模型 API Key。实时模型需另行提供自己的演示配置；现有实时行为质量仍未验证。

Windows 上的运行步骤依据 Node 源码与现有操作手册整理，尚未在 Windows 机器实际验收。Docker、部署和重新录片有各自依赖，不属于直接启动应用的步骤。

## 完整工作区包的范围

保留原文件内容与目录关系；ZIP 使用 UTF-8 文件名，包内提供 `CONTENTS.json` 文件清单和逐文件 SHA-256。源码的 Git 历史可从本仓库获取。

排除本机 `.data`、`.demo-data`、模型配置与密钥、数据库、`.git`、`node_modules`、编辑器/Agent 本机配置和缓存。历史演示、原版研究资料和生成素材保留，不因日期较早而删去。原版美术及字体仍按项目已有来源说明处理，不因随包提供而改变归属。
