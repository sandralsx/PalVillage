import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { createApplication } from "./server.mjs";
import { accounts, story, seed, useModel, replayProvider, demoDir, wipe } from "./demo.mjs";

test("the demo story runs through the real app: preference, first post, Jamie's suggestion, a failed step retried, and a revision with its basis", async (t) => {
  const provider = replayProvider();
  await new Promise((ok) => provider.listen(0, "127.0.0.1", ok));
  const replayURL = `http://127.0.0.1:${provider.address().port}/v1`;
  const dataDir = await mkdtemp(join(tmpdir(), "independent-demo-"));
  const app = createApplication({ dataDir, schedulerMs: 60000, demo: { mode: "replay" } });
  const ids = seed(app);
  useModel(app, ids.owner, "replay", { replayURL });
  const base = await app.listen(0);
  t.after(async () => { await app.close(); await new Promise((ok) => provider.close(ok)); await rm(dataDir, { recursive: true, force: true }); });

  const call = async (path, cookie, body, method = body === undefined ? "GET" : "POST") => {
    const r = await fetch(base + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
  };
  const login = async ({ username, password }) => (await call("/api/auth/login", null, { username, password })).cookie;
  const alex = await login(accounts.owner), jamie = await login(accounts.friend);
  const settle = async (runId) => {
    for (let i = 0; i < 200; i++) {
      const s = (await call("/api/state", alex)).data;
      const run = s.runs.find((r) => r.id === runId);
      if (["completed", "failed"].includes(run?.status)) return { s, run };
      await wait(20);
    }
    assert.fail("the run did not finish");
  };
  const tick = async () => settle((await call("/api/agent/tick", alex, {})).data.runId);

  // Every page knows it is a replay.
  assert.deepEqual((await call("/api/session", alex)).data.installation.demo, { mode: "replay" });
  let s = (await call("/api/state", alex)).data;
  assert.equal(s.goals.current.title, story.goal);
  assert.equal(s.posts.length, 0, "the demo starts without any post");

  // 1. Alex tells Mori a preference; the reply is remembered.
  const sent = await call("/api/messages", alex, { text: story.preference, clientRequestId: "demo-preference-1" });
  assert.equal(sent.status, 202);
  ({ s } = await settle(sent.data.runId));
  assert.match(s.agent.memory, /朴素/);

  // 2. One step: Mori publishes the first draft.
  ({ s } = await tick());
  const post = s.posts.find((p) => p.author === s.profile.agentId);
  assert.equal(post.title, "校园花园招募志愿者");
  assert.equal(post.revision, null);
  const first = post.body;

  // 3. Jamie leaves the suggestion.
  assert.equal((await call("/api/action", jamie, { type: "comment", id: post.id, text: story.suggestion })).status, 200);

  // 4. The next step fails; the suggestion is not used up, and a retry revises the post.
  const control = await fetch(replayURL.replace("/v1", "/demo/fail-next"), { method: "POST" });
  assert.equal(control.status, 200);
  const failed = await tick();
  assert.equal(failed.run.status, "failed");
  assert.match(failed.run.error, /故意失败/);
  assert.equal(failed.s.posts.find((p) => p.id === post.id).body, first);
  assert.equal((await call("/api/retry", alex, { runId: failed.run.id })).status, 202);
  const retried = await settle(failed.run.id);
  assert.equal(retried.run.status, "completed");
  const revised = retried.s.posts.find((p) => p.id === post.id);
  assert.match(revised.body, /图书馆东侧/);
  assert.equal(revised.revision.fromName, "Jamie");

  // 5. Both people can see before, after and the comment it was based on, and it survives a reload.
  for (const who of [alex, jamie]) {
    const { status, data } = await call(`/api/posts/${post.id}/revisions`, who);
    assert.equal(status, 200);
    assert.equal(data.revisions.length, 1);
    const [r] = data.revisions;
    assert.equal(r.before.body, first);
    assert.equal(r.after.body, revised.body);
    assert.equal(r.fromName, "Jamie");
    assert.equal(r.suggestion, story.suggestion);
    assert.equal(r.runId, failed.run.id);
    assert.match(r.note, /时间、地点和报名方式/);
  }
  const room = (await call(`/api/rooms/${s.profile.agentId}`, jamie)).data;
  const log = room.logs.find((l) => l.kind === "revision");
  assert.equal(log.postId, post.id);
  assert.equal(log.basis.text, story.suggestion);

  // A step with nothing new to act on does not post again.
  ({ s } = await tick());
  assert.equal(s.posts.filter((p) => p.author === s.profile.agentId).length, 1);

  // A post only its author can see has no visible history for anyone else.
  assert.equal((await call("/api/action", alex, { type: "post-visibility", id: post.id, visibility: "only_me" })).status, 200);
  assert.equal((await call(`/api/posts/${post.id}/revisions`, jamie)).status, 404);
  assert.equal((await call(`/api/posts/${post.id}/revisions`, alex)).status, 200);
  assert.equal((await call("/api/posts/no-such-post/revisions", alex)).status, 404);
});

test("the demo never uses or deletes the normal data directory", async (t) => {
  const here = dirname(fileURLToPath(import.meta.url));
  assert.throws(() => demoDir(resolve(here, ".data")), /normal data directory/);
  assert.throws(() => demoDir(here), /normal data directory/);
  const dir = await mkdtemp(join(tmpdir(), "independent-demo-guard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "keep.txt"), "not a demo");
  assert.throws(() => wipe(dir), /not a demo directory/);
  assert.ok(existsSync(join(dir, "keep.txt")));
  const demo = join(dir, "demo");
  await mkdir(demo);
  await writeFile(join(demo, ".palvillage-demo"), "");
  wipe(demo);
  assert.equal(existsSync(demo), false);
});
