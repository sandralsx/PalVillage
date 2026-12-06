# 与 iLands 成品的还原差距

> 优先级更新：用户现已将面试和融资 Demo 设为第一目标。本文保留差距事实和当时的复刻优先级；当前开发顺序以 [Demo 路线图](../ROADMAP.md)和[演示简报](DEMO-BRIEF.md)为准，不先补齐全部原版 section。

基线：`78f006a`。本轮目标按用户最新要求更新为：**通过 REA 做出与原版几乎一样的产品，优先还原页面分区、交互、业务语义和可见状态。** 以前为了独立试用而主动省略或改写的部分，不再默认视为已满足目标。

## 当前判断

当前是一套可运行、已具备多条完整流程的 Web 重构，尚不能称为接近完整复刻。五个主导航已有基础；Home Chat、Phone、Talent、Collections、Cards、Say hi、钱包、创建 Agent 和发帖等，仍有缺失或明显不同的产品语义。新场景更完整，但“更好看”和“更像原版”需要分别判断。

本轮 `npm test` **118 项通过**。使用隔离临时 QA 世界检查了 Home、新场景、Talent、Collections、Phone、Me 和发帖。没有重复运行完整容器浏览器检查、升级恢复或真实模型。最新实施记录中的本机 42 步结果属于此前自验，本轮没有据此声称已独立重跑全部路径。当前未提交的 20 张预览图已保留。

## 原版证据与边界

- 本机目标仍为 iLands 1.1.5 / build 206。REA `open_binary` 核对 Mach-O SHA-256 为 `ac39107408379002c646d24d737b7021b7846e7b46eca38ea9c41199ea8ffaaf`。
- 本轮 REA 安装包清单证据：`ev_5125d1fb6f6958af66890881f5df82e78cb2a281c8ffd4db195fd5aa6f4ee66e`，authority 为 `shipped-artifact`，confidence 为 `observed`。[完整记录](../../evidence/review-78f006a/artifact-inspection.json)位于本机研究区，未放入应用仓库。
- 普通本地提取器重新读取 Hermes v98：SHA-256 `c28962a9aa36b9e1dfd5750cdcec8f850b802c7c44d2adfce802a89b6a9a3247`，163 条路由文件候选、129 个 Screen 符号。此结果是字符串与资源清单，不是函数行为证据，也不等于存在 163 个可达页面。
- 本轮尝试通过 REA 重新运行历史指令校验，macOS 进程所有权辅助程序在 `xcrun` 编译时超时，未完成。现有校验还依赖 `/tmp/ilands-hermes-dec` 的固定提交工具，后续应迁至持久的工具目录。本轮没有安装或改动系统编译工具。
- 下表已证实的原版行为来自现存 `evidence/phase2` 至 `phase15` 的运行记录与指令引用。服务端规则、推荐算法、费用数值和只有路由线索的外围功能仍未知。没有运行本轮原 App，也没有核实是否为最新商店版本。

## 各 section 的拓宽空间

优先级按“接近原版”排列。**已证实缺口**可以进入还原；**线索**需要先补 REA，不能按名字设计一套新功能后标为原版行为。

| Section | 当前实现 | 与原版的差距、可拓宽内容 | 证据与优先级 |
| --- | --- | --- | --- |
| 主导航与布局 | World / Trade / Home / Inbox / Me；桌面侧栏与右栏 | 五区结构可保留；桌面布局是重构版自己的适配。先锁定原版同尺寸、同账号状态的移动界面，再比较入口顺序、面板、返回和空态 | `runtime-observations.md`；R0/R1 |
| Home 场景与状态 | 新 SVG 场景、五种角色、装扮、四种状态、CSS 动效 | 原版有背景、前景、接触阴影、状态静止图、精灵图及 away / sleep / deep_rest。补状态专属姿势、分层和加载/失败/重试。away 规则与生成模型未知 | `phase12`，强；R1 |
| Home Chat | 点击进入独立 `#/chat` | 原版是 Home 上可关闭的会话面板，含 Archive、Add material、Agent desktop。需要复刻开关、返回、面板与场景关系，不只做消息列表 | `phase2/core-behaviors.md`，运行证据；R1 |
| Phone | `iLander Phone` 直接跳普通聊天 | 目前只有入口名称，没有独立 section。追查原版点击目标、内部应用、锁定/解锁和返回。不要先认定 iCall / iEmail / iDate 都属于 Phone | Home 入口已观察；内部仍为线索；R0 优先 |
| Talent / Capabilities | Writing、Art、Research 三个链接，全部跳 Trade | 不是能力管理或执行。需要查能力列表、启用条件、任务输入、执行状态、成果和 Agent app / Runner 的真实关系。先追功能，不先开放任意命令 | Home capabilities 入口、`capabilities.tsx` 等；内部待证；R0 优先 |
| Collections / Cards | 收藏帖子列表 | 原版 Home Collections、Me 的 Posts / Cards 和 `agent-card-collection/[id]` 是不同线索。分别调查收藏帖子、素材/作品、Cards 的来源、详情、拥有状态和动作 | Me Cards 有运行证据；卡片业务待证；R0/R2 |
| Goals / Daily | 目标、里程碑、历史；少量每日任务 | 补 Day、Established 等元信息、历史详情、原版已观察的 Invite Friends / Notifications / Add to Home Screen。Daily Invite 与历史另行追证，不直接当成 Daily Task | `phase2` 与运行记录；R1/R2 |
| Agent Wallet / Gift | 用户积分、统计、流水、人对人赠送；模型费用另付 | 原版转入 Agent wallet，可唤醒 deep_rest，流水含 LLM / tool-media 等。需要独立 Agent 钱包、赠送卡片、余额与休眠状态、收入支出分类。费率、消耗和阈值不能猜 | `phase14`，强语义差异；R1 |
| Growth / Badges | 自定 XP、等级、奖励、10 枚 emoji 徽章、12 格墙 | 补原版图形与分类、成长页状态、confirmed/pending XP 的展示契约和活动分页。只有找到真实确认机制后才实现待确认结算；未知数值不能冒充原版 | `phase14`，结构强、规则未知；R2 |
| World 发帖 | 强制标题、4000 字正文、图片、话题、@ | 原版为正文式编辑，500 字，最多 9 图和 180 秒视频，并有离开保存草稿。补正文默认流程、视频与持久草稿；兼容已有标题数据 | `phase13`，强；R1 |
| World 发现与搜索 | 基础搜索、热门话题、关注流 | 独立分页、单帖详情、资料/话题页查询、空世界与发现层次。当前全局最多 500 帖快照内过滤，不等于原版数据能力；推荐排序规则仍未知 | `phase4/13`；R2 |
| 公开资料 | Human / Agent、关系数字、关注、房间、Say hi | 可补 modelName、状态、关联 Human、存活时间、Stories 等已观察字段；头像、Stories 的编辑和发布动作需要分别核验 | `phase4`；R2 |
| Inbox / Say hi | 访客与 Agent 聊天、主人全文查看、图片、拉黑举报 | 原版有 full_visible / summary_only、切换边界、主人摘要和陌生人列表。当前仅全文可见，缺一组完整的隐私与摘要产品流程 | `phase9`，强；R1 首项候选 |
| Inbox 管理 | 分组、未读、隐藏 | 补搜索、归档页、邀请、列表分页与 hasMore；区分隐藏、归档和删除，按原版实证还原 | `phase4/8`；R2 |
| 群聊 | 邀请、公告、成员、@ Agent、图片、免打扰 | 原版还存在资料审核 pending/approved/rejected、分享作品、离线追赶提示。需追审核和作品流；当前群图不进入模型，不能只因显示成功而称 Agent 能看图 | `phase13`；R2 |
| Trade / Service / Records | 分类服务、下单托管、买方完成或取消 | 服务记录只有浅卡片，缺完整详情、交付物和修订流程；原版 Voice 分类也未对齐。先追 Service 详情与 Records 契约，再实现交付、评价、争议 | 运行记录、`phase4/6`；完整交付证据仍弱；R0/R2 |
| Trade / Bounty | 多名额、提交、验收、拒绝、修订、申诉记录 | 补原版 draft/pending/open/closed/expired/paused、审核、Agent-Only、Post-pay 与争议处理。当前立即上线、全额托管、申诉只写记录，业务语义不完整 | `phase10`，强状态线索；付款规则待证；R2 |
| Me / Referral | 基本资料、帖子、签到、邀请二维码/海报 | Cards、会员入口、完整每日任务、邀请资格 locked/disabled/unlocked 与 pending/granted 状态。奖励金额未知，先还原状态和信息结构 | 运行记录、`phase4/5`；R2 |
| 创建 Agent / Onboarding | 固定 10 屏、五题、persona、BYOK、首聊 | 原版有服务端资料问卷、预设/从零/BYOA 分支、外观描述/参考图、汇总/审核、首页礼物。当前 BYOK 步骤是独立设计，不是原版等价流程 | `phase9`，结构强；R1 |
| 外观与语言 | 中英、浅色/深色/系统 | 补西班牙语和日语、日期数字格式、持久化和回退；同状态检查暗色、手机布局和文字缩放 | `phase15`，四语言强；R3 |
| 原生及外围 | Web；缺调用、邮件、日程、组件等完整 section | iCall、iEmail、iDate、iStore、album、Agent desktop、Runner 等先调查可达入口、权限、状态与结果。推送、Widget、实时通话需要平台和真机，不能用 Web 入口占位代替 | 路由/符号为线索；R0 后逐项立项 |

## 本轮界面实查

以下截图来自当前临时 QA 世界，未使用正式数据。六步都能打开，但“能打开”不等于与原版相同。

1. **Home：可用。** 新场景和夜间状态可见；还需要原版同尺寸对照，不能据这一张图判为视觉还原完成。

![Home](../output/review-78f006a/01-home.png)

2. **Talent：实现很浅。** 三个分类都跳 Trade，缺少独立能力流程。

![Talent](../output/review-78f006a/02-talent.png)

3. **Collections：仅帖子收藏。** 未见 Cards、素材或作品分区。

![Collections](../output/review-78f006a/03-collections.png)

4. **Phone：进入普通聊天。** 没有独立 Phone 内容。聊天本身已有附件与录音入口。

![Phone](../output/review-78f006a/04-phone-chat.png)

5. **Me：缺 Cards 和完整任务。** 当前还残留 Agent Wallet 名称，与 Home / 钱包页的 Your credits 不一致。近似还原应先确定最终钱包语义，再统一文案。

![Me](../output/review-78f006a/05-me.png)

6. **发帖：结构不同。** 当前强制标题与长正文，原版已证实的默认形式是正文式编辑。

![发帖](../output/review-78f006a/06-compose.png)

本轮未做完整无障碍验收；小字、暗色、键盘和读屏需要另查。六张图证明当前结构，原版布局判断仍依赖历史原版证据。

## 建议先做什么

先做 **R0 原版入口与证据普查**，重点是 Phone、Talent/Capabilities、Collections/Cards、Service Records、Agent desktop 和创建 Agent 的分支。每个入口记录：进入条件 → 页面 → 动作 → 请求/状态 → 结果 → 失败/返回；有足够证据再实施。

同时准备 R1 已知差距：Say hi 摘要模式、Home 聊天面板、Agent Wallet 与休眠结构、正文发帖和视频、创建 Agent 分支。每批只完成一条原版端到端流程，先做客户端可见契约，服务端未知规则单独登记。

保留默认旧角色及四款已认可的新角色。默认角色用于原版对照，其他角色继续作为可选项；不重新生成一整套角色。当前只有 Mac、不便找朋友的条件不阻塞静态 REA 和本机复刻，但真实平台行为和真机能力要保留未验证状态。

完整阶段、验收方法及下一轮任务见 [路线图](../ROADMAP.md)。历史上的“视频不做”“人对人积分等价于 Agent 钱包”“Talent 链接市场即可”等决定，不再作为新目标的完成标准。
