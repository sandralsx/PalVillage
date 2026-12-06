# phase8 语义差异报告：原版客户端 vs 独立版

日期：2026-10-18。只读评估。对照来源：`reconstruction/evidence/phase8/README.md`（原版 iLands 1.1.5/build206 离线解码结果）与独立版 `store.mjs`、`server.mjs`、`client/app.js`。本报告没有修改实现代码，没有打开 `.data/`，没有重启 4178 服务，也没有操作原 App 或原平台。

## 先看结论

| # | 原版语义 | 独立版现状 | 差距 |
| --- | --- | --- | --- |
| 1 | 命令结果 404 时，从 acceptedAt 起满 14 天记 `command_result_expired` | 没有"按命令查结果"的接口，也没有过期概念；结果只能从 `state.runs` 读，而它只取最近 100 条 | 大：缺接口，缺过期状态 |
| 2 | pending 发送记录存进 AsyncStorage，按身份+agent 隔离，加载时校验字段 | 不做本地持久化，未完成的发送只存在内存变量 `messageAttempt` 里 | 大：功能没有 |
| 3 | 重载后用原 clientRequestId 自动重发，服务端要按 clientRequestId 幂等 | 服务端已经按 `(user_id, client_request_id)` 做了幂等；客户端不会自动重发 | 服务端基本到位，客户端没有；幂等回执的 `status` 有问题 |
| 4 | 重连只把 connectionEpoch 加一，并对 Home 做全量 sync，不重放事件 | SSE 每次连接都推一份完整 state；同时 4 秒轮询兜底；没有 epoch | 效果相当，甚至更强；只缺 epoch 这个可观测的计数 |

服务端的幂等（第 3 项）是其他几项的基础，已经基本具备。真正缺的是客户端的本地持久化和自动重发，以及能按命令查询结果、带过期语义的接口。

---

## 1. 404 / 结果过期（14 天，1209600000 ms）

**原版**：客户端在轮询中按轮转查命令结果。查询返回 404（wrapper 转成 null）时：acceptedAt 无法解析就继续等，不会过期；`Date.now() - acceptedAt < 14天` 也继续等；超过 14 天就以 `command_result_expired` 进入终态，如果能在当前列表里找到对应消息，就带上 `details.messageId`。计时用设备时钟，不是服务器 TTL。

**独立版现状**
- 没有按 commandHash 或 clientRequestId 查询单条命令结果的路由。`server.mjs` 只有 `POST /api/messages`（返回 202 回执）、`POST /api/retry`、`GET /api/state`、`GET /api/events`，其他路径一律 `404 not_found`（`server.mjs:464`）。
- 结果状态的唯一来源是 `state.runs`（`store.mjs:665-677`），它是 `ORDER BY created_at DESC LIMIT 100`。超过 100 条之后，较早的 run 会从 state 里消失，但数据库里还在。
- runs 的 status 只有 `accepted / running / completed / failed`。没有过期状态，也没有任何基于时间的清理。
- 客户端（`app.js:82-86` 的 `busy()`、`app.js:627` 的 `chat()`）只看 `state.runs` 的状态，不维护命令级别的 pending，也就不存在"404 后再等"这一步。
- 进程重启时，所有 `accepted/running` 的 run 都会被直接标成 failed，错误信息是"The server restarted…"（`store.mjs:148-157`）。这是独立版自己的终态路径，原版里没有对应物。

**差异**
- 原版用"404 + 客户端 14 天"来判定过期；独立版没有 404 这个信号，而 run 被挤出 LIMIT 100 时，客户端会悄悄看不到它，不会给出明确的终态。
- 独立版没有 `command_result_expired` 这个错误码。

**建议改法**
1. 新增只读路由 `GET /api/commands/:clientRequestId`（或用 commandHash），返回 `{status, commandHash, acceptedAt, canonicalMessageId?, error?}`；按 `user_id` 限定范围，查不到就返回 404。返回体里应带 `acceptedAt`（也就是 `runs.created_at`），这样客户端可以按原版逻辑计时。
2. 客户端对每条本地 pending 做轮询（见第 2 项）：404 时按原版规则处理——acceptedAt 无法解析就继续等，未满 14 天也继续等，超过 14 天就把本地记录标成 `terminalErrorCode='command_result_expired'`，并在 UI 上显示为失败、可重试。
3. 常量 `1209600000` 要原样保留，计时以客户端时钟为准，与原版一致。另外建议服务端在响应里带上 `serverNow`，用于诊断时钟偏差，但不参与判定。

**风险**
- 依赖设备时钟：用户改系统时间会导致提前或推迟过期（原版也有同样问题，属于有意对齐）。
- 独立版的 runs 不会被删，所以正常情况下 404 只会出现在"服务端从未收到"的时候，比如 POST 在网络层丢了。这时客户端应当先用原 clientRequestId 重发（第 3 项），不该干等 14 天。否则会出现"消息挂 14 天才显示失败"的糟糕体验。建议的判定顺序：如果本地记录还没有 commandHash（从没拿到 202），就重发；如果已经有 commandHash 但查询 404，才按 14 天规则处理。这和原版"已 accepted 才轮询，未 accepted 就重发"是一致的。
- 新路由必须严格按 `user_id` 隔离（`runs` 上已有 `UNIQUE(user_id, client_request_id)`），否则可能被拿来探测别人的请求 ID。
- 不要拿 `LIMIT 100` 来实现过期，否则会和"真正过期"混为一谈。

---

## 2. pending 发送持久化

**原版**：key 格式为 `chat-pending-send:v1:<encodeURIComponent(identity)>:<agentId>:<clientRequestId>`，只有 identity 部分做编码。每次写入都整条覆盖。加载时先列出所有 key，按 `身份+agent` 前缀过滤，逐条 JSON.parse，再做严格校验：把 key 重新算一遍，必须与存储的 key 一致；`message.id === "msg-"+clientRequestId`；direction 必须是 `to_agent`；commandHash 要么是 null，要么匹配 `^[0-9a-f]{64}$`；等等。不合规的记录只跳过、不删除。只有终态处理时才会删除记录，登出时不批量清理（未完全排除）。

**独立版现状**
- 客户端只有一个内存变量 `messageAttempt = {text, clientRequestId}`（`app.js:48`、`app.js:1092-1100`）。用户重新提交同样的文字时，会复用同一个 clientRequestId（手动重发是幂等的）；POST 成功后变量被清空。刷新页面、关闭标签页或者跨设备，这条记录都会丢。
- 发出前不显示乐观消息：用户消息只在服务端 `acceptMessage` 之后才写进 `state.messages`（`store.mjs:1165-1172`，消息 id 是 `randomUUID()`，与 clientRequestId 无关）。
- `localStorage` 只在 `invite.js` 里用来保存邀请码（`app.js:501/1042/1176`）。
- 独立版每个用户只有一个 agent（`state.profile.agentId`），身份是 `session.user.id`。

**差异**
- 完全没有 pending 持久化。只要页面在 POST 往返途中被刷新，用户就不知道这条消息是否送达；如果没送达，文字也就丢了。
- 消息 id 和 clientRequestId 没有对应关系，拿不到原版那条"`msg-`+clientRequestId"的校验锚点。

**建议改法**
1. 在 `client/` 下新增一个小模块（例如 `pending-send.js`，写法参照 `invite.js` 的纯函数风格，方便单测），包含：
   - `key(identity, agentId, crid)`，严格按原版格式 `chat-pending-send:v1:${encodeURIComponent(identity)}:${agentId}:${crid}`；
   - `save(record)`，整条 `setItem`，用 try/catch 包住；
   - `load(identity, agentId)`，遍历 `localStorage`，按前缀过滤，parse 后校验；校验规则照搬原版，其中 `direction` 用 `to_agent`、`read` 用布尔；不合规的记录跳过，不删除；最后按 `message.createdAt.localeCompare` 排序；
   - `remove(identity, agentId, crid)`，只在终态（completed / failed 且用户放弃 / expired 且确认）时调用。
2. 记录结构：`{clientRequestId, message:{id:"msg-"+crid, clientRequestId, direction:"to_agent", body, createdAt, messageType:"text", read:true, replyToMessageId:null}, acceptedAt, commandHash, canonicalMessageId, terminalErrorCode}`。
3. 写入时机：在 `fetch` 之前先写入，确保 POST 发出前记录已经落盘；拿到 202 后补写 `commandHash/acceptedAt`；在 state 里看到对应 run 变成 completed 后再删除。
4. 加载的前置条件参照原版的"已认证+identity 存在"：在 `boot()` 拿到 `state` 之后、`listen()` 之前加载；身份不一致时不加载。
5. 可选：服务端 `acceptMessage` 写入用户消息时，把 `clientRequestId` 也存进消息对象，并在 state 里返回，方便客户端合并去重（对应原版的 `mergeConversationMessages`，按 id 或 clientRequestId 排除重复）。这一步要改 `store.mjs`，涉及已有正式数据的 `state_json`；旧消息没有这个字段，读取逻辑必须兼容缺失。

**风险**
- **隐私**：localStorage 是明文，并且按浏览器 origin 共享。同一台设备换账号时，旧账号未完成的消息文字会留在本地（原版同样不清理，但原版是移动端沙箱）。建议偏离原版：登出时清掉当前 identity 前缀下的记录，或者至少在 `stopUpdates()` 时不加载其他 identity 的记录。这一点需要用户决定是否严格对齐原版。
- identity 用的是服务端的 user id，这是固定值。不要用 username，否则改名后记录会失效。
- localStorage 可能因为配额、隐私模式或被禁用而抛错，所有读写都要包 try/catch，失败时退回现在的内存行为。
- 多个标签页同时打开时，两边都会加载并重发同一批记录。服务端幂等能保证不重复创建 run，但 UI 可能闪一下。可以用 `storage` 事件或 BroadcastChannel 协调，这是后续优化。
- 模块校验规则要写单测，覆盖篡改 key、跨 identity、非法 commandHash 等情况，对应原版的 key 重算校验。

---

## 3. 重载后用原 clientRequestId 自动重发 / 服务端幂等

**原版**：加载完成后，没有 commandHash 且没有 terminalErrorCode 的记录，会注册到 `useResumableSendQueue` 并立即执行，用原 clientRequestId 重新调用 sendMessage。已经 accepted（有 commandHash）的记录不重发，只做结果轮询。队列在内存里，进入后台时标记 resumeRequested，回到 active 时再跑。原版服务端是否真的幂等，仍然未知。

**独立版现状（服务端，已基本具备）**
- `acceptMessage`（`store.mjs:1129-1192`）在同一个事务里按 `(user_id, client_request_id)` 查找已有 run：
  - 找到且 `input_hash` 相同时，返回原回执，`fresh:false`，`server.mjs:412` 据此不再 enqueue；
  - 找到但内容不同时，返回 `409 idempotency_conflict`；
  - 找不到时才检查配额（`allowance`）并插入新 run。查重放在配额检查之前，所以重发不会因为配额满了而被拒，这一点做得对。
- 数据库约束 `UNIQUE(user_id, client_request_id)`（`store.mjs:144`）兜底防并发重复。
- clientRequestId 必须匹配 `^[A-Za-z0-9_.:-]{8,128}$`；`crypto.randomUUID()` 符合要求。
- 已有测试覆盖幂等：`backend.test.mjs:241`、`integration.test.mjs:100`。

**独立版现状（客户端，没有）**
- 没有自动重发。`messageAttempt` 只在用户手动再点一次"发送"、且文字完全相同时才复用 ID。
- 没有 AppState / visibility 的恢复逻辑（轮询在 `document.visibilityState==='hidden'` 时会跳过，但这和重发无关）。

**差异 / 发现的问题**
1. **幂等回执的 status 写死了**：`receipt()`（`store.mjs:1121-1127`）总是返回 `status:"accepted"`。如果重发时原 run 已经是 `failed`（比如服务重启后被批量标成失败，`store.mjs:148-157`）或者已经 `completed`，客户端仍会收到 "accepted"。按原版的状态机，客户端会把它当作已接受并开始轮询，最后要靠 state 里的 run 状态才能纠正。建议回执返回 run 的真实 `status`，或者至少带上 `runStatus`。
2. **服务重启叠加重发的场景**：run 已被标成 failed，客户端用原 ID 重发，只拿到旧回执，不会重新执行。原版语义是"重发等于问一下服务端是否已收到"，所以这在语义上没错，但 UI 必须把它显示成失败、可重试（走现有的 `POST /api/retry`），不能显示成发送中。
3. 回执里没有 `acceptedAt`（对应 `runs.created_at`），而第 1 项的 14 天计时需要它。
4. `POST /api/dm-conversations/:id/messages`（`store.mjs:748-758`）**没有 clientRequestId**，自动重发会产生重复的 DM。目前 phase8 追的是 agent 聊天，DM 不在范围内，但如果以后要把同样的重发机制推广到 DM，必须先补上幂等。

**建议改法**
1. 服务端（改动小）：`receipt(run)` 返回 `{status: run.status, clientRequestId, commandHash, runId, acceptedAt: run.created_at}`。HTTP 码保持 202；或者在 `fresh:false` 时用 200，以便区分。需要同步更新 `backend.test.mjs` 里断言 `status:"accepted"` 的用例。
2. 客户端：`boot()` 加载 pending 之后，对每条"没有 commandHash 且没有 terminalErrorCode"的记录，按 createdAt 顺序**串行**用原 `{text, clientRequestId}` 去 POST `/api/messages`：
   - 202 时写入 commandHash/acceptedAt，交给第 1 项的轮询；
   - 409 `idempotency_conflict` 时记为终态失败（说明本地记录被篡改，或者 ID 冲突）；
   - 429 `daily_model_limit` 或 409 `model_not_configured` 时记为终态失败，并保留文字供用户重试；
   - 网络错误或 5xx 时保留记录，下次 `visibilitychange→visible` 或 `online` 事件时再试（对应原版 AppState active 后的恢复）。
3. 必须串行执行：`startRun` 依赖 `rowid` 顺序拼接对话上下文（`store.mjs:1231-1243`），并发重发可能打乱多条消息的先后。

**风险**
- 自动重发会消耗用户的模型调用配额（每条新 run 都会调用一次模型），而且是在页面打开时"不知不觉"发生。建议首版只在 POST 往返中断（没拿到 202）的情况下重发，并在 UI 显示"正在重新发送"。
- 测试里的固定 ID（如 `message-request-001`）不受影响；但如果改了回执的 `status` 字段，现有断言需要同步调整。
- 修改 `receipt()` 不影响正式数据的结构（只读 `runs` 已有的列），不需要迁移。

---

## 4. 重连：connectionEpoch + Home 全量 sync，无事件重放

**原版**：socket.io 设置 `reconnection:true`、`reconnectionAttempts:10`、`delay 1s→30s`、`jitter 0.5`；auth 里只有 token，**没有游标**。首次连接时 epoch 不变，之后每次重连 `connectionEpoch+1`。唯一的消费方是 `useHomeSceneSocketRefresh`：epoch 或 invalidationSeq 变化时执行 `sync()`，也就是全量刷新，失败时静默。聊天 socket 重连后会重新 `join_session`。断线期间错过的事件不会重放。

**独立版现状**
- 传输方式是 SSE（`server.mjs:436-462`），也可以通过 `STATE_TRANSPORT=poll` 改为纯轮询。**每次建立 SSE 连接，服务端都会先推一份完整 `state`**（`server.mjs:449-451`），之后每次 `broadcast` 也推完整 state。所以重连本身就等于一次全量 sync，而且覆盖全部页面，不只是 Home。
- 浏览器的 EventSource 会自动重连，间隔由浏览器决定，服务端没有发 `retry:` 字段，也不限制次数。
- 客户端（`app.js:147-169`）的 `onopen`/`onerror` 只切换 `connected` 和 `eventsOpen`。SSE 断开时，4 秒一次的 `/api/state` 轮询会接管；页面隐藏时轮询暂停。
- `accept()`（`app.js:121-140`）用 `_snapshot.{serverId, sequence}` 丢弃乱序的旧快照，并把服务重启前的旧 serverId 拉黑，防止重启后被旧数据回滚。原版没有对应机制，这是独立版额外的保护。
- 没有 connectionEpoch，也没有 `hasConnectedOnce` 之分。

**差异**
- 结论一致：两边都"不重放事件，只靠全量状态恢复"。独立版因为每次连接都推全量，所以覆盖面更广。
- 没有可观测的 epoch 计数：无法区分首次连接和重连，也无法在重连时触发额外的局部刷新（比如以后某个页面不再走全量 state 时）。
- 原版重连有次数上限和 `reconnect_failed` 回调；独立版的 SSE 会一直重试，靠轮询兜底，没有"放弃"状态。

**建议改法**
1. 目前**不需要**改协议。如果想要语义对齐，只在客户端加一个 `connectionEpoch` 状态：`onopen` 时如果之前连上过、且当前处于断开状态，就加一，规则与原版 f53005 相同。将来某个视图（例如 DM 会话、分页列表）改成按需加载、不再随 state 全量下发时，再用 epoch 触发局部刷新。
2. 不要引入事件重放或 last-event-id 游标，否则会偏离原版语义，也会增加服务端状态。
3. 可以在 `GET /api/events` 首包写 `retry: 1000`，配合客户端的退避来对齐原版的 1s 起步；上限 30s 和抖动需要客户端自己实现（原生 EventSource 不支持退避上限）。优先级低。

**风险**
- 每次广播都推完整 state，数据量随用户数和帖子数增长（`broadcast()` 无参调用会推给所有在线用户）。这是性能问题，不是语义问题，和本次对照无关，但如果以后为了省流量改成增量推送，就必须同时补上 epoch 和全量 sync，否则断线期间的变化会丢。
- 如果改成手写 EventSource 重连逻辑，要注意和现有的 4 秒轮询互斥（`eventsOpen` 标志），避免重复请求。

---

## 建议的实施顺序

1. **`receipt()` 返回真实 status 和 acceptedAt**：只改 `store.mjs`，不需要数据迁移，并同步更新测试。
2. **新增 `GET /api/commands/:clientRequestId`**：只读，按 user_id 隔离。
3. **客户端 `pending-send.js` 模块及单测**：key、校验、保存、加载、删除。
4. **在 `boot()` 和提交流程里接入**：先写后发、串行自动重发、结果轮询、14 天过期。
5. 可选：客户端 `connectionEpoch`、SSE `retry:`、消息对象记录 clientRequestId。

每一步都应该在临时数据目录里跑完整测试，不要碰 `.data/` 下的正式数据。部署到 4178 需要用户单独确认。

## 本报告未验证的内容

- 没有运行任何测试，也没有启动服务；行号基于 2026-10-18 当时的文件。
- 原版服务端是否幂等、何时真正丢弃命令、join 时是否补发，phase8 本身也未知。上面的建议以客户端可观测的语义为准。
