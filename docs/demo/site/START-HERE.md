# A Living World · 演示包

打开 **index.html** 就是项目首页，三段影片、原理、架构和现状都在里面，不联网也能看。

## 里面有什么

| 文件 | 用途 |
| --- | --- |
| `films/A-Living-World-main.mp4` | 主片：记住一句话 → 自己写第一版 → Jamie 留言 → Mori 改了 → 前后对照 |
| `films/A-Living-World-talent.mp4` | 加演：在“才能”里写活动方案，发到世界，照着 Jamie 的留言写出第 2 版，帖子跟着更新 |
| `films/A-Living-World-full-run.mp4` | 备用完整录屏：没剪辑，中间故意失败一次再重试 |
| `films/*.srt` / `*.vtt` | 中英字幕文件。画面里已经有中英字幕，MP4 里也带两条字幕轨 |
| `films/poster.jpg` | 封面 |
| `docs/ENGINEERING.md` + `docs/architecture.svg` | 工程说明、架构和数据流、两次排障 |
| `docs/PRESENTATION.md` | 展示入口：怎么运行、素材在哪、出问题怎么切换 |
| `docs/TALK-PRODUCT-3MIN.md` | 产品／融资讲稿，约 3 分钟 |
| `docs/TALK-TECH-8MIN.md` | 技术面试讲稿，约 8 分钟 |
| `docs/RUNBOOK.md` | 现场操作手册（要在源码仓库里运行） |
| `docs/VERIFICATION-D1/D2/D3/D4.md` | 验证记录 |
| `screenshots/` | 关键截图；`frames/` 里是每一章的整帧 |
| `manifest.json` | 每段影片的时长、录制时间和录制时的代码版本 |

影片都是 1920×1080，30 fps，H.264。具体时长见 `manifest.json`。

## 怎么用

- **融资交流**：先放主片。没有旁白，你边放边讲，讲稿在 `docs/TALK-PRODUCT-3MIN.md`。时间够再放加演。
- **技术面试**：放主片或现场演示，然后打开 `docs/ENGINEERING.md` 的架构图讲工程点。
- **现场出问题**：放备用完整录屏，说明这是录屏。
- **在手机上看**：点全屏、横过来，画面里的字才看得清。

## 必须说清楚

- 影片是真实应用的录屏，用演示账号在本机跑。模型回复是**固定回复回放**，看不出实时模型写得怎么样。实时模型还没验证。
- “走一步”是演示者手动触发的，平时按设定的间隔自动运行。
- 修改是因为留言放进了上下文，不是训练了模型。
- 产品形态参考了一款已有的 AI 伙伴应用；代码是自己重写的，留言驱动的修改和作品版本是自己设计的。录片时，录制用的浏览器替换了参考应用的品牌字样、隐藏了它的插图；*A Living World* 是工作标题，伙伴形象是本项目新生成的角色。
- 没有用户、留存或收入数据。

## 重新生成

在源码仓库 `reconstruction/independent` 里：

```bash
node tools/film/record.mjs main && node tools/film/record.mjs talent && node tools/film/record.mjs backup
```

```bash
node tools/film/package.mjs
```

打包脚本只会替换它自己生成的文件夹（里面有 `.a-living-world-package`），拒绝源码目录和其他非空目录，打包前会检查包里所有本地链接。
