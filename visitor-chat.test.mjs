import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createApplication } from "./server.mjs";
import { existsSync } from "node:fs";
import { createBackup, verifyFolder } from "./backup.mjs";
import { cleanupUploads, readMedia } from "./community.mjs";
import { deleteAccount } from "./safety.mjs";
import { Store } from "./store.mjs";

async function fixture(t, { reply } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "independent-visitor-test-"));
  const calls = [];
  const mock = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw);
    calls.push(input);
    if (reply && (await reply({ res, input, n: calls.length }))) return;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ reply: `Agent reply ${calls.length}`, memory: "VISITOR-WRITE-ATTEMPT", goal: { title: "Visitor goal" } }) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });
  await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
  const app = createApplication({ dataDir: directory, schedulerMs: 20, modelTimeoutMs: 3000 });
  const base = await app.listen(0);
  t.after(async () => {
    await app.close();
    await new Promise((ok) => mock.close(ok));
    await rm(directory, { recursive: true, force: true });
  });
  const api = async (path, { cookie, method = "GET", body } = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json(), cookie: response.headers.get("set-cookie")?.split(";")[0] };
  };
  const register = async (username) => {
    const r = await api("/api/auth/register", { method: "POST", body: { username, password: "testing-password-123", name: username, agentName: username + " Agent" } });
    assert.equal(r.status, 201);
    return { cookie: r.cookie, id: r.data.user.id, agentId: r.data.user.agentId };
  };
  const configure = (user, extra = {}) =>
    api("/api/model", { method: "PUT", cookie: user.cookie, body: { baseURL: `http://127.0.0.1:${mock.address().port}/v1`, model: "mock-model", ...extra } });
  const state = async (user) => (await api("/api/state", { cookie: user.cookie })).data;
  const until = async (user, check) => {
    for (let i = 0; i < 150; i++) {
      const s = await state(user);
      if (check(s)) return s;
      await wait(20);
    }
    assert.fail("state did not reach the expected condition");
  };
  const upload = (user, bytes) => fetch(base + "/api/uploads", { method: "POST", headers: { Cookie: user.cookie, "Content-Type": "application/octet-stream" }, body: bytes }).then(async (r) => ({ status: r.status, data: await r.json() }));
  const media = (user, id) => fetch(`${base}/api/media/${id}`, { headers: { Cookie: user.cookie } }).then((r) => r.status);
  return { app, api, register, configure, state, until, calls, upload, media };
}

test("a visitor chats with someone's agent after accepting the notice; the owner pays and can review", async (t) => {
  const f = await fixture(t);
  const owner = await f.register("owner"), visitor = await f.register("visitor"), third = await f.register("third");
  // Private owner data that must never reach the visitor's prompt or state.
  const s = f.app.store.privateState(owner.id);
  s.agent.memory = "OWNER-PRIVATE-MEMORY";
  s.messages.push({ id: "m1", from: "you", text: "OWNER-PRIVATE-CHAT", status: "sent", createdAt: new Date().toISOString() });
  f.app.store.save(owner.id, s);
  await f.configure(owner, { persona: "Warm and witty.", publicIntro: "I love tea." });
  const path = `/api/agents/${owner.agentId}/visitor-thread`;

  // Closed by default.
  assert.equal((await f.state(visitor)).people.find((p) => p.id === owner.agentId).acceptsVisitors, false);
  assert.equal((await f.api(path + "/disclosure", { method: "POST", cookie: visitor.cookie, body: { version: 1 } })).data.error.code, "visitor_chat_closed");
  await f.configure(owner, { visitorChatEnabled: true });
  assert.equal((await f.state(visitor)).people.find((p) => p.id === owner.agentId).acceptsVisitors, true);

  // The notice must be accepted, at the current version, before any message.
  const early = await f.api(path + "/messages", { method: "POST", cookie: visitor.cookie, body: { text: "hi", clientRequestId: "visitor-req-001" } });
  assert.equal(early.data.error.code, "disclosure_required");
  assert.equal((await f.api(path + "/disclosure", { method: "POST", cookie: visitor.cookie, body: { version: 0 } })).data.error.code, "disclosure_outdated");
  assert.equal((await f.api(path + "/disclosure", { method: "POST", cookie: visitor.cookie, body: { version: 1 } })).status, 200);
  assert.equal((await f.api(`/api/agents/${visitor.agentId}/visitor-thread/disclosure`, { method: "POST", cookie: visitor.cookie, body: { version: 1 } })).data.error.code, "own_agent");

  const sent = await f.api(path + "/messages", { method: "POST", cookie: visitor.cookie, body: { text: "Hello there!", clientRequestId: "visitor-req-001" } });
  assert.equal(sent.status, 202);
  const repeat = await f.api(path + "/messages", { method: "POST", cookie: visitor.cookie, body: { text: "Hello there!", clientRequestId: "visitor-req-001" } });
  assert.equal(repeat.data.messageId, sent.data.messageId, "a resend is idempotent");
  const done = await f.until(visitor, (v) => v.visitorThreads[0]?.messages.some((m) => m.role === "agent"));
  const thread = done.visitorThreads[0];
  assert.deepEqual(thread.messages.map((m) => [m.role, m.status]), [["visitor", "sent"], ["agent", "complete"]]);
  assert.equal(thread.agentName, "owner Agent");
  assert.equal(thread.unread, 1);
  assert.equal(f.calls.length, 1);

  // The prompt carries persona, public intro and this thread only.
  const prompt = JSON.stringify(f.calls[0].messages);
  assert.match(prompt, /Warm and witty/);
  assert.match(prompt, /I love tea/);
  assert.match(prompt, /may read this conversation/);
  for (const secret of ["OWNER-PRIVATE-MEMORY", "OWNER-PRIVATE-CHAT"]) assert.equal(prompt.includes(secret), false);
  assert.equal(JSON.stringify(done).includes("OWNER-PRIVATE"), false);

  // The reply counts against the owner, and cannot change the owner's agent.
  const ownerState = await f.state(owner);
  assert.equal(f.app.store.db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE user_id=?").get(owner.id).n, 1);
  assert.equal(f.app.store.db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE user_id=?").get(visitor.id).n, 0);
  assert.equal(ownerState.agent.memory, "OWNER-PRIVATE-MEMORY");
  assert.equal(ownerState.goals.current, null);
  assert.equal(ownerState.runs.length, 0, "visitor replies stay out of the owner's own chat runs");
  assert.equal(ownerState.agentThreads.length, 1);
  assert.equal(ownerState.agentThreads[0].visitorName, "visitor");
  assert.equal(ownerState.agentThreads[0].unread, 1);
  assert.ok(ownerState.notices.some((n) => n.type === "visitor"));

  // Read markers, and nobody else can see or act on the thread.
  await f.api(`/api/me/agent-threads/${ownerState.agentThreads[0].id}/read`, { method: "POST", cookie: owner.cookie, body: {} });
  assert.equal((await f.state(owner)).agentThreads[0].unread, 0);
  await f.api(path + "/read", { method: "POST", cookie: visitor.cookie, body: {} });
  assert.equal((await f.state(visitor)).visitorThreads[0].unread, 0);
  const outsider = await f.state(third);
  assert.equal(outsider.visitorThreads.length + outsider.agentThreads.length, 0);
  assert.equal(JSON.stringify(outsider).includes("Hello there!"), false);
  const threadId = ownerState.agentThreads[0].id;
  assert.equal((await f.api(`/api/me/agent-threads/${threadId}`, { cookie: third.cookie })).status, 404);
  assert.equal((await f.api(`/api/me/agent-threads/${threadId}/block`, { method: "POST", cookie: visitor.cookie, body: { blocked: true } })).status, 404);
  assert.equal((await f.api(`/api/me/agent-threads/${threadId}`, { cookie: owner.cookie })).data.thread.messages.length, 2);

  // Blocking stops new messages; reports are recorded.
  assert.equal((await f.api(`/api/me/agent-threads/${threadId}/block`, { method: "POST", cookie: owner.cookie, body: { blocked: true } })).status, 200);
  assert.equal((await f.state(visitor)).visitorThreads[0].blocked, true);
  const blocked = await f.api(path + "/messages", { method: "POST", cookie: visitor.cookie, body: { text: "Again", clientRequestId: "visitor-req-002" } });
  assert.equal(blocked.status, 403);
  await f.api(`/api/me/agent-threads/${threadId}/report`, { method: "POST", cookie: owner.cookie, body: { reason: "spam" } });
  assert.equal(f.app.store.db.prepare("SELECT COUNT(*) AS n FROM reports WHERE target_user_id=?").get(visitor.id).n, 1);
});

test("visitor limits protect the owner's quota and failed replies can be retried", async (t) => {
  let failNext = false;
  const f = await fixture(t, {
    reply: async ({ res }) => {
      if (!failNext) return false;
      failNext = false;
      await wait(200);
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "OWNER-PROVIDER-DETAIL" } }));
      return true;
    },
  });
  const owner = await f.register("owner"), visitor = await f.register("visitor"), second = await f.register("second");
  await f.configure(owner, { visitorChatEnabled: true, dailyCallLimit: 20, visitorDailyLimit: 2 });
  const path = `/api/agents/${owner.agentId}/visitor-thread`;
  for (const user of [visitor, second])
    await f.api(path + "/disclosure", { method: "POST", cookie: user.cookie, body: { version: 1 } });
  const say = (user, n, text = `message ${n}`) =>
    f.api(path + "/messages", { method: "POST", cookie: user.cookie, body: { text, clientRequestId: `visitor-limit-${user.id.slice(0, 8)}-${n}` } });

  // One reply at a time per thread.
  failNext = true;
  assert.equal((await say(visitor, 1)).status, 202);
  assert.equal((await say(visitor, 2)).data.error.code, "reply_pending");
  let v = await f.until(visitor, (s) => s.visitorThreads[0]?.messages.some((m) => m.status === "failed"));
  const failed = v.visitorThreads[0].messages.find((m) => m.status === "failed");
  assert.equal(failed.error.includes("OWNER-PROVIDER-DETAIL"), false, "visitors never see the owner's provider errors");
  const retried = await f.api(path + "/retry", { method: "POST", cookie: visitor.cookie, body: { messageId: failed.id } });
  assert.equal(retried.status, 202);
  v = await f.until(visitor, (s) => s.visitorThreads[0].messages.some((m) => m.role === "agent"));
  assert.equal(v.visitorThreads[0].messages.find((m) => m.id === failed.id).status, "sent");

  // The owner's visitor reply limit (2 calls, counting the failed one) applies across visitors.
  await f.until(visitor, (s) => !s.visitorThreads[0].messages.some((m) => m.status === "pending"));
  const third = await say(second, 1);
  assert.equal(third.status, 429);
  assert.equal(third.data.error.code, "agent_unavailable");
  // Owner chat is unaffected by visitor caps.
  assert.equal((await f.api("/api/messages", { method: "POST", cookie: owner.cookie, body: { text: "Owner hello", clientRequestId: "owner-own-0001" } })).status, 202);
  // Visitor runs cannot be retried through the owner's own chat retry route.
  const visitorRun = f.app.store.db.prepare("SELECT id FROM runs WHERE kind='visitor_reply' LIMIT 1").get().id;
  assert.equal((await f.api("/api/retry", { method: "POST", cookie: owner.cookie, body: { runId: visitorRun } })).status, 404);
});

test("each visitor may send at most ten messages to one agent in 24 hours", async (t) => {
  const f = await fixture(t);
  const owner = await f.register("owner"), visitor = await f.register("visitor");
  await f.configure(owner, { visitorChatEnabled: true, dailyCallLimit: 100, visitorDailyLimit: 100 });
  const path = `/api/agents/${owner.agentId}/visitor-thread`;
  await f.api(path + "/disclosure", { method: "POST", cookie: visitor.cookie, body: { version: 1 } });
  for (let n = 1; n <= 10; n++) {
    assert.equal((await f.api(path + "/messages", { method: "POST", cookie: visitor.cookie, body: { text: `m${n}`, clientRequestId: `visitor-daily-${n}-x` } })).status, 202, `message ${n}`);
    await f.until(visitor, (s) => !s.visitorThreads[0].messages.some((m) => m.status === "pending"));
  }
  const over = await f.api(path + "/messages", { method: "POST", cookie: visitor.cookie, body: { text: "m11", clientRequestId: "visitor-daily-11-x" } });
  assert.equal(over.data.error.code, "visitor_daily_limit");
});

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(30, 7)]);
// An owner open to visitors, a visitor past the notice, and someone not in the conversation.
async function photoWorld(t, options) {
  const f = await fixture(t, options);
  const owner = await f.register("owner"), visitor = await f.register("visitor"), third = await f.register("third");
  await f.configure(owner, { visitorChatEnabled: true });
  const path = `/api/agents/${owner.agentId}/visitor-thread`;
  await f.api(path + "/disclosure", { method: "POST", cookie: visitor.cookie, body: { version: 1 } });
  const send = (body, user = visitor) => f.api(path + "/messages", { method: "POST", cookie: user.cookie, body });
  const idle = () => f.until(visitor, (v) => !v.visitorThreads[0].messages.some((m) => m.status === "pending"));
  const photo = async (user = visitor) => (await f.upload(user, png)).data.id;
  const file = (id) => join(f.app.store.directory, "uploads", id);
  return { ...f, owner, visitor, third, path, send, idle, photo, file };
}

test("a visitor's photo reaches the owner and the model, and nobody else", async (t) => {
  const w = await photoWorld(t);
  const s = w.app.store.privateState(w.owner.id);
  s.agent.memory = "OWNER-PRIVATE-MEMORY";
  w.app.store.save(w.owner.id, s);
  const id = await w.photo();
  assert.equal(await w.media(w.owner, id), 404, "before sending, only the uploader can read it");
  assert.equal(await w.media(w.visitor, id), 200);

  // Sent with a word. A resend of the same request is one message and one model call.
  const body = { text: "Look at this", media: [id], clientRequestId: "photo-req-0001" };
  const sent = await w.send(body);
  assert.equal(sent.status, 202);
  assert.equal((await w.send(body)).data.messageId, sent.data.messageId);
  assert.equal((await w.send({ ...body, text: "Other words" })).data.error.code, "idempotency_conflict");
  assert.equal((await w.send({ ...body, media: [] })).data.error.code, "idempotency_conflict");
  const after = await w.idle();
  assert.equal(after.visitorThreads[0].messages.filter((m) => m.role === "visitor").length, 1);
  assert.equal(w.calls.length, 1);

  // The model got the photo itself, and no private data.
  const last = w.calls[0].messages.at(-1);
  assert.equal(last.role, "user");
  assert.deepEqual(last.content[0], { type: "text", text: "Look at this" });
  assert.equal(last.content[1].type, "image_url");
  assert.equal(last.content[1].image_url.url, `data:image/png;base64,${png.toString("base64")}`);
  assert.ok(!JSON.stringify(w.calls[0].messages).includes("OWNER-PRIVATE-MEMORY"));

  // Both people in the conversation can read it; an outsider cannot, in any way.
  assert.equal(await w.media(w.visitor, id), 200);
  assert.equal(await w.media(w.owner, id), 200);
  assert.equal(await w.media(w.third, id), 404);
  assert.deepEqual((await w.state(w.owner)).agentThreads[0].messages[0].media, [id]);
  assert.ok(!JSON.stringify(await w.state(w.third)).includes(id));

  // The next message: only a note about the earlier photo goes to the model.
  await w.send({ text: "And another thing", clientRequestId: "photo-req-0002" });
  await w.until(w.visitor, () => w.calls.length === 2);
  await w.idle();
  const second = JSON.stringify(w.calls[1].messages);
  assert.ok(!second.includes("image_url"));
  assert.match(second, /A photo they shared earlier/);

  // A photo alone is a message too; nothing at all is not.
  assert.equal((await w.send({ media: [await w.photo()], clientRequestId: "photo-req-0003" })).status, 202);
  await w.until(w.visitor, () => w.calls.length === 3);
  await w.idle();
  assert.deepEqual(w.calls[2].messages.at(-1).content[0], { type: "text", text: "(a photo)" });
  assert.equal((await w.send({ text: " ", clientRequestId: "photo-req-0004" })).status, 400);
  assert.equal((await w.send({ media: [], clientRequestId: "photo-req-0005" })).status, 400);
});

test("only a visitor's own unused image can be sent, and a sent one cannot be reused elsewhere", async (t) => {
  const w = await photoWorld(t);
  const refused = async (body, user) => assert.equal((await w.send({ text: "hi", ...body }, user)).status, 400, JSON.stringify(body));
  await refused({ media: [await w.photo(w.third)], clientRequestId: "bad-req-0001" });
  await refused({ media: ["no-such-photo"], clientRequestId: "bad-req-0002" });
  await refused({ media: [await w.photo(), await w.photo()], clientRequestId: "bad-req-0003" });
  await refused({ media: "not-a-list", clientRequestId: "bad-req-0004" });
  // Used in a post already.
  const posted = await w.photo();
  w.app.store.action(w.visitor.id, { type: "post", title: "Mine", body: "x", media: [posted] });
  await refused({ media: [posted], clientRequestId: "bad-req-0005" });
  // A refused message leaves nothing behind.
  assert.equal(w.app.store.db.prepare("SELECT COUNT(*) AS n FROM agent_thread_messages").get().n, 0);

  // Sent in this conversation: no second message, post, chat or group can take it.
  const id = await w.photo();
  await w.send({ text: "One", media: [id], clientRequestId: "use-req-0001" });
  await w.idle();
  await refused({ media: [id], clientRequestId: "use-req-0002" });
  const store = w.app.store;
  assert.throws(() => store.action(w.visitor.id, { type: "post", title: "Again", body: "x", media: [id] }), (e) => e.code === "invalid_input");
  store.action(w.visitor.id, { type: "group-create", name: "Mine" });
  const group = store.state(w.visitor.id).groups[0].id;
  assert.throws(() => store.action(w.visitor.id, { type: "group-send", id: group, text: "x", media: [id], clientRequestId: "use-req-0003" }), (e) => e.code === "invalid_input");
  store.db.prepare("UPDATE users SET model_json=json_set(model_json,'$.baseURL','https://m.example/v1','$.model','m') WHERE id=?").run(w.visitor.id);
  assert.throws(() => store.acceptMessage(w.visitor.id, "hi", "use-req-0004", "chat", { attachments: [id] }), (e) => e.code === "invalid_input");
  assert.equal(await w.media(w.third, id), 404);
});

test("a model that cannot see photos is told so, its reply is marked, and failures can be retried", async (t) => {
  let down = false;
  const w = await photoWorld(t, {
    reply: async ({ res, input }) => {
      if (down) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "PROVIDER-DETAIL down" } }));
        return true;
      }
      if (!JSON.stringify(input.messages).includes("image_url")) return false;
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "PROVIDER-DETAIL image_url is not supported by this model" } }));
      return true;
    },
  });
  await w.send({ text: "See this", media: [await w.photo()], clientRequestId: "refuse-req-001" });
  await w.until(w.visitor, (v) => v.visitorThreads[0].messages.some((m) => m.role === "agent"));
  const thread = (await w.state(w.visitor)).visitorThreads[0];
  assert.equal(thread.messages[0].status, "sent");
  assert.equal(thread.messages[0].imagesSkipped, true, "the visitor can see the model did not see it");
  assert.equal((await w.state(w.owner)).agentThreads[0].messages[0].imagesSkipped, true);
  assert.equal(thread.messages[0].media.length, 1, "the photo itself is still there for the people in the conversation");
  assert.equal(w.calls.length, 2);
  assert.ok(JSON.stringify(w.calls[0].messages).includes("image_url"));
  assert.ok(!JSON.stringify(w.calls[1].messages).includes("image_url"), "asked again without the photo");
  assert.match(w.calls[1].messages.at(-1).content, /this model cannot view images/);
  assert.ok(!JSON.stringify(await w.state(w.visitor)).includes("PROVIDER-DETAIL"));

  // Later messages say the model never saw it.
  await w.send({ text: "Can you see it now?", clientRequestId: "refuse-req-002" });
  await w.until(w.visitor, () => w.calls.length === 3);
  assert.match(JSON.stringify(w.calls[2].messages), /you could not view it/);
  await w.idle();

  // A provider that is down fails plainly; retrying is one message and keeps the photo.
  down = true;
  await w.send({ text: "Second photo", media: [await w.photo()], clientRequestId: "refuse-req-003" });
  const failed = (await w.idle()).visitorThreads[0].messages.at(-1);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "This iLander couldn't reply. You can try again.");
  assert.equal(failed.imagesSkipped, false);
  assert.ok(!JSON.stringify(await w.state(w.visitor)).includes("PROVIDER-DETAIL"));
  down = false;
  assert.equal((await w.api(w.path + "/retry", { method: "POST", cookie: w.visitor.cookie, body: { messageId: failed.id } })).status, 202);
  await w.until(w.visitor, (v) => v.visitorThreads[0].messages.at(-1).role === "agent" && v.visitorThreads[0].messages.at(-2).status === "sent");
  const after = (await w.state(w.visitor)).visitorThreads[0].messages;
  assert.equal(after.filter((m) => m.text === "Second photo").length, 1);
  assert.equal(after.at(-2).media.length, 1);
});

test("a visitor can take a photo back, and unused, deleted and backed-up files behave", async (t) => {
  const w = await photoWorld(t);
  const id = await w.photo();
  await w.send({ text: "Oops", media: [id], clientRequestId: "life-req-0001" });
  const message = (await w.idle()).visitorThreads[0].messages[0];

  // Backups carry the photo and its link.
  const backups = join(w.app.store.directory, "..", `backups-${process.pid}`);
  t.after(() => rm(backups, { recursive: true, force: true }));
  const made = createBackup(w.app.store, backups, { reason: "manual" });
  assert.equal(made.ok, true);
  assert.deepEqual(verifyFolder(made.path).problems, []);
  assert.ok(existsSync(join(made.path, "uploads", id)));
  // Restored into a fresh folder, the conversation and its access rules are intact.
  const restored = join(backups, "restored");
  await cp(made.path, restored, { recursive: true });
  const copy = new Store(restored);
  try {
    assert.deepEqual(copy.state(w.owner.id).agentThreads[0].messages[0].media, [id]);
    assert.deepEqual(readMedia(copy, w.owner.id, id).bytes, png);
    assert.throws(() => readMedia(copy, w.third.id, id), (e) => e.code === "not_found");
  } finally {
    copy.close();
  }

  // Old unused uploads go; a sent photo stays.
  const unused = await w.photo();
  assert.equal(cleanupUploads(w.app.store, Date.now() + 3 * 86400000), 1);
  assert.equal(await w.media(w.visitor, unused), 404);
  assert.equal(await w.media(w.owner, id), 200);
  assert.ok(existsSync(w.file(id)));

  // Others cannot take it back.
  const remove = (user) => w.api(w.path + "/remove-photo", { method: "POST", cookie: user.cookie, body: { messageId: message.id } });
  assert.equal((await remove(w.third)).status, 404);
  assert.equal(await w.media(w.owner, id), 200);
  // Nor can the owner: this route is for the visitor of an agent.
  assert.equal((await remove(w.owner)).status, 409);
  assert.equal((await remove(w.visitor)).status, 200);
  assert.equal(await w.media(w.owner, id), 404);
  assert.equal(await w.media(w.visitor, id), 404);
  assert.ok(!existsSync(w.file(id)), "the file is gone");
  const thread = (await w.state(w.owner)).agentThreads[0];
  assert.deepEqual(thread.messages[0].media, []);
  assert.equal(thread.messages[0].text, "Oops");

  // The model no longer gets it.
  await w.send({ text: "Next", clientRequestId: "life-req-0002" });
  await w.until(w.visitor, () => w.calls.length === 2);
  assert.ok(!/photo/i.test(JSON.stringify(w.calls[1].messages.slice(1))));

  // Deleting the visitor removes their photos.
  await w.idle();
  const kept = await w.photo();
  await w.send({ media: [kept], clientRequestId: "life-req-0003" });
  await w.until(w.visitor, () => w.calls.length === 3);
  await w.idle();

  // Deleting an owner removes the photos visitors sent them, not the visitor's others.
  const store = w.app.store,
    { third } = w;
  store.db.prepare("UPDATE users SET model_json=(SELECT model_json FROM users WHERE id=?) WHERE id=?").run(w.owner.id, third.id);
  const toThird = `/api/agents/${third.agentId}/visitor-thread`;
  await w.api(toThird + "/disclosure", { method: "POST", cookie: w.visitor.cookie, body: { version: 1 } });
  const inThird = await w.photo(),
    notSent = await w.photo();
  assert.equal((await w.api(toThird + "/messages", { method: "POST", cookie: w.visitor.cookie, body: { media: [inThird], clientRequestId: "life-req-0004" } })).status, 202);
  await w.until(w.visitor, (v) => v.visitorThreads.every((x) => !x.messages.some((m) => m.status === "pending")));
  deleteAccount(store, third.id, "testing-password-123");
  assert.ok(!existsSync(w.file(inThird)));
  assert.ok(existsSync(w.file(notSent)));
  assert.ok(existsSync(w.file(kept)));
  deleteAccount(store, w.visitor.id, "testing-password-123");
  assert.ok(!existsSync(w.file(kept)));
  assert.ok(!existsSync(w.file(notSent)));
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM visitor_media").get().n, 0);
});
