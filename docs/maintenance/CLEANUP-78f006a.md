# 工作区整理记录

基线：`78f006a`。用户授权删除无用内容、归档低价值历史材料。本轮没有改变产品行为，没有读取或移动正式 `.data`，没有提交或推送。

## 结果

- 移动 39 组、433 个文件，合计 **268,658,419 字节（约 256.2 MiB）**。主要是旧演示制作材料、旧原型、历史验收与截图。归档移动不算释放空间。
- 删除 **12,346,140 字节（约 11.8 MiB）**：一份完全重复视频、四处可再生成的 Python 字节码缓存和一个空缓存目录。
- 修正 12 个已有文本文件的相对引用；旧 QA 复现脚本移入 `archive/qa/` 后，其相对导入同步更新。
- 当前未提交的 `output/m3b2-preview/shots/` 20 张图全部保留，逐文件 SHA-256 校验未变。
- REA 原始证据、当前源码、测试、部署、依赖、角色与场景均保留。原版证据对近似复刻目标价值高，没有按旧文件处理。

## 新入口

| 位置 | 用途 |
| --- | --- |
| 根 `README.md` | 工作区导航 |
| `reconstruction/independent/README.md` | 运行和部署 |
| `reconstruction/independent/ROADMAP.md` | 当前近似还原路线图 |
| `reconstruction/independent/docs/PARITY-REVIEW-78f006a.md` | 当前权威差距矩阵 |
| `reconstruction/independent/docs/acceptance/` | 最新两批实施验收 |
| `reconstruction/independent/docs/archive/` | 历史验收、旧独立版路线图和设计检查 |
| `reconstruction/independent/archive/qa/` | 旧检查截图、旧复现脚本及日志 |
| `reconstruction/independent/output/` | 最新场景、角色选择记录和本轮界面截图 |
| 父目录 `archive/demos/`、`archive/prototypes/` | 旧电影、配音和旧客户端 |
| `reconstruction/evidence/` | 原版证据，保持原位 |

## 删除依据

视频副本：原 `output/demo-day/2026-10-19/investor/source/recording/page@8622333a6385e6a64e9a3392899e5951.webm`，12,265,137 字节。与保留的 `archive/demos/demo-day/2026-10-19/investor/source/capture.webm` SHA-256 完全相同：`521af61086b77e49f79c189913411cba391244e7e2f9878752c3e806aa59b1a8`。相关导出脚本读取保留副本。

缓存删除前确认均有对应源码。不同哈希的配音、WAV、录屏和图片没有因文件名相近或大小相同而删除。

## 追溯与验证

[完整清单](cleanup-78f006a.json)包含每项旧位置、新位置、大小、移动前后哈希、删除原因及保留副本。除相对引用更新的文本外，移动文件的内容哈希一致。

旧报告中的原路径、版本与当时结论保留历史含义；新的开发决定以当前路线图和差距矩阵为准。原始 REA 证据里的路径不批量改写，研究索引提供旧原型的归档映射。

本轮 118 项测试在整理前通过；整理后检查文档引用、归档哈希、旧复现脚本语法与相对导入、活跃应用静态资源和预览素材。未把父目录归档自动放入 Git，也未向旧 `origin` 推送。
