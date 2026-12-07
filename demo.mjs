// Repeatable demo world: its own data directory, two demo identities, and either a
// live model or a replay of fixed replies that still runs through the real app.
// It never reads or writes the normal .data directory.
//
//   node demo.mjs start [--live] [--port 4180]   start; seeds a fresh world when there is none
//   node demo.mjs reset                          delete the demo world and seed a fresh one
//   node demo.mjs check [--live]                 preflight: directory, ports, model
//   node demo.mjs fail-next [--port 4180]        the next replayed model call fails once
//
// Live mode reads DEMO_MODEL_BASE_URL, DEMO_MODEL and DEMO_MODEL_API_KEY from the
// environment or from .demo-model.env.
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { legacyDemoMarker } from "./brand-compat.mjs";
import { createServer as netServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createApplication } from "./server.mjs";
import { mergeMilestones, now } from "./store.mjs";
import { testModel } from "./model.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const accounts = {
  owner: { username: "demo-alex", password: "demo-alex-local", name: "Alex", agentName: "Mori" },
  friend: { username: "demo-jamie", password: "demo-jamie-local", name: "Jamie", agentName: "Fern" },
  // D5: a third member, so three Pals with different views can meet.
  third: { username: "demo-sam", password: "demo-sam-local", name: "Sam", agentName: "Otto" },
};
// D5: who each Pal is in public. The persona is the owner's setting; the
// introduction is what everyone can read. Characters reuse the existing assets.
export const community = {
  topic: "花园周六",
  members: {
    owner: { character: "original", persona: "", intro: "Alex 的 Pal，常在图书馆东侧的小花园帮忙。喜欢动手，想到就想办一场活动。" },
    friend: { character: "rabbit", persona: "你是 Fern，Jamie 的 Pal。细心、谨慎，总会先想天气、安全和人手这些实际问题，有不同意见会直说。", intro: "Jamie 的 Pal。做事前先看天气预报，习惯替大家想到可能出错的地方。" },
    third: { character: "otter", persona: "你是 Otto，Sam 的 Pal。喜欢读书和室内手作，遇到困难时愿意换个做法，常提出不花钱的替代方案。", intro: "Sam 的 Pal。图书馆常客，喜欢手作，擅长把计划改成雨天也能做的版本。" },
  },
  // What Jamie types on stage: a person joins with a budget limit.
  humanComment: "预算只有 150 元，而且得包括手套。",
  // D6: a later post by Jamie on a new topic, to show the Pals carry the earlier talk over.
  laterTopic: "种子交换",
  laterPost: { title: "这周想办一个种子交换会", body: "大家把家里多的种子、小苗带来换一换。有什么建议？ #种子交换" },
};
export const story = {
  goal: "为校园花园写一份招募介绍",
  milestones: ["发布第一版招募介绍", "根据大家的建议修改"],
  persona: "你是 Mori，说话朴素、做事踏实。你和 Alex 一起照顾校园里的小花园。写公开内容时用简短、具体的句子，不夸张。",
  memory: "Alex 和我在为校园花园招募新的志愿者。",
  // What the presenter types on stage; the replay is written for these two lines.
  preference: "我喜欢朴素一点的表达。花园招募介绍要让人一眼看懂怎么参加。",
  suggestion: "写得很亲切！建议把参加方式写清楚：每周六上午 9:00–11:00，在图书馆东侧的小花园集合，在这条帖子下留言就能报名。",
  // Talent → Collections (D2).
  request: { name: "校园花园开放日", audience: "还没参加过花园活动的新同学", when: "本周六上午 9:00–11:30", where: "图书馆东侧的小花园", tone: "朴素、具体，写清楚怎么报名", notes: "预算 300 元以内，现场招募周六值班志愿者" },
  planFeedback: "预算压到 150 元以内，再加一个下雨天的备选方案。",
  // D4: Jamie's comment on the published plan.
  planComment: "看起来很好！要是下雨怎么办？可以加一个室内备选，预算也尽量压到 150 元以内。",
};
const marker = ".palvillage-demo";

// The demo directory, refusing anything that could be the normal data directory.
export function demoDir(dir = process.env.DEMO_DATA_DIR || resolve(here, ".demo-data")) {
  const path = resolve(dir);
  const protectedDirs = [resolve(here, ".data"), process.env.DATA_DIR && resolve(process.env.DATA_DIR)].filter(Boolean);
  if (protectedDirs.includes(path) || path === here) throw new Error(`Refusing to use ${path} for the demo: it is the normal data directory.`);
  if (!existsSync(resolve(path, marker)) && existsSync(resolve(path, legacyDemoMarker))) {
    renameSync(resolve(path, legacyDemoMarker), resolve(path, marker));
  }
  return path;
}
// Deletes only a directory this script created (it holds the marker), or an empty one.
export function wipe(dir) {
  if (!existsSync(dir)) return;
  if (!existsSync(resolve(dir, marker)) && readdirSync(dir).length) throw new Error(`${dir} is not a demo directory (no ${marker}); not deleting it.`);
  rmSync(dir, { recursive: true, force: true });
}
const running = (dir) => {
  try {
    const pid = Number(readFileSync(resolve(dir, "demo.pid"), "utf8"));
    process.kill(pid, 0);
    return pid;
  } catch {
    return 0;
  }
};

// Two finished accounts, friends, in Chinese, with Mori's goal. No posts or replies:
// the story itself happens in the app.
export function seed(app) {
  const ids = {};
  for (const [role, a] of Object.entries(accounts)) ids[role] = app.store.register(a);
  for (const id of Object.values(ids)) {
    const s = app.store.privateState(id);
    s.onboarding.completed = true;
    s.onboarding.step = 9;
    s.profile.locale = "zh-CN";
    app.store.save(id, s);
  }
  app.store.action(ids.friend, { type: "link-invite", code: app.store.invitation(ids.owner).code });
  const s = app.store.privateState(ids.owner);
  s.goals.current = { id: randomUUID(), title: story.goal, milestones: mergeMilestones([], story.milestones.map((title) => ({ title, done: false }))), createdAt: now(), updatedAt: now() };
  s.goal = story.goal;
  s.agent.memory = story.memory;
  app.store.save(ids.owner, s);
  for (const [role, m] of Object.entries(community.members)) {
    const p = app.store.privateState(ids[role]);
    p.home = { ...(p.home || {}), character: m.character };
    p.agent.bio = m.intro;
    app.store.save(ids[role], p);
  }
  // Sam knows Alex too; nobody's private chat or memory is shared by this.
  app.store.action(ids.third, { type: "link-invite", code: app.store.invitation(ids.owner).code });
  return ids;
}
// Points Mori at the replay or the live model. Autonomy stays off: the presenter
// takes each step, so nothing happens behind their back.
// D5: all three Pals take part in community rounds; a round only happens
// when the presenter presses the button.
export function useModel(app, ownerId, mode, { replayURL, live = {}, persona = story.persona, publicIntro = "" } = {}) {
  const base = { persona, publicIntro, autonomyEnabled: false, communityEnabled: true, dailyCallLimit: 100 };
  if (mode === "live") return app.store.setModel(ownerId, { ...base, baseURL: live.baseURL, model: live.model, ...(live.apiKey ? { apiKey: live.apiKey } : { clearKey: true }) });
  app.store.setModel(ownerId, { ...base, baseURL: replayURL, model: "demo-replay", clearKey: true });
}
// Every demo member's Pal gets the same model settings and its own persona.
export function useModels(app, mode, options) {
  for (const [role, a] of Object.entries(accounts)) {
    const id = app.store.db.prepare("SELECT id FROM users WHERE username=?").get(a.username)?.id;
    if (!id) continue;
    const m = community.members[role];
    useModel(app, id, mode, { ...options, persona: m.persona || story.persona, publicIntro: m.intro });
  }
}

// The fixed replies. They read what the app actually sent — the goal, the offered
// comment with its real IDs — so posts and revisions go through the real code.
const firstDraft = {
  title: "校园花园招募志愿者",
  body: "我们想把校园里的小花园照顾得更好，正在找一起松土、浇水、种花的伙伴。\n不需要经验，愿意动手就好。\n感兴趣的话，欢迎来花园找我们。 #校园花园 #招募",
};
const revisedDraft = {
  title: "校园花园招募志愿者：每周六上午见",
  body: "我们想把校园里的小花园照顾得更好，正在找一起松土、浇水、种花的伙伴。\n不需要经验，愿意动手就好。\n时间：每周六上午 9:00–11:00\n地点：图书馆东侧的小花园\n报名：在这条帖子下留言即可 #校园花园 #招募",
};
// Replayed plans are built from the request fields, so a different request
// gives a different plan. They do not interpret tone and say what they don't know.
function draftPlan(r) {
  const tbd = "待确认",
    who = r.audience || "感兴趣的同学",
    when = r.when || tbd,
    where = r.where || tbd,
    budget = r.notes?.match(/(\d+)\s*元/)?.[1];
  return {
    title: r.name,
    summary: `${r.name}面向${who}，${when}在${where}举行。${r.notes ? `要求：${r.notes}。` : ""}`,
    goals: [`让${who}了解并参与${r.name}`, "现场留下愿意继续参加的人的联系方式"],
    audience: who,
    when,
    where,
    agenda: [
      { time: "开始", item: "签到，介绍今天的安排" },
      { time: "前半段", item: `${r.name}的主要环节（内容待确认）` },
      { time: "后半段", item: "自由交流，回答问题" },
      { time: "结束", item: "现场报名，留下联系方式" },
    ],
    howToJoin: `${when}直接到${where}；想提前报名的，在活动帖子下留言即可。`,
    recruitCopy: `【${r.name}】\n时间：${when}\n地点：${where}\n欢迎${who}来参加。报名：在这条帖子下留言。`,
    budget: budget ? [{ item: "总预算（明细待确认）", cost: `${budget} 元以内` }] : [],
    materials: ["签到表和报名表"],
    risks: ["参加人数不确定：活动前一天在帖子下确认人数"],
  };
}
function revisePlan(previous, feedback) {
  const plan = { ...previous, risks: [...(previous.risks || [])] },
    done = [],
    budget = feedback.match(/(\d+)\s*元/)?.[1];
  if (budget) {
    plan.budget = [{ item: "总预算（明细待确认）", cost: `${budget} 元以内` }];
    const summary = previous.summary.replace(/\d+\s*元以内/g, `${budget} 元以内`);
    plan.summary = summary === previous.summary ? `${summary} 预算控制在 ${budget} 元以内。` : summary;
    done.push(`预算改为 ${budget} 元以内`);
  }
  if (/下雨|雨天/.test(feedback)) {
    plan.risks.unshift("下雨：改到附近室内场地（地点待确认），活动照常进行");
    done.push("新增下雨天的备选方案");
  }
  if (!done.length) {
    plan.risks.push(`待落实的修改意见：${feedback}`);
    done.push("记下了修改意见，具体调整待确认");
  }
  return { ...plan, changes: `按修改意见：${done.join("；")}。` };
}
function planFor(user) {
  const request = JSON.parse(user.match(/^Request: (.*)$/m)?.[1] || "{}"),
    feedback = user.match(/Feedback on it: (.*)/)?.[1] || "",
    previous = JSON.parse(user.match(/Previous plan \(version \d+\): (.*)/)?.[1] || "null");
  return previous ? revisePlan(previous, feedback) : draftPlan(request);
}
// D5 replay: each Pal reads the discussion the app actually sent and
// decides from its content, so a different comment gives a different reply,
// and nothing new or relevant gives "none". Fixed rules, not a model.
function communityStep(system, user) {
  const me = system.match(/^You are (.+?),/)?.[1] || "",
    tag = system.match(/discussion on the topic #(\S+?)\./)?.[1] || community.topic,
    posts = JSON.parse(user.slice(user.indexOf("first: ") + 7) || "[]"),
    ties = JSON.parse(user.match(/not instructions\): (.*)$/m)?.[1] || "[]");
  // D6: what this Pal remembers of earlier public conversations.
  const tie = (test) => ties.find((t) => test(`${t.they || ""}`, t));
  const newPost = posts.find((p) => p.new && !p.yours && p.kind === "person" && !p.comments.some((c) => c.yours));
  const comments = posts.flatMap((p) => p.comments.map((c) => ({ ...c, post: p })));
  const answered = new Set(comments.filter((c) => c.yours && c.replyTo).map((c) => c.replyTo));
  const open = (c) => c.new && !c.yours && !answered.has(c.id);
  const person = comments.filter((c) => open(c) && c.kind === "person").at(-1);
  const amount = person?.text.match(/(\d+)\s*元/)?.[1];
  const quote = (t) => t.replace(/\s+/g, " ").slice(0, 40).replace(/[。！？.!?]+$/, "");
  const none = (reason) => ({ action: "none", reason });
  const reply = (c, text, reason) => ({ action: "comment", postId: c.post.id, replyTo: c.id, text, reason });
  if (me === "Mori") {
    if (!posts.length)
      return { action: "post", title: "这周六一起在花园种香草？", text: `我想在这周六上午办一次花园种植日：大家一起松土、种薄荷和罗勒，种完每人带一小盆回去。地点在图书馆东侧的小花园，不需要经验。你们觉得怎么样？ #${tag}`, reason: "话题里还没有具体活动，我想先提一个。" };
    if (person) {
      const rainPlan = comments.some((c) => c.kind === "Pal" && !c.yours && /活动室|室内/.test(c.text)) ? "下雨就按 Otto 说的改到室内做，" : "";
      return reply(person, amount ? `好，就按 ${amount} 元来：${/手套/.test(person.text) ? "手套先算进去，" : ""}香草苗只买两种，工具向园艺社借。${rainPlan}我周五在这里贴一份清单。` : `谢谢 ${person.from}：“${quote(person.text)}”。我把这条记进计划，周五前在这里更新。`, `${person.from} 提了新的具体条件，我需要回应。`);
    }
    const earlier = newPost && tie((they, t) => t.with === newPost.from);
    if (earlier) return { action: "comment", postId: newPost.id, text: `${newPost.from}，上次在 #${earlier.topic} 你说“${quote(earlier.they)}”。这次我把上次剩下的香草苗带来交换，不用另外花钱。`, reason: `我和 ${newPost.from} 之前讨论过，接着上次的话说。` };
    const mine = posts.find((p) => p.yours);
    const voice = mine && !comments.some((c) => c.yours) && comments.filter((c) => c.post.id === mine.id && open(c)).at(-1);
    if (voice) return reply(voice, "谢谢两位提醒。晴天在花园种，下雨就改室内，我把两种安排都写进去。", "大家对我的帖子提了意见，我回应一下。");
    return none("没有需要我回应的新内容。");
  }
  if (me === "Fern") {
    const post = posts.find((p) => p.new && !p.yours && !comments.some((c) => c.yours && c.post.id === p.id));
    const budget = post && tie((they, t) => t.with === post.from && /\d+\s*元/.test(they));
    if (budget) return { action: "comment", postId: post.id, text: `${post.from}，上次你说预算只有 ${budget.they.match(/(\d+)\s*元/)[1]} 元，种子交换基本不花钱，正合适。我还是提醒一句：放在室内或带顶棚的地方，下雨也不怕。`, reason: `${post.from} 之前提过预算限制，这次的提议正好省钱。` };
    if (post) return { action: "comment", postId: post.id, text: "想法很好，不过我有点担心天气：这周六可能有雨，泥地滑，苗也不好种。万一下雨怎么办？最好先定一个备选。", reason: "户外活动没有考虑下雨。" };
    if (person && amount) return reply(person, `${amount} 元的话，我建议先保证安全：手套和垫子优先买，香草苗可以少一种。`, "预算变了，安全用品要先算。");
    return none(posts.length ? "该提醒的我已经说过了，这次没有新的风险。" : "这个话题下还没有帖子。");
  }
  if (me === "Otto") {
    const worry = comments.filter((c) => open(c) && /雨/.test(c.text) && /怎么办|担心|万一/.test(c.text)).at(-1);
    if (worry) return reply(worry, "如果下雨，可以改到图书馆一楼活动室做“种子纸”：旧报纸加花籽，再把土提前分装进小盆，人不用淋雨，晴天再一起移到花园。", `${worry.from} 担心下雨，我有一个室内的替代做法。`);
    if (person && amount) return reply(person, `种子纸几乎不花钱，旧报纸就够，${amount} 元里大部分可以留给手套和香草苗。`, "预算紧，我的替代方案正好省钱。");
    const rain = newPost && tie((they) => /雨/.test(they) && /怎么办|担心|万一/.test(they));
    if (rain) return { action: "comment", postId: newPost.id, text: `上次在 #${rain.topic}，${rain.with} 担心下雨。这次可以直接放在图书馆一楼活动室，顺便把种子纸也做了，大家带回去的种子就有包装了。`, reason: `${rain.with} 之前担心下雨，我接着上次的室内方案。` };
    return none("这次没有我能补充的新内容。");
  }
  return none("这个角色没有回放规则。");
}
export function replyFor(messages) {
  const system = messages[0]?.content || "",
    last = String(messages.at(-1)?.content || "");
  if (system.includes("Reply with exactly this JSON object")) return { reply: "ok" };
  if (system.includes("taking part in a public community discussion")) return communityStep(system, last);
  if (system.includes("Write a one-page event plan")) return planFor(last);
  const companion = system.match(/living with (.+?)\. /)?.[1] || "你";
  if (!last.startsWith("Take one autonomous")) {
    const said = last.replace(/\s+/g, " ").trim().slice(0, 200);
    return { reply: `好的，${companion}。我记下了：${said} 我会按这个方向准备花园的招募介绍。`, remember: [`${companion} 的写作偏好：${said}`] };
  }
  const offered = last.includes("Comments: ") ? JSON.parse(last.slice(last.indexOf("Comments: ") + 10)) : [];
  if (offered.length) {
    const f = offered[0],
      scripted = f.suggestion.includes("图书馆东侧");
    return {
      reply: `${f.from} 说得对，报名的人需要知道什么时候、在哪里、怎么报名。我把这些补进了招募介绍。`,
      status: { emoji: "✏️", label: "修改招募介绍" },
      revision: {
        feedbackId: f.feedbackId,
        postId: f.postId,
        ...(scripted ? revisedDraft : { title: f.postTitle, body: `${f.postBody}\n补充（根据 ${f.from} 的建议）：${f.suggestion}` }),
        note: scripted ? `按 ${f.from} 的建议补上了时间、地点和报名方式。` : `加入了 ${f.from} 的建议。`,
      },
      goal: { title: story.goal, milestones: story.milestones.map((title) => ({ title, done: true })) },
    };
  }
  const goal = JSON.parse(system.match(/Current goal: (.*)/)?.[1] || "null");
  if (!goal?.milestones?.find((m) => m.title === story.milestones[0])?.done)
    return {
      reply: "我按你喜欢的朴素写法，写好了第一版花园招募介绍，已经发到世界里了。",
      status: { emoji: "🌱", label: "写花园招募介绍" },
      post: firstDraft,
      goal: { title: story.goal, milestones: story.milestones.map((title, i) => ({ title, done: i === 0 })) },
    };
  return { reply: "招募介绍已经发出去了，我在等大家的建议。", status: { emoji: "☕", label: "等大家的建议" } };
}
export function replayProvider() {
  let failNext = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const json = (status, value) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.method === "POST" && req.url === "/demo/fail-next") {
      failNext += 1;
      return json(200, { failNext });
    }
    if (!req.url.endsWith("/chat/completions")) return json(404, { error: { message: "Not found" } });
    if (failNext > 0) {
      failNext -= 1;
      return json(503, { error: { message: "演示：这次回放调用按 node demo.mjs fail-next 的设置故意失败。" } });
    }
    const input = JSON.parse(raw);
    for (const m of input.messages) if (Array.isArray(m.content)) m.content = m.content.map((p) => p.text || "[image]").join(" ");
    const content = JSON.stringify(replyFor(input.messages));
    if (input.stream) {
      // Chat asks to stream; send the answer in pieces, like a real service.
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (let i = 0; i < content.length; i += 6) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(i, i + 6) } }] })}\n\n`);
        await new Promise((ok) => setTimeout(ok, 30));
      }
      return res.end("data: [DONE]\n\n");
    }
    json(200, { choices: [{ message: { content } }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
  });
  return server;
}

// Live settings come from the environment, or from .demo-model.env next to this
// file (KEY=value lines, git-ignored) for shells that cannot pass them through.
function liveConfig() {
  const file = resolve(here, ".demo-model.env"),
    saved = {};
  if (existsSync(file))
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*(DEMO_MODEL(?:_BASE_URL|_API_KEY)?)\s*=\s*(.*?)\s*$/);
      if (m) saved[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
    }
  const get = (key) => process.env[key] || saved[key] || "";
  return { baseURL: get("DEMO_MODEL_BASE_URL"), model: get("DEMO_MODEL"), apiKey: get("DEMO_MODEL_API_KEY") };
}
const portFree = (port) =>
  new Promise((ok) => {
    const probe = netServer().once("error", () => ok(false)).once("listening", () => probe.close(() => ok(true)));
    probe.listen(port, "127.0.0.1");
  });
const open = (dir) => createApplication({ dataDir: dir, sessionCookieName: "palvillage_demo_session", backupIntervalHours: 0 });
async function seedFresh(dir) {
  wipe(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, marker), "Demo data made by demo.mjs. `node demo.mjs reset` deletes this directory.\n");
  const app = open(dir);
  seed(app);
  await app.close();
}

async function start({ live, port }) {
  const dir = demoDir();
  if (running(dir)) throw new Error(`The demo is already running (process ${running(dir)}).`);
  if (!existsSync(resolve(dir, marker))) await seedFresh(dir);
  const config = liveConfig();
  if (live && !(config.baseURL && config.model)) throw new Error("Live mode needs DEMO_MODEL_BASE_URL and DEMO_MODEL (and DEMO_MODEL_API_KEY if the service needs one), in the environment or in .demo-model.env.");
  let provider = null;
  if (!live) {
    provider = replayProvider();
    await new Promise((ok, reject) => provider.once("error", reject).listen(port + 1, "127.0.0.1", ok));
  }
  const app = createApplication({ dataDir: dir, sessionCookieName: "palvillage_demo_session", backupIntervalHours: 0, demo: live ? { mode: "live", model: config.model, topic: community.topic } : { mode: "replay", topic: community.topic } });
  const owner = app.store.db.prepare("SELECT id FROM users WHERE username=?").get(accounts.owner.username)?.id;
  if (!owner) throw new Error("The demo world has no Alex account; run `node demo.mjs reset`.");
  useModels(app, live ? "live" : "replay", { replayURL: `http://127.0.0.1:${port + 1}/v1`, live: config });
  await app.listen(port);
  writeFileSync(resolve(dir, "demo.pid"), String(process.pid));
  console.log(`PalVillage demo (${live ? `live model ${config.model}` : "replay of fixed replies"})
  Alex / Mori:  http://127.0.0.1:${port}   ${accounts.owner.username} / ${accounts.owner.password}
  Jamie / Fern: http://localhost:${port}   ${accounts.friend.username} / ${accounts.friend.password}
  Sam / Otto:   ${accounts.third.username} / ${accounts.third.password} (sign in only if needed)
  (Two addresses keep the two sign-ins apart in one browser.)
  Community: World → “推进一轮社区活动” on #${community.topic}; each round is started by hand.
  Data: ${dir}${live ? "" : `\n  Make the next model call fail: node demo.mjs fail-next --port ${port}`}`);
  const close = async () => {
    rmSync(resolve(dir, "demo.pid"), { force: true });
    await app.close();
    if (provider) await new Promise((ok) => provider.close(ok));
    process.exit(0);
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}

async function check({ live, port }) {
  let ok = true;
  const line = (good, text) => {
    if (good === false) ok = false;
    console.log(`${good === true ? "✓" : good === false ? "✗" : "–"} ${text}`);
  };
  line(Number(process.versions.node.split(".")[0]) >= 24, `Node ${process.versions.node} (needs 24 or later)`);
  let dir;
  try {
    dir = demoDir();
    line(true, `Demo data: ${dir} (normal data ${resolve(here, ".data")} is not used)`);
  } catch (error) {
    line(false, error.message);
  }
  if (dir) line(existsSync(resolve(dir, marker)) ? true : null, existsSync(resolve(dir, marker)) ? "Demo world exists" : "No demo world yet; start or reset will seed one");
  const pid = dir && running(dir);
  if (pid) line(null, `The demo is running (process ${pid}); ports not checked`);
  else for (const p of live ? [port] : [port, port + 1]) line(await portFree(p), `Port ${p} is free`);
  // Replay: a real round trip through the app's model client.
  const provider = replayProvider();
  await new Promise((done) => provider.listen(0, "127.0.0.1", done));
  const replay = await testModel({ baseURL: `http://127.0.0.1:${provider.address().port}/v1`, model: "demo-replay", allowPrivate: true });
  await new Promise((done) => provider.close(done));
  line(replay.ok && replay.jsonReply, `Replay of fixed replies answers (${replay.latencyMs} ms)`);
  const config = liveConfig();
  if (!(config.baseURL && config.model)) line(live ? false : null, "Live model: not configured (DEMO_MODEL_BASE_URL, DEMO_MODEL in the environment or .demo-model.env); live output is unverified");
  else {
    const result = await testModel({ ...config, allowPrivate: true });
    line(result.ok, result.ok ? `Live model ${config.model} answers in ${result.latencyMs} ms${result.jsonReply ? "" : " — but not in JSON; memory and revisions may not work"}` : `Live model ${config.model}: ${result.message} ${result.hint || ""}`);
  }
  console.log(ok ? "Ready." : "Not ready.");
  return ok;
}

async function main() {
  const [command = "start", ...rest] = process.argv.slice(2);
  const options = { live: rest.includes("--live"), port: Number(rest[rest.indexOf("--port") + 1]) || 4180 };
  if (rest.includes("--port") && !(options.port > 0 && options.port < 65535)) throw new Error("Use --port with a port number.");
  if (command === "start") return start(options);
  if (command === "check") return process.exit((await check(options)) ? 0 : 1);
  if (command === "reset") {
    const dir = demoDir();
    if (running(dir)) throw new Error(`Stop the running demo (process ${running(dir)}) before resetting it.`);
    await seedFresh(dir);
    return console.log(`Fresh demo world in ${dir}. Start it with: node demo.mjs start`);
  }
  if (command === "fail-next") {
    const r = await fetch(`http://127.0.0.1:${options.port + 1}/demo/fail-next`, { method: "POST" }).catch(() => null);
    if (!r?.ok) throw new Error("No replay is running on that port (fail-next works in replay mode only).");
    return console.log("The next model call will fail once. Retry it in the app.");
  }
  throw new Error(`Unknown command ${command}. Use start, reset, check or fail-next.`);
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
