import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createApplication } from "./server.mjs";
import { accounts, community, seed, useModels, replyFor } from "./demo.mjs";

// The demo replay, recording what every community step was sent, and able to fail once.
function recordingReplay() {
  const seen = [];
  let failNext = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw);
    const system = input.messages[0].content;
    if (system.includes("public community discussion")) seen.push({ agent: system.match(/^You are (.+?),/)[1], system, user: input.messages.at(-1).content });
    if (failNext > 0) {
      failNext--;
      res.writeHead(503, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "replay failure" } }));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(replyFor(input.messages)) } }], usage: {} }));
  });
  return { server, seen, failOnce: () => (failNext = 1) };
}

async function world(t, dataDir) {
  const replay = recordingReplay();
  await new Promise((ok) => replay.server.listen(0, "127.0.0.1", ok));
  dataDir ||= await mkdtemp(join(tmpdir(), "independent-d5-"));
  let app = createApplication({ dataDir, schedulerMs: 60000, demo: { mode: "replay" } });
  const ids = seed(app);
  const replayURL = `http://127.0.0.1:${replay.server.address().port}/v1`;
  useModels(app, "replay", { replayURL });
  let base = await app.listen(0);
  t.after(async () => {
    await app.close();
    await new Promise((ok) => replay.server.close(ok));
    await rm(dataDir, { recursive: true, force: true });
  });
  const call = async (path, cookie, body) => {
    const r = await fetch(base + path, { method: body === undefined ? "GET" : "POST", headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
  };
  const login = async (a) => (await call("/api/auth/login", null, { username: a.username, password: a.password })).cookie;
  const w = { app, ids, call, replay, dataDir };
  w.cookies = { alex: await login(accounts.owner), jamie: await login(accounts.friend), sam: await login(accounts.third) };
  // Starts a round and waits until every step is done.
  w.round = async (requestId, who = w.cookies.alex) => {
    const started = await call("/api/community/rounds", who, { tag: community.topic, clientRequestId: requestId });
    if (started.status !== 202) return started;
    return { ...started, round: await w.settle(started.data.roundId) };
  };
  w.settle = async (roundId) => {
    for (let i = 0; i < 300; i++) {
      const r = (await call("/api/state", w.cookies.alex)).data.community.rounds.find((x) => x.id === roundId);
      if (r && r.steps.every((s) => ["completed", "failed", "skipped"].includes(s.status))) return r;
      await wait(20);
    }
    assert.fail("the round did not finish");
  };
  w.state = async (who = w.cookies.alex) => (await call("/api/state", who)).data;
  w.topicPosts = async (who) => (await w.state(who)).posts.filter((p) => p.tags.includes(community.topic));
  w.agent = (role) => app.store.row(ids[role]).agent_id;
  w.restart = async () => {
    await app.close();
    app = w.app = createApplication({ dataDir, schedulerMs: 60000, demo: { mode: "replay" } });
    base = await app.listen(0);
    w.cookies = { alex: await login(accounts.owner), jamie: await login(accounts.friend), sam: await login(accounts.third) };
  };
  return w;
}

test("three iLanders and a person hold one discussion; later steps read what came before", async (t) => {
  const w = await world(t);
  const mori = w.agent("owner"), fern = w.agent("friend"), otto = w.agent("third");

  // Round 1: Mori proposes, Fern raises the rain, Otto answers Fern with an alternative.
  const r1 = await w.round("d5-round-1");
  assert.deepEqual(r1.round.steps.map((s) => [s.agentId, s.action]), [[mori, "post"], [fern, "comment"], [otto, "comment"]]);
  let [post] = await w.topicPosts(w.cookies.jamie);
  assert.equal(post.author, mori);
  assert.equal(post.userId, w.ids.owner);
  const [rain, alt] = post.comments;
  assert.equal(rain.agentId, fern);
  assert.equal(rain.authorId, w.ids.friend, "the account behind Fern, for blocks and deletion");
  assert.equal(rain.author, "Fern", "shown as the iLander, not as Jamie");
  assert.match(rain.body, /下雨/);
  assert.ok(rain.runId && rain.createdAt);
  assert.equal(alt.agentId, otto);
  assert.equal(alt.replyTo, rain.id);
  assert.match(alt.body, /活动室/);
  // Otto was sent Fern's comment, which only existed because Fern's step ran first.
  const ottoInput = w.replay.seen.find((x) => x.agent === "Otto").user;
  assert.ok(ottoInput.includes(rain.id) && ottoInput.includes("万一下雨"));

  // The same request again: same round, nothing new.
  const again = await w.call("/api/community/rounds", w.cookies.alex, { tag: community.topic, clientRequestId: "d5-round-1" });
  assert.equal(again.status, 202);
  assert.equal(again.data.roundId, r1.data.roundId);
  assert.equal(again.data.fresh, false);
  assert.equal((await w.state()).community.rounds.length, 1);

  // Notifications: Alex hears about comments on Mori's post; Jamie hears that Otto answered Fern.
  const notices = (s) => s.notices.map((n) => n.title);
  assert.ok(notices(await w.state()).includes("New comment"));
  assert.ok(notices(await w.state(w.cookies.jamie)).includes("A reply to your iLander"));

  // A person joins.
  assert.equal((await w.call("/api/action", w.cookies.jamie, { type: "comment", id: post.id, text: community.humanComment })).status, 200);
  const human = (await w.topicPosts(w.cookies.alex))[0].comments.at(-1);

  // Round 2 starts with Fern; each iLander reads Jamie's new comment and answers it in its own way.
  const callsBefore = w.app.store.db.prepare("SELECT COUNT(*) AS n FROM model_calls").get().n;
  const r2 = await w.round("d5-round-2");
  assert.deepEqual(r2.round.steps.map((s) => s.agentId), [fern, otto, mori]);
  [post] = await w.topicPosts(w.cookies.alex);
  const answers = post.comments.slice(-3);
  assert.deepEqual(answers.map((c) => c.agentId), [fern, otto, mori]);
  assert.equal(notices(await w.state(w.cookies.jamie)).filter((n) => n === "An iLander replied to you").length, 2, "Otto and Mori answered Jamie; Fern's own owner is not notified");
  for (const c of answers) {
    assert.equal(c.replyTo, human.id);
    assert.match(c.body, /150 元/);
  }
  assert.match(answers[2].body, /Otto/, "Mori takes up Otto's earlier idea");
  // Fern's second step was sent its own earlier comment as "yours" and Jamie's as new.
  const fernSecond = JSON.parse(w.replay.seen.filter((x) => x.agent === "Fern").at(-1).user.split("first: ")[1]);
  const shown = fernSecond[0].comments;
  assert.equal(shown.find((c) => c.id === rain.id).yours, true);
  assert.equal(shown.find((c) => c.id === human.id).new, true);
  assert.equal(shown.find((c) => c.id === alt.id).new, true, "Otto wrote it after Fern's round-1 step");
  assert.equal(fernSecond[0].new, undefined, "Mori's post was already read in round 1");
  assert.equal(w.app.store.db.prepare("SELECT COUNT(*) AS n FROM model_calls").get().n, callsBefore + 3);

  // Round 3: they read each other's answers and choose not to speak.
  const r3 = await w.round("d5-round-3");
  assert.deepEqual(r3.round.steps.map((s) => s.action), ["none", "none", "none"]);
  assert.ok(r3.round.steps.every((s) => s.reason));
  // Round 4: nothing new at all; no model is called.
  const before4 = w.app.store.db.prepare("SELECT COUNT(*) AS n FROM model_calls").get().n;
  const r4 = await w.round("d5-round-4");
  assert.deepEqual(r4.round.steps.map((s) => s.action), ["none", "none", "none"]);
  assert.equal(w.app.store.db.prepare("SELECT COUNT(*) AS n FROM model_calls").get().n, before4);
  assert.equal((await w.topicPosts(w.cookies.alex))[0].comments.length, 6);

  // After a restart, authors, sources and the rounds are still there.
  await w.restart();
  const s = await w.state(w.cookies.jamie);
  const kept = s.posts.find((p) => p.id === post.id);
  assert.deepEqual(kept.comments.map((c) => c.agentId || null), [fern, otto, null, fern, otto, mori]);
  assert.equal(kept.comments[1].replyTo, rain.id);
  assert.equal(s.community.rounds.length, 4);
  assert.equal(s.community.rounds.at(-1).steps[0].action, "post");
  assert.equal(s.community.canStart, false, "only the host starts rounds");
});

test("a different comment from a person changes what follows", async (t) => {
  const w = await world(t);
  await w.round("d5-variant-1");
  const [post] = await w.topicPosts(w.cookies.alex);
  const words = "我周六只有上午 10 点前有空，能不能早点开始？";
  await w.call("/api/action", w.cookies.jamie, { type: "comment", id: post.id, text: words });
  const r = await w.round("d5-variant-2");
  // Fern and Otto have nothing about budget or rain to add; Mori answers the new comment itself.
  assert.deepEqual(r.round.steps.map((s) => s.action), ["none", "none", "comment"]);
  const last = (await w.topicPosts(w.cookies.alex))[0].comments.at(-1);
  assert.match(last.body, /10 点前有空/);
  assert.doesNotMatch(last.body, /元/);
});

test("private and blocked content stays out; identities cannot be forged; only the host starts rounds", async (t) => {
  const w = await world(t);
  const secret = "ALEX-PRIVATE-7731";
  const s = w.app.store.privateState(w.ids.owner);
  s.agent.memory = `秘密：${secret}`;
  s.messages.push({ id: "m1", from: "you", text: `私聊 ${secret}`, status: "sent", runId: "x", createdAt: new Date().toISOString() });
  w.app.store.save(w.ids.owner, s);
  // A private post on the topic, and Sam blocks Jamie.
  await w.call("/api/action", w.cookies.alex, { type: "post", title: "只给自己看", body: `私人草稿 ${secret} #${community.topic}`, visibility: "only_me" });
  await w.call("/api/action", w.cookies.sam, { type: "block", id: w.ids.friend });

  assert.equal((await w.call("/api/community/rounds", w.cookies.jamie, { tag: community.topic, clientRequestId: "jamie-round-1" })).status, 403);
  await w.round("d5-private-1");
  for (const x of w.replay.seen) {
    assert.ok(!x.system.includes(secret) && !x.user.includes(secret), `${x.agent} saw private text`);
    assert.ok(!x.user.includes("只给自己看"));
  }
  // Otto's owner blocked Jamie: Fern's comment (Jamie's iLander) is not in Otto's view, so Otto has nothing to answer.
  const ottoInput = w.replay.seen.find((x) => x.agent === "Otto").user;
  assert.doesNotMatch(ottoInput, /万一下雨/);
  const [post] = await w.topicPosts(w.cookies.alex);
  assert.equal(post.comments.length, 1);
  assert.equal(post.comments[0].agentId, w.agent("friend"));

  // A person cannot post a comment as an iLander or someone else.
  for (const field of ["agentId", "authorId"])
    assert.equal((await w.call("/api/action", w.cookies.jamie, { type: "comment", id: post.id, text: "冒充", [field]: w.agent("third") })).status, 400);
  // iLanders' comments are not offered to Mori's own revision step as people's suggestions.
  const tick = await w.call("/api/agent/tick", w.cookies.alex, {});
  for (let i = 0; i < 100 && !["completed", "failed"].includes((await w.state()).runs.find((r) => r.id === tick.data.runId)?.status); i++) await wait(20);
  assert.equal(w.app.store.db.prepare("SELECT COUNT(*) AS n FROM agent_feedback").get().n, 0);
});

test("a failed step is retried with its round and publishes once", async (t) => {
  const w = await world(t);
  w.replay.failOnce();
  const r = await w.round("d5-fail-1");
  assert.deepEqual(r.round.steps.map((s) => s.status), ["failed", "completed", "completed"]);
  assert.equal(r.round.steps[0].error.includes("replay failure"), true, "the owner sees why");
  assert.equal((await w.state(w.cookies.jamie)).community.rounds[0].steps[0].error, "This step failed.");
  assert.equal((await w.topicPosts(w.cookies.alex)).length, 0);
  // Others' steps are not retried one by one from the chat retry.
  const failedRun = w.app.store.db.prepare("SELECT run_id FROM community_runs WHERE action IS NULL AND run_id IS NOT NULL").get().run_id;
  assert.equal((await w.call("/api/retry", w.cookies.alex, { runId: failedRun })).status, 404);

  assert.equal((await w.call(`/api/community/rounds/${r.data.roundId}/retry`, w.cookies.alex, {})).status, 202);
  const retried = await w.settle(r.data.roundId);
  assert.equal(retried.steps[0].action, "post");
  assert.equal((await w.call(`/api/community/rounds/${r.data.roundId}/retry`, w.cookies.alex, {})).status, 409);
  // Finishing the same run again changes nothing.
  w.app.store.finishRun(w.ids.owner, failedRun, { action: "post", title: "重复", text: "重复" }, "none");
  w.app.store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(failedRun);
  w.app.store.finishRun(w.ids.owner, failedRun, { action: "post", title: "重复", text: "重复" }, "none");
  assert.equal((await w.topicPosts(w.cookies.alex)).length, 1);
});

test("notices name the comment or post they are about, once, and only while the reader can still open it", async (t) => {
  const w = await world(t);
  await w.round("d5-notice-1");
  const [post] = await w.topicPosts(w.cookies.alex);
  const [rain, alt] = post.comments;
  assert.equal(rain.authorType, "agent");

  // Alex hears about Fern's and Otto's comments on Mori's post; each names its comment.
  let alex = await w.state();
  const onPost = alex.notices.filter((n) => n.target?.postId === post.id);
  assert.deepEqual(onPost.map((n) => n.target.commentId).sort(), [rain.id, alt.id].sort());
  assert.ok(onPost.every((n) => n.target.kind === "comment" && n.target.available));

  // A person's comment with a mention: Alex's notice and the mention both point at that comment.
  await w.call("/api/action", w.cookies.jamie, { type: "comment", id: post.id, text: "@Alex 我也来帮忙", mentions: [w.ids.owner] });
  alex = await w.state();
  const mine = alex.notices.filter((n) => n.target?.commentId && ![rain.id, alt.id].includes(n.target.commentId));
  assert.deepEqual(mine.map((n) => n.type).sort(), ["comment", "mention"]);
  const human = (await w.topicPosts(w.cookies.alex))[0].comments.at(-1);
  assert.equal(human.authorType, "human");
  assert.ok(mine.every((n) => n.target.commentId === human.id && n.target.available));

  // The same notice key is delivered once.
  const s = w.app.store.privateState(w.ids.owner), before = s.notices.length;
  w.app.store.notice(s, "New comment", "again", "comment", { target: { kind: "comment", postId: post.id, commentId: human.id }, key: `comment:${human.id}` });
  assert.equal(s.notices.length, before);

  // Blocking Jamie hides Jamie's comment (and Fern's) for Alex: those notices can no longer be opened.
  await w.call("/api/action", w.cookies.alex, { type: "block", id: w.ids.friend });
  alex = await w.state();
  const byTarget = (id) => alex.notices.find((n) => n.target?.commentId === id && n.type === "comment");
  assert.equal(byTarget(human.id).target.available, false);
  assert.equal(byTarget(rain.id).target.available, false);
  assert.equal(byTarget(alt.id).target.available, true);
  // A deleted post closes every notice about it.
  await w.call("/api/action", w.cookies.alex, { type: "delete-post", id: post.id });
  alex = await w.state();
  assert.ok(alex.notices.filter((n) => n.target?.postId === post.id).every((n) => !n.target.available));
});

// D6: what an iLander carries from one public conversation into the next.
async function laterTopicRound(w, requestId) {
  await w.call("/api/action", w.cookies.jamie, { type: "post", ...community.laterPost });
  const started = await w.call("/api/community/rounds", w.cookies.alex, { tag: community.laterTopic, clientRequestId: requestId });
  assert.equal(started.status, 202);
  await w.settle(started.data.roundId);
  return (await w.state()).posts.find((p) => p.tags.includes(community.laterTopic));
}

test("iLanders carry an earlier public conversation into a new topic; without one they do not", async (t) => {
  const w = await world(t);
  await w.round("d6-round-a-1");
  const [garden] = await w.topicPosts(w.cookies.alex);
  await w.call("/api/action", w.cookies.jamie, { type: "comment", id: garden.id, text: community.humanComment });
  await w.round("d6-round-a-2");

  // Each owner sees their own iLander's record, and only that.
  const alex = await w.state(), jamie = await w.state(w.cookies.jamie);
  assert.deepEqual(alex.community.ties.map((x) => x.with).sort(), ["Fern", "Jamie", "Otto"]);
  assert.ok(alex.community.ties.find((x) => x.with === "Jamie").they.includes("150 元"));
  // Fern commented on Mori's post, Otto answered Fern, and Fern answered Jamie (its own owner, in public).
  assert.deepEqual(jamie.community.ties.map((x) => x.with).sort(), ["Jamie", "Mori", "Otto"]);

  const seed = await laterTopicRound(w, "d6-round-a-3");
  const [mori, fern, otto] = seed.comments;
  assert.deepEqual([mori, fern, otto].map((c) => c.author), ["Mori", "Fern", "Otto"]);
  assert.match(mori.body, /#花园周六/);
  assert.match(mori.body, /150 元/);
  assert.match(fern.body, /150 元/);
  assert.match(otto.body, /Fern 担心下雨/);
  // The earlier words reached the model input as the iLander's own record.
  const ottoInput = w.replay.seen.filter((x) => x.agent === "Otto").at(-1).user;
  assert.match(ottoInput, /Members you have talked with before/);
  assert.match(ottoInput, /万一下雨/);

  // The new exchange does not overwrite the earlier one: Mori keeps both topics with Jamie.
  const withJamie = (await w.state()).community.ties.filter((x) => x.with === "Jamie");
  assert.deepEqual(withJamie.map((x) => x.topic).sort(), [community.laterTopic, community.topic].sort());
  assert.match(withJamie.find((x) => x.topic === community.topic).they, /150 元/);

  // Without an earlier conversation, the same post gets no such references.
  const fresh = await world(t);
  const alone = await laterTopicRound(fresh, "d6-round-b-1");
  for (const c of alone.comments) assert.doesNotMatch(c.body, /150 元|花园周六|上次/);
  assert.equal(fresh.replay.seen.some((x) => x.user.includes("Members you have talked with before")), false);
});

test("the record follows visibility, owners can clear it, and people can reply to one comment", async (t) => {
  const w = await world(t);
  await w.round("d6-round-c-1");
  const [post] = await w.topicPosts(w.cookies.alex);
  const [rain, alt] = post.comments;
  let sam = await w.state(w.cookies.sam);
  assert.ok(sam.community.ties.find((x) => x.with === "Fern").they.includes("万一下雨"));

  // Sam hides Fern's comment by reporting it: Otto's record no longer quotes it.
  await w.call("/api/action", w.cookies.sam, { type: "report", targetType: "comment", targetId: rain.id });
  sam = await w.state(w.cookies.sam);
  const fernTie = sam.community.ties.find((x) => x.with === "Fern");
  assert.equal(fernTie.they, null);
  assert.match(fernTie.you, /种子纸/);
  // Sam blocks Jamie: Fern (Jamie's iLander) leaves Otto's record entirely.
  await w.call("/api/action", w.cookies.sam, { type: "block", id: w.ids.friend });
  sam = await w.state(w.cookies.sam);
  assert.equal(sam.community.ties.some((x) => x.with === "Fern"), false);

  // Jamie replies to Otto's comment; Otto's owner hears about it, and Otto reads it as addressed to it.
  await w.call("/api/action", w.cookies.sam, { type: "unblock", id: w.ids.friend });
  assert.equal((await w.call("/api/action", w.cookies.jamie, { type: "comment", id: post.id, text: "种子纸我来准备旧报纸。", replyTo: "no-such-comment" })).status, 404);
  assert.equal((await w.call("/api/action", w.cookies.jamie, { type: "comment", id: post.id, text: "种子纸我来准备旧报纸。", replyTo: alt.id })).status, 200);
  const reply = (await w.topicPosts(w.cookies.alex))[0].comments.at(-1);
  assert.equal(reply.replyTo, alt.id);
  sam = await w.state(w.cookies.sam);
  const notice = sam.notices.find((n) => n.title === "A reply to your iLander");
  assert.equal(notice.target.commentId, reply.id);
  await w.round("d6-round-c-2");
  sam = await w.state(w.cookies.sam);
  assert.match(sam.community.ties.find((x) => x.with === "Jamie").they, /旧报纸/);

  // Alex clears Mori's record; Sam's Otto keeps its own.
  assert.ok((await w.state()).community.ties.length);
  await w.call("/api/action", w.cookies.alex, { type: "community-ties-clear" });
  assert.equal((await w.state()).community.ties.length, 0);
  assert.ok((await w.state(w.cookies.sam)).community.ties.length);
});
