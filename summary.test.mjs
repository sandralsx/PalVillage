import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { callModel, recentTurns } from "./model.mjs";

async function mockModel(t, reply) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply(requests.at(-1))) } }] }));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  return { config: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, model: "m", allowPrivate: true }, requests };
}
const chatState = (count, summary = null) => ({
  profile: { agent: "Mori", name: "Alex" },
  goals: { current: null },
  agent: { memory: "", chatSummary: summary },
  messages: Array.from({ length: count }, (_, i) => ({ id: `m${i}`, from: i % 2 ? "agent" : "you", text: `message ${i}`, createdAt: new Date(Date.UTC(2026, 9, 19, 0, i)).toISOString() })),
});

test("messages that leave the recent window are folded into a rolling summary without an extra call", async (t) => {
  const { config, requests } = await mockModel(t, () => ({ reply: "ok", summary: "We talked about messages 0 to 9." }));
  const result = await callModel(config, chatState(30));
  assert.equal(requests.length, 1, "one model call");
  const sent = requests[0].messages;
  assert.equal(sent.length, 1 + recentTurns, "system prompt plus the last 20 turns");
  assert.equal(sent[1].content, "message 10");
  assert.match(sent[0].content, /message 0.*message 9/s, "the 10 older messages are offered for the summary");
  assert.deepEqual(result.summary, { text: "We talked about messages 0 to 9.", throughId: "m9", throughAt: chatState(30).messages[9].createdAt });

  // Next time the summary is used, and only newer fallen-out messages are offered.
  await callModel(config, chatState(32, result.summary));
  const system = requests[1].messages[0].content;
  assert.ok(system.includes("Summary of your earlier conversation (older than the messages below): We talked about messages 0 to 9."));
  assert.ok(system.includes('"text":"message 10"') && system.includes('"text":"message 11"'));
  assert.ok(!system.includes('"text":"message 9"'));
});

test("short chats have no summary request, and a missing summary is simply retried later", async (t) => {
  const { config, requests } = await mockModel(t, () => ({ reply: "ok" }));
  const short = await callModel(config, chatState(12));
  assert.ok(!requests[0].messages[0].content.includes("Earlier messages"));
  assert.equal(short.summary, undefined);
  const long = await callModel(config, chatState(25));
  assert.ok(requests[1].messages[0].content.includes("Earlier messages"));
  assert.equal(long.summary, undefined, "no summary returned, nothing stored");
});

test("a returned summary is saved with the agent and logged privately", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Store } = await import("./store.mjs");
  const { roomView } = await import("./room.mjs");
  const dir = await mkdtemp(join(tmpdir(), "independent-summary-"));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const id = store.register({ username: "owner", password: "local-test-only", name: "Alex" });
  store.db.prepare("UPDATE users SET model_json=? WHERE id=?").run(JSON.stringify({ baseURL: "http://127.0.0.1:9/v1", model: "m", dailyCallLimit: 50 }), id);
  const accepted = store.acceptMessage(id, "hello", "summary-run-1");
  const run = store.startRun(id, accepted.receipt.runId);
  const first = run.state.messages[0];
  store.finishRun(id, run.id, { reply: "hi", summary: { text: "We said hello.", throughId: first.id, throughAt: first.createdAt }, usage: {} }, run.callId);
  const s = store.state(id);
  assert.equal(s.agent.chatSummary.text, "We said hello.");
  assert.ok(roomView(store, id, s.profile.agentId).logs.some((l) => l.kind === "summary" && l.visibility === "private"));
  // A summary pointing at a message that does not exist is ignored.
  const again = store.acceptMessage(id, "again", "summary-run-2");
  const run2 = store.startRun(id, again.receipt.runId);
  store.finishRun(id, run2.id, { reply: "x", summary: { text: "Bogus", throughId: "nope", throughAt: "" }, usage: {} }, run2.callId);
  assert.equal(store.state(id).agent.chatSummary.text, "We said hello.");
});
