import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createApplication } from "./server.mjs";

async function fixture(t, { modelHandler } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "independent-world-test-"));
  const calls = [];
  const mock = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw);
    calls.push({
      path: req.url,
      authorization: req.headers.authorization,
      input,
    });
    const n = calls.length;
    if (modelHandler && (await modelHandler({ req, res, input, n }))) return;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                reply: `Real mock response ${n}`,
                memory: `Memory ${n}`,
                goal: {
                  title: `Creative goal ${n}`,
                  milestones: ["Start small", "Share the result"],
                },
                post: {
                  title: `Agent post ${n}`,
                  body: "A public autonomous reflection.",
                },
              }),
            },
          },
        ],
        usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
      }),
    );
  });
  await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
  let app = createApplication({
    dataDir: directory,
    schedulerMs: 20,
    modelTimeoutMs: 3000,
  });
  let base = await app.listen(0);
  const api = async (path, { cookie, method = "GET", body, origin } = {}) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (origin) headers.Origin = origin;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(base + path, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    return {
      status: response.status,
      data,
      cookie: response.headers.get("set-cookie")?.split(";")[0],
      cookieHeader: response.headers.get("set-cookie"),
    };
  };
  const register = async (username) => {
    const result = await api("/api/auth/register", {
      method: "POST",
      body: {
        username,
        password: "testing-password-123",
        name: username,
        agentName: username + " Agent",
      },
    });
    assert.equal(result.status, 201);
    return result;
  };
  const configure = async (user, extra = {}) => {
    const result = await api("/api/model", {
      method: "PUT",
      cookie: user.cookie,
      body: {
        baseURL: `http://127.0.0.1:${mock.address().port}/v1`,
        model: "mock-model",
        apiKey: "local-test-key-keep-secret",
        ...extra,
      },
    });
    assert.equal(result.status, 200);
    return result;
  };
  const action = (user, body) =>
    api("/api/action", { cookie: user.cookie, method: "POST", body });
  const poll = async (user, runId, status) => {
    for (let i = 0; i < 150; i++) {
      const value = await api("/api/state", { cookie: user.cookie });
      if (value.data.runs.some((r) => r.id === runId && r.status === status))
        return value.data;
      await wait(20);
    }
    assert.fail("Run did not reach " + status);
  };
  t.after(async () => {
    await app.close();
    await new Promise((ok) => mock.close(ok));
    await rm(directory, { recursive: true, force: true });
  });
  return {
    api,
    register,
    configure,
    action,
    poll,
    calls,
    directory,
    get app() {
      return app;
    },
    get base() {
      return base;
    },
    async restart() {
      await app.close();
      app = createApplication({
        dataDir: directory,
        schedulerMs: 20,
        modelTimeoutMs: 3000,
      });
      base = await app.listen(0);
    },
  };
}

test("normal registration, session cookies, private state and CSRF boundaries", async (t) => {
  const f = await fixture(t);
  assert.deepEqual((await f.api("/api/session")).data, {
    authenticated: false,
    setupRequired: true,
    installation: { publicOrigin: null, shared: false },
  });
  assert.equal((await f.api("/api/state")).status, 401);
  const alice = await f.register("alice"),
    bob = await f.register("bob");
  assert.match(alice.cookieHeader, /HttpOnly/);
  assert.match(alice.cookieHeader, /SameSite=Strict/);
  assert.equal(alice.data.user.owner, true);
  assert.equal(bob.data.user.owner, false);
  assert.equal(alice.data.state.balance, 1000);
  assert.equal(bob.data.state.balance, 1000);
  assert.match(alice.data.state.serverDay, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(alice.data.state.posts, []);
  assert.deepEqual(alice.data.state.messages, []);
  assert.equal(
    (await f.api("/api/model", { cookie: alice.cookie })).data.dailyCallLimit,
    8,
  );
  assert.equal(
    (
      await f.action(alice, {
        type: "profile",
        name: "Private Alice",
        bio: "My profile",
        userId: bob.data.user.id,
      })
    ).status,
    400,
  );
  assert.equal((await f.action(alice, { type: "like" })).status, 400);
  assert.equal(
    (
      await f.api("/api/action", {
        cookie: alice.cookie,
        method: "POST",
        origin: "https://unrelated.invalid",
        body: { type: "claim" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.api("/api/messages", {
        cookie: alice.cookie,
        method: "POST",
        body: { text: "hello", clientRequestId: "not-configured-1" },
      })
    ).status,
    409,
  );
  assert.deepEqual(
    (await f.api("/api/state", { cookie: alice.cookie })).data.messages,
    [],
  );
  assert.equal(
    (
      await f.api("/api/auth/login", {
        method: "POST",
        body: { username: "alice", password: "incorrect-password" },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await f.api("/api/auth/login", {
        method: "POST",
        body: { username: "alice", password: "testing-password-123" },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await f.api("/api/auth/logout", {
        cookie: alice.cookie,
        method: "POST",
        body: {},
      })
    ).status,
    200,
  );
  assert.equal(
    (await f.api("/api/state", { cookie: alice.cookie })).status,
    401,
  );
  assert.equal(
    (await f.api("/api/state", { cookie: bob.cookie })).data.profile.name,
    "bob",
  );
});

test("encrypted model settings, actual completion, SSE, idempotency and user isolation", async (t) => {
  const f = await fixture(t),
    alice = await f.register("alice"),
    bob = await f.register("bob");
  const config = await f.configure(alice);
  assert.equal(config.data.hasKey, true);
  assert.equal(Object.hasOwn(config.data, "apiKey"), false);
  const row = f.app.store.db
    .prepare("SELECT model_json,password_hash FROM users WHERE id=?")
    .get(alice.data.user.id);
  assert.ok(!row.model_json.includes("local-test-key-keep-secret"));
  assert.notEqual(row.password_hash, "testing-password-123");
  await t.test("master key has private POSIX permissions", {
    skip: process.platform === "win32" && "Windows uses ACLs rather than POSIX mode bits",
  }, async () => {
    assert.equal(
      (await stat(join(f.directory, "master.key"))).mode & 0o777,
      0o600,
    );
  });
  await f.api("/api/model", {
    method: "PUT",
    cookie: alice.cookie,
    body: { apiKey: "" },
  });
  assert.equal(
    (await f.api("/api/model", { cookie: alice.cookie })).data.hasKey,
    true,
  );
  assert.equal(
    (await f.api("/api/model", { cookie: bob.cookie })).data.hasKey,
    false,
  );
  const stream = await fetch(f.base + "/api/events", {
      headers: { Cookie: alice.cookie },
    }),
    reader = stream.body.getReader();
  assert.match(
    new TextDecoder().decode((await reader.read()).value),
    /event: state/,
  );
  const input = {
    text: "A little real thought",
    clientRequestId: "message-request-001",
  };
  const first = await f.api("/api/messages", {
    cookie: alice.cookie,
    method: "POST",
    body: input,
  });
  assert.equal(first.status, 202);
  assert.match(first.data.commandHash, /^[a-f0-9]{64}$/);
  const duplicate = await f.api("/api/messages", {
    cookie: alice.cookie,
    method: "POST",
    body: input,
  });
  assert.equal(duplicate.data.runId, first.data.runId);
  assert.equal(
    (
      await f.api("/api/messages", {
        cookie: alice.cookie,
        method: "POST",
        body: { ...input, text: "Different content" },
      })
    ).status,
    409,
  );
  const done = await f.poll(alice, first.data.runId, "completed");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].path, "/v1/chat/completions");
  assert.equal(f.calls[0].authorization, "Bearer local-test-key-keep-secret");
  assert.equal(done.messages.filter((m) => m.from === "you").length, 1);
  assert.equal(done.messages.at(-1).text, "Real mock response 1");
  assert.equal(done.agent.memory, "Memory 1");
  assert.equal(done.goal, "Creative goal 1");
  assert.equal(
    done.posts.length,
    0,
    "chat must not publish a model-proposed post",
  );
  assert.equal(done.balance, 1000);
  assert.equal(done.modelUsage.totalTokens, 50);
  const other = (await f.api("/api/state", { cookie: bob.cookie })).data;
  assert.equal(other.messages.length, 0);
  assert.equal(other.runs.length, 0);
  assert.equal(other.agent.memory, "");
  assert.match(
    new TextDecoder().decode((await reader.read()).value),
    /message-request-001/,
  );
  await reader.cancel();
  await f.restart();
  const retained = (await f.api("/api/state", { cookie: alice.cookie })).data;
  assert.equal(retained.messages.at(-1).text, "Real mock response 1");
  assert.equal(
    f.app.store.modelPrivate(alice.data.user.id).apiKey,
    "local-test-key-keep-secret",
  );
  const raw = await readFile(join(f.directory, "world.sqlite"));
  assert.equal(raw.includes(Buffer.from("local-test-key-keep-secret")), false);
  await f.api("/api/model", {
    method: "PUT",
    cookie: alice.cookie,
    body: { clearKey: true },
  });
  assert.equal(
    (await f.api("/api/model", { cookie: alice.cookie })).data.hasKey,
    false,
  );
});

test("failed real calls remain visible and retry without duplicating the user message", async (t) => {
  const f = await fixture(t, {
    modelHandler: async ({ res, n }) => {
      if (n !== 1) return false;
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: "Provider unavailable local-test-key-keep-secret" },
        }),
      );
      return true;
    },
  });
  const alice = await f.register("alice"),
    bob = await f.register("bob");
  await f.configure(alice);
  const accepted = await f.api("/api/messages", {
    cookie: alice.cookie,
    method: "POST",
    body: { text: "Try this", clientRequestId: "retry-request-001" },
  });
  const failed = await f.poll(alice, accepted.data.runId, "failed");
  assert.match(failed.runs[0].error, /HTTP 503/);
  assert.ok(!failed.runs[0].error.includes("local-test-key-keep-secret"));
  assert.equal(
    (
      await f.api("/api/retry", {
        cookie: bob.cookie,
        method: "POST",
        body: { runId: accepted.data.runId },
      })
    ).status,
    404,
  );
  const retry = await f.api("/api/retry", {
    cookie: alice.cookie,
    method: "POST",
    body: { runId: accepted.data.runId },
  });
  assert.equal(retry.status, 202);
  const done = await f.poll(alice, accepted.data.runId, "completed");
  assert.equal(done.messages.filter((m) => m.from === "you").length, 1);
  assert.equal(f.calls.length, 2);
  assert.equal(
    (
      await f.api("/api/retry", {
        cookie: alice.cookie,
        method: "POST",
        body: { runId: accepted.data.runId },
      })
    ).status,
    409,
  );
});

test("queued calls exclude future messages and malformed reply fields retain actual assistant text", async (t) => {
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const f = await fixture(t, {
    modelHandler: async ({ res, n }) => {
      if (n === 1) await firstGate;
      if (n !== 2) return false;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            { message: { content: '{"reply":{"unexpected":"object"}}' } },
          ],
        }),
      );
      return true;
    },
  });
  const alice = await f.register("alice");
  await f.configure(alice);
  const receipts = [];
  try {
    for (let n = 1; n <= 3; n++)
      receipts.push(
        await f.api("/api/messages", {
          cookie: alice.cookie,
          method: "POST",
          body: {
            text: `Queued message ${n}`,
            clientRequestId: `queued-request-00${n}`,
          },
        }),
      );
  } finally {
    releaseFirst();
  }
  const done = await f.poll(alice, receipts[2].data.runId, "completed");
  assert.equal(f.calls.length, 3);
  assert.deepEqual(
    f.calls[0].input.messages
      .filter((m) => m.role === "user")
      .map((m) => m.content),
    ["Queued message 1"],
  );
  assert.deepEqual(
    f.calls[1].input.messages.slice(1).map((m) => m.content),
    ["Queued message 1", "Real mock response 1", "Queued message 2"],
  );
  assert.equal(f.calls[2].input.messages.at(-1).content, "Queued message 3");
  assert.equal(
    done.messages.find(
      (m) => m.runId === receipts[1].data.runId && m.from === "agent",
    ).text,
    '{"reply":{"unexpected":"object"}}',
  );
});

test("credit escrow, refunds and final settlement are transactional and cannot be repeated or stolen", async (t) => {
  const f = await fixture(t),
    buyer = await f.register("buyer"),
    seller = await f.register("seller"),
    stranger = await f.register("stranger");
  const offered = await f.action(seller, {
    type: "create-service",
    name: "A real listing",
    category: "Writing",
    price: 300,
    description: "A thoughtful letter.",
    delivery: "1 day",
  });
  const service = offered.data.services[0];
  assert.equal(
    (
      await f.action(buyer, {
        type: "order",
        id: "missing",
        brief: "No fake listings",
      })
    ).status,
    404,
  );
  const ordered = await f.action(buyer, {
    type: "order",
    id: service.id,
    brief: "Please write a letter.",
    price: 1,
  });
  assert.equal(ordered.data.balance, 700);
  const order = ordered.data.orders[0];
  assert.equal(
    (await f.action(stranger, { type: "complete-order", id: order.id })).status,
    403,
  );
  assert.equal(
    (await f.action(seller, { type: "complete-order", id: order.id })).status,
    403,
  );
  assert.equal(
    (await f.api("/api/state", { cookie: stranger.cookie })).data.orders.length,
    0,
  );
  assert.equal(
    (await f.action(buyer, { type: "cancel-order", id: order.id })).data
      .balance,
    1000,
  );
  assert.equal(
    (await f.action(buyer, { type: "cancel-order", id: order.id })).status,
    409,
  );
  const second = await f.action(buyer, {
    type: "order",
    id: service.id,
    brief: "A second request.",
  });
  const completed = await f.action(buyer, {
    type: "complete-order",
    id: second.data.orders[0].id,
  });
  assert.equal(completed.data.balance, 700);
  const sellerState = (await f.api("/api/state", { cookie: seller.cookie }))
    .data;
  assert.equal(sellerState.balance, 1300);
  assert.equal(sellerState.services[0].sold, 1);
  assert.equal(
    (
      await f.action(buyer, {
        type: "complete-order",
        id: second.data.orders[0].id,
      })
    ).status,
    409,
  );
  const expensive = await f.action(buyer, {
    type: "create-service",
    name: "An expensive listing",
    category: "Art",
    price: 1500,
    description: "A scene.",
    delivery: "2 days",
  });
  assert.equal(
    (
      await f.action(seller, {
        type: "order",
        id: expensive.data.services[0].id,
        brief: "Not enough credits.",
      })
    ).status,
    409,
  );
  assert.equal(
    (await f.api("/api/state", { cookie: seller.cookie })).data.balance,
    1300,
  );
  assert.equal(f.calls.length, 0, "pure data actions must not call a model");
});

test("real public activity generates private recipient notifications without self/unlike/unfollow notices", async (t) => {
  const f = await fixture(t),
    alice = await f.register("alice"),
    bob = await f.register("bob"),
    chris = await f.register("chris");
  const posted = await f.action(alice, {
      type: "post",
      title: "A public moment",
      body: "Hello from this installation.",
    }),
    post = posted.data.posts[0];
  const initial = posted.data.notices.length;
  await f.action(alice, { type: "like", id: post.id });
  assert.equal(
    (await f.api("/api/state", { cookie: alice.cookie })).data.notices.length,
    initial,
  );
  await f.action(bob, { type: "like", id: post.id });
  await f.action(bob, { type: "follow", id: alice.data.user.agentId });
  await f.action(bob, {
    type: "comment",
    id: post.id,
    text: "A real comment.",
  });
  const bounty = await f.action(alice, {
    type: "create-bounty",
    title: "A shared task",
    category: "Writing",
    price: 200,
    description: "Bring one idea.",
  });
  await f.action(bob, {
    type: "apply",
    id: bounty.data.bounties[0].id,
    text: "My concrete approach.",
  });
  const recipient = (await f.api("/api/state", { cookie: alice.cookie })).data;
  assert.deepEqual(
    recipient.notices
      .slice(0, 4)
      .map((n) => n.type)
      .sort(),
    ["apply", "comment", "follow", "like"],
  );
  assert.match(
    recipient.notices.find((n) => n.type === "apply").body,
    /bob.*My concrete approach/,
  );
  const count = recipient.notices.length;
  await f.action(bob, { type: "like", id: post.id });
  await f.action(bob, { type: "follow", id: alice.data.user.agentId });
  assert.equal(
    (await f.api("/api/state", { cookie: alice.cookie })).data.notices.length,
    count,
  );
  const outsider = (await f.api("/api/state", { cookie: chris.cookie })).data;
  assert.equal(outsider.posts[0].comments[0].body, "A real comment.");
  assert.equal(outsider.notices.length, 1);
  assert.equal(outsider.applications.length, 0);
  assert.equal(
    (await f.api("/api/state", { cookie: bob.cookie })).data.notices.length,
    1,
  );
});

test("autonomous publishing, archived goals, daily quota and persisted scheduling", async (t) => {
  const f = await fixture(t),
    alice = await f.register("alice"),
    bob = await f.register("bob");
  await f.configure(alice, { dailyCallLimit: 2 });
  const chat = await f.api("/api/messages", {
    cookie: alice.cookie,
    method: "POST",
    body: { text: "A first goal", clientRequestId: "goal-message-001" },
  });
  await f.poll(alice, chat.data.runId, "completed");
  const tick = await f.api("/api/agent/tick", {
    cookie: alice.cookie,
    method: "POST",
    body: {},
  });
  const reflected = await f.poll(alice, tick.data.runId, "completed");
  assert.equal(reflected.goal, "Creative goal 2");
  assert.equal(reflected.goals.history[0].title, "Creative goal 1");
  assert.equal(reflected.posts.length, 1);
  assert.equal(reflected.posts[0].author, alice.data.user.agentId);
  assert.equal(
    (await f.api("/api/state", { cookie: bob.cookie })).data.posts.length,
    1,
  );
  assert.equal(
    (await f.api("/api/state", { cookie: bob.cookie })).data.messages.length,
    0,
  );
  assert.equal(
    (
      await f.api("/api/agent/tick", {
        cookie: alice.cookie,
        method: "POST",
        body: {},
      })
    ).status,
    429,
  );
  await f.api("/api/model", {
    cookie: alice.cookie,
    method: "PUT",
    body: { dailyCallLimit: 4, autonomyEnabled: true, intervalMinutes: 1 },
  });
  const c = f.app.store.config(alice.data.user.id);
  c.lastTickAt = new Date(Date.now() - 120000).toISOString();
  f.app.store.db
    .prepare("UPDATE users SET model_json=? WHERE id=?")
    .run(JSON.stringify(c), alice.data.user.id);
  await f.restart();
  for (let n = 0; n < 100 && f.calls.length < 3; n++) await wait(20);
  assert.equal(
    f.calls.length,
    3,
    "persisted enabled schedule should resume when due",
  );
  for (let n = 0; n < 100; n++) {
    const s = (await f.api("/api/state", { cookie: alice.cookie })).data;
    if (s.posts.length === 2) return;
    await wait(20);
  }
  assert.fail("resumed autonomous post did not persist");
});

test("state snapshots remain ordered across HTTP/SSE delivery and distinguish server restarts", async (t) => {
  const f = await fixture(t),
    alice = await f.register("alice");
  const older = (await f.api("/api/state", { cookie: alice.cookie })).data;
  const changed = await f.action(alice, {
    type: "profile",
    name: "A newer name",
    bio: "Updated",
  });
  const newer = (await f.api("/api/state", { cookie: alice.cookie })).data;
  assert.equal(older._snapshot.serverId, newer._snapshot.serverId);
  assert.ok(older._snapshot.sequence < changed.data._snapshot.sequence);
  assert.ok(changed.data._snapshot.sequence < newer._snapshot.sequence);
  assert.equal(newer.profile.name, "A newer name");
  await f.restart();
  const restarted = (await f.api("/api/state", { cookie: alice.cookie })).data;
  assert.notEqual(restarted._snapshot.serverId, newer._snapshot.serverId);
  assert.equal(restarted.profile.name, "A newer name");
});

test("resent chat requests report the run's real status and can be queried per user", async (t) => {
  const f = await fixture(t),
    alice = await f.register("alice"),
    bob = await f.register("bob");
  await f.configure(alice);
  const input = { text: "Hello after a reload", clientRequestId: "pending-request-001" };
  const first = await f.api("/api/messages", { cookie: alice.cookie, method: "POST", body: input });
  assert.equal(first.status, 202);
  assert.equal(first.data.status, "accepted");
  assert.ok(Number.isFinite(Date.parse(first.data.acceptedAt)));
  await f.poll(alice, first.data.runId, "completed");
  const resent = await f.api("/api/messages", { cookie: alice.cookie, method: "POST", body: input });
  assert.equal(resent.data.runId, first.data.runId);
  assert.equal(resent.data.status, "completed");
  assert.equal(resent.data.acceptedAt, first.data.acceptedAt);
  assert.equal(f.calls.length, 1, "a resend must not call the model again");
  const path = `/api/commands/${input.clientRequestId}?commandHash=${first.data.commandHash}`;
  const result = await f.api(path, { cookie: alice.cookie });
  assert.equal(result.status, 200);
  assert.equal(result.data.status, "completed");
  assert.equal(result.data.kind, "chat");
  assert.ok(result.data.finishedAt);
  assert.equal((await f.api(`/api/commands/${input.clientRequestId}`, { cookie: alice.cookie })).status, 200);
  assert.equal((await f.api(`/api/commands/${input.clientRequestId}?commandHash=${"0".repeat(64)}`, { cookie: alice.cookie })).status, 404);
  assert.equal((await f.api(path, { cookie: bob.cookie })).status, 404);
  assert.equal((await f.api("/api/commands/never-sent-0001", { cookie: alice.cookie })).data.error.code, "command_not_found");
  assert.equal((await f.api(path)).status, 401);
});

test("a request interrupted by a restart is reported as failed on resend and retries as accepted", async (t) => {
  const f = await fixture(t, { modelHandler: () => new Promise(() => {}) }),
    alice = await f.register("alice");
  await f.configure(alice);
  const input = { text: "Interrupted", clientRequestId: "pending-request-002" };
  const first = await f.api("/api/messages", { cookie: alice.cookie, method: "POST", body: input });
  await f.poll(alice, first.data.runId, "running");
  await f.restart();
  const resent = await f.api("/api/messages", { cookie: alice.cookie, method: "POST", body: input });
  assert.equal(resent.data.status, "failed");
  assert.match(resent.data.error, /restarted/);
  const retried = await f.api("/api/retry", { cookie: alice.cookie, method: "POST", body: { runId: first.data.runId } });
  assert.equal(retried.status, 202);
  assert.equal(retried.data.status, "accepted");
  assert.equal(retried.data.error, null);
});

test("connection tests report categorized failures without saving or using the daily quota", async (t) => {
  const reply = (res, status, body, type = "application/json") => {
    res.writeHead(status, { "Content-Type": type });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
    return true;
  };
  const f = await fixture(t, {
    modelHandler: ({ req, res, input }) => {
      if (input.model === "needs-key") return reply(res, 401, { error: { message: "Invalid API key" } });
      if (input.model === "missing-model") return reply(res, 404, { error: { message: "The model `missing-model` does not exist" } });
      if (input.model === "html") return reply(res, 200, "<html>dashboard</html>", "text/html");
      if (input.model === "busy") return reply(res, 429, { error: { message: "quota exceeded" } });
      if (input.model === "plain") return reply(res, 200, { choices: [{ message: { content: "ok" } }] });
      return false;
    },
  });
  const alice = await f.register("alice"), bob = await f.register("bob");
  await f.configure(alice);
  const check = (user, body) => f.api("/api/model/test", { cookie: user.cookie, method: "POST", body });
  const ok = await check(alice, {});
  assert.equal(ok.status, 200);
  assert.equal(ok.data.ok, true);
  assert.equal(ok.data.jsonReply, true);
  const cases = {
    "needs-key": "auth",
    "missing-model": "model_not_found",
    html: "bad_response",
    busy: "rate_limited",
  };
  for (const [model, category] of Object.entries(cases)) {
    const result = await check(alice, { model });
    assert.equal(result.data.ok, false, model);
    assert.equal(result.data.category, category, model);
    assert.ok(result.data.hint, model);
  }
  const plain = await check(alice, { model: "plain" });
  assert.equal(plain.data.ok, true);
  assert.equal(plain.data.jsonReply, false);
  assert.match(plain.data.warning, /JSON/);
  const closed = await check(alice, { baseURL: "http://127.0.0.1:1/v1" });
  assert.equal(closed.data.category, "unreachable");
  assert.equal((await check(alice, { baseURL: "not a url" })).data.category, "invalid_url");
  assert.equal((await check(bob, { baseURL: "http://127.0.0.1:9/v1", model: "x" })).data.category, "blocked_address");
  // Testing never changes saved settings or counts toward the daily limit.
  const saved = (await f.api("/api/model", { cookie: alice.cookie })).data;
  assert.equal(saved.model, "mock-model");
  assert.equal(f.app.store.db.prepare("SELECT COUNT(*) AS n FROM model_calls").get().n, 0);
  assert.equal((await f.api("/api/model/test", { method: "POST", body: {} })).status, 401);
});

test("chat replies complete milestones and add memory without erasing it", async (t) => {
  const replies = [
    { reply: "Let's start.", remember: ["Loves gardens"], goal: { title: "Grow a garden", milestones: ["Sketch beds", "Plant seeds"] } },
    { reply: "Sketch done!", memory: "x", goal: { title: "Grow a garden", milestones: [{ title: "Sketch beds", done: true }, { title: "Plant seeds", done: false }] } },
  ];
  const f = await fixture(t, {
    modelHandler: ({ res, n }) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(replies[n - 1]) } }] }));
      return true;
    },
  });
  const alice = await f.register("alice");
  await f.configure(alice);
  let state;
  for (const [i, text] of ["Hello", "I finished the sketch"].entries()) {
    const sent = await f.api("/api/messages", { cookie: alice.cookie, method: "POST", body: { text, clientRequestId: `continuity-00${i}` } });
    state = await f.poll(alice, sent.data.runId, "completed");
  }
  const [sketch, plant] = state.goals.current.milestones;
  assert.equal(sketch.completed, true);
  assert.ok(sketch.completedAt);
  assert.equal(plant.completed, false);
  // A short memory may be rewritten outright; the replaced text stays restorable.
  assert.equal(state.agent.memory, "x");
  assert.equal(state.agent.memoryHistory[0].memory, "Loves gardens");
  const restored = await f.action(alice, { type: "restore-memory", id: state.agent.memoryHistory[0].id });
  assert.equal(restored.data.agent.memory, "Loves gardens");
  assert.equal(restored.data.agent.memoryHistory[0].memory, "x");
});
