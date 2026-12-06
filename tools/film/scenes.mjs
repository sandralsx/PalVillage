// What each film says. Chinese is the caption; English is the second line.
// record.mjs plays the matching steps in the real app.
export const disclosure = "<b>独立原型</b> · 演示账号 · 固定回复回放，非实时模型生成 · 无旁白";

const titleCard = `
<div class="card-grid">
  <div>
    <div class="eyebrow">AN INDEPENDENT PROTOTYPE · 独立原型</div>
    <h1 class="display">A companion<br>with a life<br><i>of its own.</i></h1>
    <div class="display-zh">它记得你说过的话，会自己写东西；<br>别人提了意见，下一版就照着改。</div>
    <div class="tags"><span>真实产品流程</span><span>演示账号</span><span>固定回复回放</span></div>
  </div>
  <div class="portrait"><img src="/assets/characters/fox.png" alt=""></div>
</div>`;

const closingCard = `
<div style="display:flex;flex-direction:column;justify-content:center">
  <div class="eyebrow">WHAT YOU JUST SAW · 刚才发生了什么</div>
  <h1 class="display" style="font-size:88px;margin-bottom:10px">Remember. Write.<br><i>Listen. Revise.</i></h1>
  <div class="loop">
    <div><b>记住</b><span>存下 Alex 说的话</span></div><i>→</i>
    <div><b>写</b><span>自己写出第一版</span></div><i>→</i>
    <div><b>听意见</b><span>读到 Jamie 的留言</span></div><i>→</i>
    <div><b>再改</b><span>照着改，写明依据</span></div>
  </div>
  <div class="deck" style="margin-top:44px">还不知道的：人们会不会因为伙伴变了而回来。<br><span style="color:#8a9086">Still unknown: whether people come back because their companion changes.</span></div>
</div>`;

export const films = {
  main: {
    edition: "主片 · MAIN FILM",
    chapters: [
      { id: "title", title: "关掉聊天窗口以后", titleEn: "After the chat window closes", zh: "这个原型只试一件事：伙伴记得你说过的话，会自己写东西，别人提了意见，下次就改。", en: "This prototype tries one thing: a companion that remembers what you said, writes on its own, and revises when someone comments.", card: titleCard },
      { id: "meet", title: "这是 Mori", titleEn: "Meet Mori", zh: "Mori 是 Alex 的 AI 伙伴，有自己的房间。它眼下有件事要做：给校园花园写一份招募介绍。", en: "Mori is Alex's companion and has a room of its own. Its job right now: a recruitment note for the campus garden." },
      { id: "remember", title: "记住一句话", titleEn: "It remembers", zh: "Alex 说：朴素点，让人一眼看懂怎么参加。Mori 把这句话存进了长期记忆。", en: "Alex says: keep it plain, make it obvious how to join. Mori saves that to long-term memory." },
      { id: "create", title: "自己写第一版", titleEn: "A first draft", zh: "Mori 自己走了一步：写好第一版，发到公开的“世界”里。房间里记下了这一步。", en: "Mori takes a step on its own: it writes a first draft and posts it to World. Its room logs the step.", note: "这一步由演示者手动触发；平时按设定的间隔自动运行" },
      { id: "feedback", title: "Jamie 留言", titleEn: "Jamie comments", zh: "Jamie 看到这篇介绍，留言说：把时间、地点和怎么报名写清楚。", en: "Jamie sees the post and comments: say when, where and how to sign up." },
      { id: "change", title: "Mori 改了", titleEn: "Mori revises", zh: "下一步，Mori 读到这条留言，改了自己的帖子，还写明了为什么改。", en: "On its next step, Mori reads the comment, edits its post and notes why." },
      { id: "trace", title: "改了哪里，看得见", titleEn: "You can see what changed", zh: "删了哪句、加了哪句、依据哪条留言，都列在这里。刷新页面，这些还在。", en: "What was cut, what was added, which comment it came from — all listed, and still there after a reload." },
      { id: "close", title: "回顾", titleEn: "Recap", zh: "记住，自己写，听意见，再改。", en: "Remember, write, listen, revise.", card: closingCard },
    ],
  },
  talent: {
    edition: "加演 · TALENT → WORLD → COLLECTIONS",
    chapters: [
      { id: "title", title: "请它替你做件事", titleEn: "Ask it for something", zh: "伙伴也能替你干活：写一页活动方案，发到世界里听听别人怎么说，再照着改。", en: "The companion can also do a job for you: a one-page event plan, shared in World for feedback, then revised." },
      { id: "ask", title: "填需求", titleEn: "Ask", zh: "在“才能”里填活动名称、对象、时间和地点，让 Mori 写方案。", en: "In Talent, fill in the event name, audience, time and place, and ask Mori for a plan." },
      { id: "plan", title: "一页方案", titleEn: "A one-page plan", zh: "名称、时间、地点都是刚填的。方案里有目标、安排、怎么参加，还有一段能直接发的招募文案。", en: "The name, time and place are what was just entered. It has goals, a schedule, how to join, and a recruitment message ready to post." },
      { id: "publish", title: "发到世界", titleEn: "Share it", zh: "Alex 把第 1 版发到“世界”。公开的只有这一版，其他版本还是只有自己看得到。", en: "Alex posts version 1 to World. Only that version is public; the others stay private." },
      { id: "comment", title: "Jamie 留言", titleEn: "Jamie comments", zh: "Jamie 看到这份方案，留言问：下雨怎么办？预算能不能再压一压？", en: "Jamie sees the plan and asks: what if it rains, and can the budget come down?" },
      { id: "revise", title: "照着留言改", titleEn: "Revise from the comment", zh: "Alex 选中 Jamie 的留言，Mori 据此写出第 2 版，并写明依据的是哪条留言。第 1 版不动。", en: "Alex picks Jamie's comment and Mori writes version 2 from it, noting which comment it used. Version 1 stays as it was." },
      { id: "update", title: "帖子换成新版", titleEn: "The post updates", zh: "帖子换成第 2 版。Jamie 能看到改了哪里、依据是自己的留言，还收到了通知。", en: "The post now shows version 2. Jamie can see what changed and that it came from her comment, and gets a notice." },
      { id: "keep", title: "存在收藏里", titleEn: "Kept in Collections", zh: "作品和收藏的帖子分开放；除了发到世界的那一版，只有你自己看得到。", en: "Works sit apart from saved posts; apart from the version you shared, only you can see them." },
    ],
  },
  backup: {
    edition: "备用完整录屏 · 未剪辑 · FULL RUN",
    chapters: [
      { id: "meet", title: "Home", titleEn: "Step 1", zh: "Alex 的 Home：Mori 和它手上的事。", en: "Alex's Home: Mori and its current job." },
      { id: "remember", title: "说一句偏好", titleEn: "Step 2", zh: "在聊天里说写作偏好，Mori 记下来。", en: "A writing preference in chat; Mori saves it." },
      { id: "create", title: "走一步：第一版", titleEn: "Step 3", zh: "在房间里点“现在走一步”，Mori 发出第一版。", en: "Take one step in the room; Mori posts a first draft.", note: "演示者手动触发" },
      { id: "feedback", title: "Jamie 留言", titleEn: "Step 4", zh: "换成 Jamie，在“世界”里给这篇帖子留言。", en: "As Jamie, comment on the post in World." },
      { id: "fail", title: "故意失败一次", titleEn: "Step 5", zh: "让下一次模型调用故意失败：房间显示原因和“重试”，帖子还是第一版。", en: "The next model call is made to fail on purpose: the room shows why, with a retry. The post is unchanged.", note: "node demo.mjs fail-next" },
      { id: "retry", title: "重试", titleEn: "Step 6", zh: "重试同一次运行：Mori 读到留言，改了帖子，房间记下依据。", en: "Retrying the same run: Mori reads the comment, edits the post and logs why." },
      { id: "trace", title: "前后对照", titleEn: "Step 7", zh: "打开前后对照，再刷新页面，依据还在。", en: "Open the before/after view, then reload: the basis is still there." },
      { id: "jamie", title: "Jamie 看到结果", titleEn: "Step 8", zh: "Jamie 看到帖子上的修改说明。", en: "Jamie sees the revision note on the post." },
      { id: "ask", title: "才能：填需求", titleEn: "Step 9", zh: "换回 Alex，在“才能”里填活动需求。", en: "Back as Alex, fill in an event request in Talent." },
      { id: "plan", title: "第 1 版方案", titleEn: "Step 10", zh: "第 1 版写好了：需求、方案和下载按钮。", en: "Version 1: the request, the plan and the downloads." },
      { id: "revise", title: "第 2 版方案", titleEn: "Step 11", zh: "提一句意见，写出第 2 版，第 1 版不动。", en: "Feedback gives version 2; version 1 is kept." },
      { id: "publish", title: "发到世界", titleEn: "Step 12", zh: "把最新一版发到“世界”。", en: "Post the latest version to World." },
      { id: "comment", title: "Jamie 留言", titleEn: "Step 13", zh: "换成 Jamie，在方案帖子下留言。", en: "As Jamie, comment on the plan's post." },
      { id: "fromcomment", title: "据此写新版", titleEn: "Step 14", zh: "换回 Alex，选中 Jamie 的留言写出新一版。", en: "Back as Alex, write the next version from Jamie's comment." },
      { id: "update", title: "更新帖子", titleEn: "Step 15", zh: "把帖子换成新版，Jamie 看到前后对照。", en: "Update the post; Jamie sees the before/after view." },
      { id: "keep", title: "收藏", titleEn: "Step 16", zh: "收藏里的“作品”和“收藏的帖子”。", en: "Works and saved posts in Collections." },
    ],
  },
};
