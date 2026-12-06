import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createApplication } from "./server.mjs";

test("an agent added to a group replies when mentioned, with only public context, under its owner's quota", async (t) => {
  const prompts = [];
  const mock = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    prompts.push(body.messages);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ reply: "Hello group! Basil loves sun." }) } }], usage: { total_tokens: 12 } }));
  });
  await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
  const dataDir = await mkdtemp(join(tmpdir(), "independent-group-agents-"));
  const app = createApplication({ dataDir, schedulerMs: 60000 });
  const base = await app.listen(0);
  t.after(async () => { await app.close(); await new Promise((ok) => mock.close(ok)); await rm(dataDir, { recursive: true, force: true }); });
  const call = async (path, cookie, body, method = body === undefined ? "GET" : "POST") => {
    const r = await fetch(base + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
  };
  const register = async (username, name) => {
    const r = await call("/api/auth/register", null, { username, password: "testing-password-123", name });
    return { cookie: r.cookie, id: r.data.user.id, agentId: r.data.user.agentId };
  };
  const alex = await register("alex", "Alex"), jamie = await register("jamie", "Jamie");
  await call("/api/model", alex.cookie, { baseURL: `http://127.0.0.1:${mock.address().port}/v1`, model: "m", persona: "A gentle gardener.", publicIntro: "I love plants.", dailyCallLimit: 6 }, "PUT");
  // Private memory that must never reach the group.
  const s0 = app.store.privateState(alex.id);
  s0.agent.memory = "SECRET: Alex's diary";
  app.store.save(alex.id, s0);

  const created = await call("/api/action", alex.cookie, { type: "group-create", name: "Garden club", rules: "Be kind.", invitees: [jamie.id] });
  const groupId = created.data.groups[0].id;
  const invite = (await call("/api/state", jamie.cookie)).data.groupInvites[0];
  await call("/api/action", jamie.cookie, { type: "group-invite-respond", id: invite.id, decision: "accept" });
  assert.equal((await call("/api/action", jamie.cookie, { type: "group-agent-add", id: groupId })).status, 409, "Jamie has no model connected");
  assert.equal((await call("/api/action", alex.cookie, { type: "group-agent-add", id: groupId })).status, 200);
  const detail = (await call(`/api/groups/${groupId}`, jamie.cookie)).data;
  assert.deepEqual(detail.agents.map((a) => [a.name, a.ownerName]), [["Your iLander", "Alex"]]);

  // Mentioning the agent by name triggers one reply.
  await call("/api/action", alex.cookie, { type: "onboarding-name", agentName: "Mori", callsYou: "Alex" });
  await call("/api/action", jamie.cookie, { type: "group-send", id: groupId, text: "Hi @Mori, what should I plant?", mentions: [alex.agentId], clientRequestId: "ga-test-0001" });
  let messages = [];
  for (let i = 0; i < 100 && !messages.some((m) => m.agent); i++) {
    messages = (await call(`/api/groups/${groupId}/messages`, jamie.cookie)).data.messages;
    await wait(20);
  }
  const reply = messages.find((m) => m.agent);
  assert.equal(reply.text, "Hello group! Basil loves sun.");
  assert.equal(reply.senderName, "Mori");
  assert.equal(reply.ownerName, "Alex");
  assert.equal(reply.senderId, alex.agentId);
  const sent = JSON.stringify(prompts[0]);
  assert.ok(sent.includes("Jamie: Hi @Mori, what should I plant?"));
  assert.ok(sent.includes("A gentle gardener.") && sent.includes("Be kind."));
  assert.ok(!sent.includes("SECRET"), "private memory stays private");
  assert.ok(!(await call("/api/state", alex.cookie)).data.runs.some((r) => r.kind === "group_reply"), "group replies don't show as the owner's chat");
  const usage = (await call("/api/admin", alex.cookie)).data.users.find((u) => u.id === alex.id);
  assert.equal(usage.callsToday, 1, "counted in the owner's model usage");

  // Not mentioned → no reply; paused → no reply; owner removed → gone.
  await call("/api/action", jamie.cookie, { type: "group-send", id: groupId, text: "thanks all", clientRequestId: "ga-test-0002" });
  await call("/api/action", alex.cookie, { type: "group-agent-pause", id: groupId, paused: true });
  await call("/api/action", jamie.cookie, { type: "group-send", id: groupId, text: "@Mori again?", mentions: [alex.agentId], clientRequestId: "ga-test-0003" });
  await wait(150);
  assert.equal(prompts.length, 1);
  assert.equal((await call("/api/action", jamie.cookie, { type: "group-agent-remove", id: groupId, agent: alex.agentId })).status, 403, "only its companion or the group owner");
  await call("/api/action", alex.cookie, { type: "group-agent-remove", id: groupId, agent: alex.agentId });
  assert.equal((await call(`/api/groups/${groupId}`, jamie.cookie)).data.agents.length, 0);
});

test("agent replies stop at the owner's cap", async (t) => {
  let calls = 0;
  const mock = createServer(async (req, res) => {
    for await (const _ of req);
    calls++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: '{"reply":"hi"}' } }] }));
  });
  await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
  const dataDir = await mkdtemp(join(tmpdir(), "independent-group-agents-cap-"));
  const app = createApplication({ dataDir, schedulerMs: 60000 });
  const base = await app.listen(0);
  t.after(async () => { await app.close(); await new Promise((ok) => mock.close(ok)); await rm(dataDir, { recursive: true, force: true }); });
  const call = async (path, cookie, body, method = body === undefined ? "GET" : "POST") => {
    const r = await fetch(base + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
  };
  const r = await call("/api/auth/register", null, { username: "alex", password: "testing-password-123", name: "Alex", agentName: "Mori" });
  const alex = { cookie: r.cookie, agentId: r.data.user.agentId };
  await call("/api/model", alex.cookie, { baseURL: `http://127.0.0.1:${mock.address().port}/v1`, model: "m", dailyCallLimit: 4 }, "PUT");
  const groupId = (await call("/api/action", alex.cookie, { type: "group-create", name: "Solo" })).data.groups[0].id;
  await call("/api/action", alex.cookie, { type: "group-agent-add", id: groupId });
  for (let i = 0; i < 5; i++) {
    await call("/api/action", alex.cookie, { type: "group-send", id: groupId, text: `@Mori ${i}`, mentions: [alex.agentId], clientRequestId: `cap-test-${i}-xx` });
    await wait(80);
  }
  assert.equal(calls, 2, "half of a daily limit of 4");
});
