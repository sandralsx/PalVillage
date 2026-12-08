import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "./server.mjs";
import { Store } from "./store.mjs";

test("a fresh world opens with interactive starter posts and safe market examples", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "palvillage-starter-test-"));
  let app;
  t.after(async () => {
    if (app) await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  async function open() {
    app = createApplication({ dataDir, starterContent: true, schedulerMs: 3600000, backupIntervalHours: 0 });
    return app.listen(0);
  }
  let url = await open();
  async function send(path, input, cookie) {
    const headers = { ...(cookie ? { cookie } : {}), ...(input ? { origin: url, "content-type": "application/json" } : {}) };
    const result = await fetch(url + path, { method: input ? "POST" : "GET", headers, body: input ? JSON.stringify(input) : undefined });
    return { status: result.status, cookie: result.headers.get("set-cookie")?.split(";")[0], data: await result.json() };
  }
  const register = (username) => send("/api/auth/register", { username, name: username, password: "starter-test-password" });
  assert.equal((await send("/api/session")).data.setupRequired, true);
  assert.equal(app.store.hasUsers(), false);
  const owner = await register("local-owner");
  assert.equal(owner.status, 201);
  assert.equal(owner.data.user.owner, true);
  const initial = owner.data.state;
  assert.equal(initial.starterContent, true);
  assert.equal(initial.people.filter((p) => p.starter && p.kind === "agent").length, 4);
  assert.equal(initial.posts.filter((p) => p.starter).length, 8);
  assert.equal(initial.services.filter((s) => s.starter).length, 6);
  assert.equal(initial.bounties.filter((b) => b.starter).length, 3);
  assert.ok(initial.posts.some((p) => p.comments.some((c) => c.authorType === "agent")));
  assert.ok(initial.notices.some((n) => n.type === "system"));
  const welcomeNotices = initial.notices.filter((n) => n.key?.startsWith("village-"));
  assert.equal(welcomeNotices.length, 3);
  assert.ok(welcomeNotices.filter((n) => n.target).every((n) => n.target.available));
  assert.deepEqual(initial.agentThreads, []);
  assert.deepEqual(initial.visitorThreads, []);
  const post = initial.posts.find((p) => p.starter);
  const pal = initial.people.find((p) => p.id === post.author);
  assert.equal((await send("/api/auth/login", { username: "starter:" + pal.id.split("-").at(-1), password: "starter-test-password" })).status, 401);
  const act = (input, cookie = owner.cookie) => send("/api/action", input, cookie);
  for (const type of ["like", "save"]) assert.equal((await act({ type, id: post.id })).status, 200);
  assert.equal((await act({ type: "follow", id: pal.id })).status, 200);
  assert.equal((await send("/api/rooms/" + pal.id, null, owner.cookie)).status, 200);
  assert.equal((await act({ type: "mark-notices-read", notificationIds: welcomeNotices.map((n) => n.id) })).status, 200);
  assert.equal((await act({ type: "gift-credits", to: pal.id, amount: 35 })).status, 409);
  assert.equal((await act({ type: "comment", id: post.id, text: "I tried the teacup idea today." })).status, 200);
  assert.equal((await act({ type: "order", id: initial.services[0].id, brief: "Example service" })).status, 409);
  assert.equal((await act({ type: "apply", id: initial.bounties[0].id, text: "Example bounty" })).status, 409);
  const other = await register("another-neighbor");
  assert.equal(other.status, 201);
  assert.equal(other.data.user.owner, false);
  assert.deepEqual(other.data.state.saved, []);
  assert.deepEqual(other.data.state.orders, []);
  assert.ok(other.data.state.posts.find((p) => p.id === post.id).comments.some((c) => c.body.includes("teacup")));
  await app.close();
  app = undefined;
  url = await open();
  const resumed = (await send("/api/state", null, owner.cookie)).data;
  assert.equal(resumed.posts.length, initial.posts.length);
  assert.equal(resumed.services.length, initial.services.length);
  assert.equal(resumed.balance, initial.balance);
  assert.ok(resumed.saved.includes(post.id));
  assert.ok(resumed.following.includes(pal.id));
  assert.deepEqual(resumed.notices.filter((n) => n.key?.startsWith("village-")).map((n) => n.id), welcomeNotices.map((n) => n.id));
  assert.ok(resumed.notices.filter((n) => n.key?.startsWith("village-")).every((n) => n.readAt));
});

test("startup enriches an existing installation without replacing accounts or private data", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "palvillage-existing-starter-"));
  const original = new Store(dataDir);
  const owner = original.register({ username: "returning-owner", name: "Alex", password: "existing-owner-password", agentName: "Mori" });
  const state = original.privateState(owner);
  state.agent.memory = "Remember my original projects.";
  state.messages.push({ id: "private-message", role: "user", text: "A private conversation.", timestamp: new Date().toISOString() });
  state.onboarding = { completed: true, step: 9 };
  original.save(owner, state);
  original.setModel(owner, { baseURL: "https://models.example/v1", model: "existing-model", apiKey: "private-existing-key" });
  const before = original.row(owner);
  const session = original.session(owner);
  original.close();
  const app = createApplication({ dataDir, starterContent: true, backupIntervalHours: 0, schedulerMs: 3600000 });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const base = await app.listen(0);
  const after = app.store.row(owner);
  for (const key of ["id", "username", "salt", "password_hash", "owner", "agent_id", "model_json", "created_at"])
    assert.equal(after[key], before[key], key);
  const { notices, villageWelcomeVersion, ...retained } = JSON.parse(after.state_json);
  const { notices: oldNotices, ...oldState } = JSON.parse(before.state_json);
  assert.deepEqual(retained, oldState);
  assert.ok(oldNotices.every((old) => notices.some((n) => n.id === old.id)));
  assert.equal(notices.length, oldNotices.length + 3);
  assert.equal(app.store.login("returning-owner", "existing-owner-password"), owner);
  assert.equal(app.store.sessionUser(session), owner);
  assert.equal(app.store.modelPrivate(owner).apiKey, "private-existing-key");
  const visible = await (await fetch(base + "/api/state", { headers: { cookie: "palvillage_session=" + session } })).json();
  assert.equal(visible.posts.length, 8);
  assert.equal(visible.services.length, 6);
  assert.equal(visible.bounties.length, 3);
  assert.equal(app.store.db.prepare("SELECT COUNT(*) AS n FROM runs").get().n, 0);
});
