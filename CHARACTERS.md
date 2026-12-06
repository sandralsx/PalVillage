# 可选角色

2026-11-02：用户选中了四宫格中的全部四个设计。四张独立透明底 PNG 已接入角色选择，原角色继续保留为默认选项。

入口：Home Decor（布置家）→ Character（角色）。选择时立即预览，取消不保存，点击保存房间后保存到当前账号。选择也用于聊天头像、公开资料、访客房间、群聊及邀请海报。

| ID | 角色 | 素材 |
| --- | --- | --- |
| original | 经典伙伴 | `client/assets/agent-avatar.png` |
| fox | 小狐狸 | `client/assets/characters/fox.png` |
| rabbit | 垂耳兔 | `client/assets/characters/rabbit.png` |
| red-panda | 小熊猫 | `client/assets/characters/red-panda.png` |
| otter | 小水獭 | `client/assets/characters/otter.png` |

旧账号没有角色字段时继续显示原角色。新选择存入现有 `home.character`，不需要数据库结构迁移；后端只接受角色清单中的 ID。

验证：105 项测试通过；最终容器浏览器检查通过，覆盖四个角色的预览、取消、保存、刷新、访客房间、头像一致性、账号隔离及小屏布局。测试使用临时数据，没有重启正式服务。

## 素材来源与生成提示词

四张新素材使用内置 `image_gen` 生成，`transparent_background: true`，没有使用 CLI 或用户 API key。输入是本轮用户选中的四宫格角色图，分别保留其中一个角色并生成独立素材。原角色图片未修改。

共用提示词模板（`CHARACTER` 依次替换为下方四项）：

```text
Edit target: the supplied four-character concept sheet. Extract and faithfully reproduce ONLY CHARACTER. Create ONE standalone production-ready full-body character cutout on a genuinely transparent background. Preserve this exact approved character's identity, face, fur colors and groom, glossy dark amber eyes, proportions, clothing, accessories, posture, tail and fine material rendering. Do not redesign it or change the animal. Premium soft dimensional 3D animated character with fur and detailed knit fabric exactly as the reference. Front-facing relaxed standing pose, paws down, both feet visible. Fit the complete silhouette including ears and tail inside the canvas with approximately 6 percent margin, centered horizontally and feet near the bottom. No other characters, no panel labels, no A/B/C/D, no text, no background color, no rectangle, no floor, no cast ground shadow, no vignette. Real alpha transparency, clean soft fur edges. Output a single high-resolution cutout suitable for an app's room scene and avatar.
```

四个 `CHARACTER` 值：

```text
fox: TOP LEFT A, the copper-orange fennec fox with large pointed ears, cream muzzle, fluffy cream-tipped tail, ivory rolled-sleeve shirt, moss-green cable-knit vest and brass compass pendant

rabbit: TOP RIGHT B, the ivory floppy-eared rabbit with peach inner ears, pale-lilac knit cardigan, sky-blue neckerchief and botanical pin

red-panda: BOTTOM LEFT C, the russet red panda with cream facial mask and brows, fluffy ringed tail, oatmeal rolled-sleeve shirt, muted teal knitted vest and bronze leaf pendant

otter: BOTTOM RIGHT D, the chocolate-brown river otter with sandy cream muzzle, small round ears, fine whiskers, tapering tail, slate-blue knit cardigan and honey-yellow scarf
```

## 设计与选择界面

![选中的四款角色](output/characters-2026-11-02/concepts.png)

![角色选择界面](output/characters-2026-11-02/selection.png)
