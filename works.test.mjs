import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createApplication } from "./server.mjs";
import { accounts, story, seed, useModel, replayProvider } from "./demo.mjs";
import { cleanPlan, planMarkdown } from "./works.mjs";

async function world(t, provider = replayProvider()) {
  await new Promise((ok) => provider.listen(0, "127.0.0.1", ok));
  const replayURL = `http://127.0.0.1:${provider.address().port}/v1`;
  const dataDir = await mkdtemp(join(tmpdir(), "independent-works-"));
  let app = createApplication({ dataDir, schedulerMs: 60000 });
  const ids = seed(app);
  useModel(app, ids.owner, "replay", { replayURL });
  let base = await app.listen(0);
  t.after(async () => { await app.close(); await new Promise((ok) => provider.close(ok)); await rm(dataDir, { recursive: true, force: true }); });
  const call = async (path, cookie, body, method = body === undefined ? "GET" : "POST") => {
    const r = await fetch(base + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const type = r.headers.get("content-type") || "";
    return { status: r.status, headers: r.headers, data: type.startsWith("application/json") && !r.headers.get("content-disposition") ? await r.json() : await r.text(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
  };
  const login = async ({ username, password }) => (await call("/api/auth/login", null, { username, password })).cookie;
  const alex = await login(accounts.owner), jamie = await login(accounts.friend);
  const settle = async (runId) => {
    for (let i = 0; i < 200; i++) {
      const run = (await call("/api/state", alex)).data.runs.find((r) => r.id === runId);
      if (["completed", "failed"].includes(run?.status)) return run;
      await wait(20);
    }
    assert.fail("the run did not finish");
  };
  return { call, alex, jamie, settle, replayURL, ids, app, restart: async () => { await app.close(); app = createApplication({ dataDir, schedulerMs: 60000 }); base = await app.listen(0); } };
}

test("a request becomes a saved plan, feedback makes version 2, both download with their source, and only the owner sees them", async (t) => {
  const { call, alex, jamie, settle } = await world(t);
  assert.equal((await call("/api/works", alex, { request: { audience: "没有名字" }, clientRequestId: "work-no-name-1" })).status, 400);
  const started = await call("/api/works", alex, { request: story.request, clientRequestId: "work-open-day-1" });
  assert.equal(started.status, 202);
  // The same request again is the same work and run; different content under that ID is refused.
  assert.deepEqual((await call("/api/works", alex, { request: story.request, clientRequestId: "work-open-day-1" })).data, { ...started.data, fresh: false });
  assert.equal((await call("/api/works", alex, { request: { name: "别的活动" }, clientRequestId: "work-open-day-1" })).status, 409);
  assert.equal((await settle(started.data.runId)).status, "completed");

  const listed = (await call("/api/state", alex)).data.works;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].latest.status, "completed");
  assert.equal(listed[0].title, story.request.name);
  let work = (await call(`/api/works/${started.data.workId}`, alex)).data;
  assert.equal(work.versions.length, 1);
  assert.deepEqual(work.request, story.request);
  assert.deepEqual(work.versions[0].source, { kind: "request" });
  assert.equal(work.versions[0].plan.when, story.request.when);
  assert.equal(work.versions[0].plan.where, story.request.where);
  assert.match(work.versions[0].plan.recruitCopy, /图书馆东侧的小花园/);
  assert.equal(work.versions[0].model, "demo-replay");
  assert.equal(work.versions[0].runId, started.data.runId);

  // Another request gets its own result, in the page and in the file.
  const reading = { name: "读书会线上分享", audience: "文学社成员", when: "周三晚上 8:00", where: "线上会议室" };
  const other = await call("/api/works", alex, { request: reading, clientRequestId: "work-reading-1" });
  await settle(other.data.runId);
  const otherWork = (await call(`/api/works/${other.data.workId}`, alex)).data;
  assert.equal(otherWork.title, reading.name);
  assert.equal(otherWork.versions[0].plan.where, reading.where);
  const otherFile = (await call(`/api/works/${other.data.workId}/versions/1/download?format=md`, alex)).data;
  assert.match(otherFile, /周三晚上 8:00/);
  assert.doesNotMatch(otherFile, /图书馆/);

  // Feedback makes version 2 from version 1.
  const revised = await call(`/api/works/${work.id}/versions`, alex, { feedback: story.planFeedback, clientRequestId: "work-open-day-2" });
  assert.equal(revised.status, 202);
  await settle(revised.data.runId);
  work = (await call(`/api/works/${work.id}`, alex)).data;
  assert.equal(work.versions.length, 2);
  const [v1, v2] = work.versions;
  assert.deepEqual(v2.source, { kind: "feedback", basedOn: 1, feedback: story.planFeedback });
  assert.match(v2.plan.changes, /150/);
  assert.ok(v2.plan.risks.some((r) => r.includes("下雨")));
  assert.equal(v2.plan.budget[0].cost, "150 元以内");
  assert.doesNotMatch(v2.plan.summary, /300 元/);
  assert.equal(v1.plan.budget[0].cost, "300 元以内", "version 1 is kept as it was");
  assert.ok(!v1.plan.risks.some((r) => r.includes("下雨")));

  // Files come from the stored versions.
  const json = await call(`/api/works/${work.id}/versions/2/download?format=json`, alex);
  assert.equal(json.status, 200);
  assert.match(json.headers.get("content-disposition"), /attachment; filename="event-plan-.*-v2\.json"/);
  const record = JSON.parse(json.data);
  assert.equal(record.version, 2);
  assert.equal(record.runId, revised.data.runId);
  assert.deepEqual(record.source, v2.source);
  assert.deepEqual(record.request, story.request);
  assert.deepEqual(record.plan, v2.plan);
  const md = await call(`/api/works/${work.id}/versions/1/download?format=md`, alex);
  assert.equal(md.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.ok(md.data.startsWith(`# ${v1.plan.title}\n`));
  assert.match(md.data, /## 活动安排/);
  assert.match(md.data, /## 招募文案/);
  assert.match(md.data, /- 活动名称: 校园花园开放日/);
  assert.match(md.data, /来源：上面的需求/);
  assert.match(md.data, /300 元以内/);
  // Version 1's file is unchanged by version 2.
  assert.doesNotMatch(md.data, /150 元/);
  assert.equal((await call(`/api/works/${work.id}/versions/3/download?format=md`, alex)).status, 404);
  assert.equal((await call(`/api/works/${work.id}/versions/1/download?format=exe`, alex)).status, 400);

  // Jamie cannot see, download or change Alex's work, and has none of their own.
  assert.equal((await call(`/api/works/${work.id}`, jamie)).status, 404);
  assert.equal((await call(`/api/works/${work.id}/versions/1/download?format=md`, jamie)).status, 404);
  assert.equal((await call(`/api/works/${work.id}/versions`, jamie, { feedback: "x", clientRequestId: "jamie-try-1" })).status, 404);
  assert.deepEqual((await call("/api/state", jamie)).data.works, []);
});

test("a failed plan keeps its version for a retry, blocks a new version until then, and survives a restart", async (t) => {
  const { call, alex, settle, replayURL, restart } = await world(t);
  await fetch(replayURL.replace("/v1", "/demo/fail-next"), { method: "POST" });
  const started = await call("/api/works", alex, { request: story.request, clientRequestId: "work-fail-1" });
  const failed = await settle(started.data.runId);
  assert.equal(failed.status, "failed");
  let summary = (await call("/api/state", alex)).data.works[0];
  assert.equal(summary.latest.status, "failed");
  assert.equal(summary.finishedVersions, 0);
  assert.equal((await call(`/api/works/${started.data.workId}/versions/1/download?format=md`, alex)).status, 404);
  assert.equal((await call(`/api/works/${started.data.workId}/versions`, alex, { feedback: "改一下", clientRequestId: "work-fail-2" })).data.error.code, "work_busy");
  assert.equal((await call("/api/retry", alex, { runId: started.data.runId })).status, 202);
  assert.equal((await settle(started.data.runId)).status, "completed");
  const work = (await call(`/api/works/${started.data.workId}`, alex)).data;
  assert.equal(work.versions.length, 1, "the retry fills the same version");
  assert.equal(work.versions[0].runId, started.data.runId);

  await restart();
  const again = (await call(`/api/works/${started.data.workId}`, alex)).data;
  assert.equal(again.versions[0].plan.title, work.versions[0].plan.title);
});

test("an answer that is not a usable plan fails the run instead of saving it", async (t) => {
  const junk = createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "Sure! Here are some ideas for your event…" } }] }));
  });
  const { call, alex, settle } = await world(t, junk);
  const started = await call("/api/works", alex, { request: { name: "任何活动" }, clientRequestId: "work-junk-1" });
  const run = await settle(started.data.runId);
  assert.equal(run.status, "failed");
  assert.match(run.error, /usable plan/);
  assert.equal((await call(`/api/works/${started.data.workId}`, alex)).data.versions[0].plan, null);
});

test("plans are cleaned to their fields and rendered without breaking the Markdown table", () => {
  assert.equal(cleanPlan({ title: "Only a title" }), null);
  assert.equal(cleanPlan("text"), null);
  assert.equal(cleanPlan({ title: "No agenda", summary: "s" }), null);
  const plan = cleanPlan({ title: " A day ", summary: "s", agenda: [{ time: "9", item: "start" }, { item: "" }], budget: [{ item: "a|b", cost: 5 }], risks: ["r", 3], extra: "dropped", changes: "c" }, false);
  assert.deepEqual(plan, { title: "A day", summary: "s", audience: "", when: "", where: "", howToJoin: "", recruitCopy: "", agenda: [{ time: "9", item: "start" }], budget: [{ item: "a|b", cost: "5" }], goals: [], materials: [], risks: ["r"] });
  const md = planMarkdown({ plan, version: 1, workId: "w", runId: "r", generatedAt: "t", model: "m", request: { name: "A day", where: "Park" }, source: { kind: "request" } });
  assert.match(md, /\| a\\\|b \| 5 \|/);
  assert.match(md, /- Place: Park/);
  assert.match(md, /Source: the request above/);
});

test("a published plan takes Jamie's comment into the next version, and the post is revised with that comment as its basis", async (t) => {
  const { call, alex, jamie, settle, ids, app } = await world(t);
  const started = await call("/api/works", alex, { request: story.request, clientRequestId: "work-d4-0001" });
  // Nothing finished yet: nothing to publish.
  assert.equal((await call(`/api/works/${started.data.workId}/publish`, alex, {})).data.error.code, "work_busy");
  await settle(started.data.runId);
  const workId = started.data.workId;
  assert.equal((await call(`/api/works/${workId}/publish`, jamie, {})).status, 404, "only the owner publishes");
  const published = await call(`/api/works/${workId}/publish`, alex, {});
  assert.equal(published.status, 200);
  assert.equal(published.data.version, 1);
  assert.equal((await call(`/api/works/${workId}/publish`, alex, {})).data.error.code, "already_published");

  // Jamie sees it in World as Mori's post, marked as version 1 of a plan.
  let jamieState = (await call("/api/state", jamie)).data;
  const post = jamieState.posts.find((p) => p.id === published.data.postId);
  assert.equal(post.author, app.store.privateState(ids.owner).profile.agentId);
  assert.equal(post.workVersion, 1);
  assert.match(post.body, /图书馆东侧的小花园/);
  assert.equal((await call("/api/action", jamie, { type: "comment", id: post.id, text: story.planComment })).status, 200);
  assert.equal((await call("/api/action", alex, { type: "comment", id: post.id, text: "谢谢大家" })).status, 200);

  // Alex sees Jamie's comment (not their own) and writes version 2 from it.
  let work = (await call(`/api/works/${workId}`, alex)).data;
  assert.deepEqual(work.published.comments.map((c) => c.from), ["Jamie"]);
  const commentId = work.published.comments[0].id;
  const own = JSON.parse(app.store.db.prepare("SELECT comments_json FROM posts WHERE id=?").get(post.id).comments_json).find((c) => c.authorId === ids.owner).id;
  assert.equal((await call(`/api/works/${workId}/versions`, alex, { commentId: own, clientRequestId: "work-d4-own" })).status, 404, "your own comment is not someone's feedback");
  assert.equal((await call(`/api/works/${workId}/versions`, jamie, { commentId, clientRequestId: "work-d4-jamie" })).status, 404);
  const v2 = await call(`/api/works/${workId}/versions`, alex, { commentId, clientRequestId: "work-d4-0002" });
  assert.equal(v2.status, 202);
  assert.deepEqual((await call(`/api/works/${workId}/versions`, alex, { commentId, clientRequestId: "work-d4-0002" })).data, { ...v2.data, fresh: false }, "the same request again gets its first receipt");
  await settle(v2.data.runId);
  assert.equal((await call(`/api/works/${workId}/versions`, alex, { commentId, clientRequestId: "work-d4-0003" })).data.error.code, "comment_used");
  work = (await call(`/api/works/${workId}`, alex)).data;
  const second = work.versions[1];
  assert.deepEqual(second.source, { kind: "comment", basedOn: 1, feedback: story.planComment, from: "Jamie", commentId });
  assert.ok(second.plan.risks.some((r) => r.includes("下雨")));
  assert.equal(second.plan.budget[0].cost, "150 元以内");
  assert.equal(work.published.comments[0].usedFor, 2);
  assert.equal(work.published.version, 1, "the post still shows version 1 until it is updated");
  const md = await call(`/api/works/${workId}/versions/2/download?format=md`, alex);
  assert.match(md.data, /来源：Jamie 在世界里对第 1 版的留言/);

  // The post moves to version 2, as a revision based on Jamie's comment.
  assert.equal((await call(`/api/works/${workId}/post`, jamie, {})).status, 404);
  const updated = await call(`/api/works/${workId}/post`, alex, {});
  assert.deepEqual(updated.data, { postId: post.id, version: 2 });
  assert.equal((await call(`/api/works/${workId}/post`, alex, {})).data.error.code, "up_to_date");
  const revisions = (await call(`/api/posts/${post.id}/revisions`, jamie)).data;
  assert.equal(revisions.revisions.length, 1);
  assert.equal(revisions.revisions[0].fromName, "Jamie");
  assert.equal(revisions.revisions[0].suggestion, story.planComment);
  assert.equal(revisions.revisions[0].runId, v2.data.runId);
  jamieState = (await call("/api/state", jamie)).data;
  assert.equal(jamieState.posts.find((p) => p.id === post.id).workVersion, 2);
  assert.match(jamieState.posts.find((p) => p.id === post.id).body, /150 元以内/);
  assert.ok(jamieState.notices.some((n) => n.title === "Your suggestion was used"));

  // Mori's own reflection never offers or rewrites the plan's post.
  const tick = await call("/api/agent/tick", alex, {});
  await settle(tick.data.runId);
  assert.equal(app.store.db.prepare("SELECT COUNT(*) AS n FROM agent_feedback WHERE post_id=?").get(post.id).n, 0);
  assert.equal(app.store.db.prepare("SELECT COUNT(*) AS n FROM post_revisions WHERE post_id=?").get(post.id).n, 1);

  // Deleting the post unpublishes the plan; it can be published again.
  assert.equal((await call("/api/action", alex, { type: "delete-post", id: post.id })).status, 200);
  assert.equal((await call(`/api/works/${workId}`, alex)).data.published, null);
  assert.equal((await call(`/api/works/${workId}/publish`, alex, {})).data.version, 2);
});
