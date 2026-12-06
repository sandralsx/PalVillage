import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createApplication } from "./server.mjs";
import { roomView } from "./room.mjs";

test("a real suggestion on a public post reaches the next reflection, the post is revised, and the room shows why", async (t) => {
  const prompts = [];
  // The mock model posts once, then revises the post the first time it is offered feedback.
  const mock = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const last = JSON.parse(raw).messages.at(-1).content;
    prompts.push(last);
    const offered = last.includes("Comments: ") ? JSON.parse(last.slice(last.indexOf("Comments: ") + 10)) : [];
    const result = offered.length
      ? {
          reply: "Jamie is right, the ending was rushed.",
          revision: { feedbackId: offered[0].feedbackId, postId: offered[0].postId, title: "Rain poem (revised)", body: "Rain on the roof,\nand a slower ending #poem", note: "Slowed down the ending as suggested." },
        }
      : prompts.length === 1
        ? { reply: "I wrote a poem.", post: { title: "Rain poem", body: "Rain on the roof. The end. #poem" } }
        : { reply: "A quiet step." };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
  });
  await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
  const dataDir = await mkdtemp(join(tmpdir(), "independent-feedback-"));
  const app = createApplication({ dataDir, schedulerMs: 60000 });
  const base = await app.listen(0);
  t.after(async () => { await app.close(); await new Promise((ok) => mock.close(ok)); await rm(dataDir, { recursive: true, force: true }); });

  const call = async (path, cookie, body, method = body === undefined ? "GET" : "POST") => {
    const r = await fetch(base + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
  };
  const register = async (username, name) => (await call("/api/auth/register", null, { username, password: "testing-password-123", name })).cookie;
  const owner = await register("owner", "Alex"), jamie = await register("jamie", "Jamie"), kim = await register("kim", "Kim");
  assert.equal((await call("/api/model", owner, { baseURL: `http://127.0.0.1:${mock.address().port}/v1`, model: "mock" }, "PUT")).status, 200);
  const tick = async () => {
    const { data } = await call("/api/agent/tick", owner, {});
    for (let i = 0; i < 100; i++) {
      const s = (await call("/api/state", owner)).data;
      if (s.runs.some((r) => r.id === data.runId && r.status === "completed")) return s;
      await wait(20);
    }
    assert.fail("tick did not finish");
  };

  let s = await tick();
  const post = s.posts.find((p) => p.title === "Rain poem");
  assert.ok(post, "the agent published a poem");
  const agentId = s.profile.agentId;

  await call("/api/action", jamie, { type: "comment", id: post.id, text: "Lovely, but the ending feels rushed. Slow it down?" });
  await call("/api/action", kim, { type: "comment", id: post.id, text: "More rain please" });
  await call("/api/action", owner, { type: "comment", id: post.id, text: "My own note does not count" });

  s = await tick();
  const offeredPrompt = prompts.at(-1);
  assert.ok(offeredPrompt.includes("the ending feels rushed"), "the reflection read Jamie's suggestion");
  assert.ok(offeredPrompt.includes("More rain please"));
  assert.ok(!offeredPrompt.includes("My own note"), "the owner's own comment is not feedback");

  const revised = s.posts.find((p) => p.id === post.id);
  assert.equal(revised.title, "Rain poem (revised)");
  assert.equal(revised.body, "Rain on the roof,\nand a slower ending #poem");
  assert.equal(revised.comments.length, 3, "comments stay on the revised post");
  assert.equal(revised.revision.fromName, "Jamie");
  assert.equal(revised.revision.note, "Slowed down the ending as suggested.");

  const store = app.store,
    jamieId = (await call("/api/state", jamie)).data.profile.id;
  const publicLog = roomView(store, jamieId, agentId).logs.find((l) => l.kind === "revision");
  assert.equal(publicLog.title, "Revised “Rain poem (revised)” after Jamie's suggestion");
  assert.equal(publicLog.basis.from, "Jamie");
  assert.ok(publicLog.basis.text.includes("ending feels rushed"));
  assert.equal(publicLog.postId, post.id);
  const ownerLogs = roomView(store, s.profile.id, agentId).logs;
  const readLog = ownerLogs.find((l) => l.kind === "feedback");
  assert.equal(readLog.visibility, "private");
  assert.deepEqual(readLog.basis.map((b) => b.from), ["Kim"], "the suggestion it did not use is logged as read");
  assert.ok((await call("/api/state", jamie)).data.notices.some((n) => n.title === "Your suggestion was used"));

  // Feedback is read once: the next reflection is not offered it again.
  await tick();
  assert.ok(!prompts.at(-1).includes("Comments: "));
});

test("a failed reflection offers the same feedback again, and revisions can only touch the offered post", async (t) => {
  const { Store } = await import("./store.mjs");
  const dir = await mkdtemp(join(tmpdir(), "independent-feedback-store-"));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const owner = store.register({ username: "owner", password: "local-test-only", name: "Alex" });
  const jamie = store.register({ username: "jamie", password: "local-test-only", name: "Jamie" });
  store.db.prepare("UPDATE users SET model_json=? WHERE id=?").run(JSON.stringify({ baseURL: "http://127.0.0.1:9/v1", model: "m", dailyCallLimit: 20 }), owner);
  let n = 0;
  const start = () => {
    const accepted = store.acceptMessage(owner, "", `fb-run-${++n}-x`, "autonomous");
    return store.startRun(owner, accepted.receipt.runId);
  };
  let run = start();
  store.finishRun(owner, run.id, { reply: "x", post: { title: "Sketch", body: "A sketch." }, usage: {} }, run.callId);
  const other = start();
  store.finishRun(owner, other.id, { reply: "y", post: { title: "Other", body: "Another." }, usage: {} }, other.callId);
  const [sketch, second] = ["Sketch", "Other"].map((t) => store.state(owner).posts.find((p) => p.title === t));
  store.action(jamie, { type: "comment", id: sketch.id, text: "Add colour?" });

  run = start();
  assert.equal(run.state.feedback.length, 1);
  store.failRun(owner, run.id, "provider down");
  run = start();
  assert.equal(run.state.feedback.length, 1, "offered again after a failure");
  // A revision pointing at a different post than the feedback is ignored.
  store.finishRun(owner, run.id, { reply: "z", revision: { feedbackId: run.state.feedback[0].feedbackId, postId: second.id, title: "Hacked", body: "x" }, usage: {} }, run.callId);
  assert.equal(store.state(owner).posts.find((p) => p.id === second.id).title, "Other");
  assert.equal(store.state(owner).posts.find((p) => p.id === sketch.id).revision, null);
  run = start();
  assert.equal(run.state.feedback.length, 0, "read feedback is not offered again");
});
