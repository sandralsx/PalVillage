import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { callModel, partialReply } from "./model.mjs";
import { createApplication } from "./server.mjs";

const answer = JSON.stringify({ reply: "Hello there, \"friend\".\nHow are you?", remember: ["likes tea"] });
// Streams the answer in small pieces; rejects streaming when told to.
async function streamingModel(t, { rejectStream = false, delayMs = 5 } = {}) {
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seen.push(body.stream);
    if (body.stream && rejectStream) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "stream is not supported" } }));
    }
    if (!body.stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ choices: [{ message: { content: answer } }] }));
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (let i = 0; i < answer.length; i += 6) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer.slice(i, i + 6) } }] })}\n\n`);
      await wait(delayMs);
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 9, completion_tokens: 7, total_tokens: 16 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  return { config: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, model: "m", allowPrivate: true }, seen, port: server.address().port };
}
const state = { profile: { agent: "Mori", name: "Alex" }, goals: { current: null }, agent: { memory: "" }, messages: [{ id: "1", from: "you", text: "hi" }] };

test("partial replies decode a JSON reply as it arrives", () => {
  assert.equal(partialReply('{"reply":"Hi \\"you'), 'Hi "you');
  assert.equal(partialReply('{"reply":"caf\\u00e9 \\u00'), "café ");
  assert.equal(partialReply('{"memory":"x","reply":"Second'), "Second");
  assert.equal(partialReply("Just text"), "Just text");
});

test("a streamed answer reports growing text and the same final result", async (t) => {
  const { config, seen } = await streamingModel(t);
  const updates = [];
  const result = await callModel(config, state, "chat", { onReply: (text) => updates.push(text) });
  assert.equal(seen[0], true);
  assert.equal(result.reply, 'Hello there, "friend".\nHow are you?');
  assert.deepEqual(result.remember, ["likes tea"]);
  assert.equal(result.usage.total_tokens, 16);
  assert.ok(updates.length > 3);
  assert.ok(updates.every((u, i) => i === 0 || u.length >= updates[i - 1].length), "text only grows");
  assert.equal(updates.at(-1), result.reply);
});

test("services that reject streaming are asked again without it", async (t) => {
  const { config, seen } = await streamingModel(t, { rejectStream: true });
  const result = await callModel(config, state, "chat", { onReply: () => {} });
  assert.deepEqual(seen, [true, false]);
  assert.equal(result.reply, 'Hello there, "friend".\nHow are you?');
});

test("the partial endpoint shows the reply while it is being written, only to its owner", async (t) => {
  const { port } = await streamingModel(t, { delayMs: 40 });
  const dataDir = await mkdtemp(join(tmpdir(), "independent-stream-"));
  const app = createApplication({ dataDir, schedulerMs: 60000 });
  const base = await app.listen(0);
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const call = async (path, cookie, body, method = body === undefined ? "GET" : "POST") => {
    const r = await fetch(base + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
  };
  const owner = (await call("/api/auth/register", null, { username: "owner", password: "testing-password-123", name: "Alex" })).cookie;
  const other = (await call("/api/auth/register", null, { username: "other", password: "testing-password-123", name: "Bo" })).cookie;
  await call("/api/model", owner, { baseURL: `http://127.0.0.1:${port}/v1`, model: "m" }, "PUT");
  const sent = await call("/api/messages", owner, { text: "hi", clientRequestId: "stream-test-001" });
  const runId = sent.data.runId;
  let midway = null;
  for (let i = 0; i < 200; i++) {
    const p = (await call(`/api/runs/${runId}/partial`, owner)).data;
    if (p.status === "running" && p.text && p.text.length < 30) midway = p.text;
    if (p.status === "completed") break;
    await wait(10);
  }
  assert.ok(midway && 'Hello there, "friend".\nHow are you?'.startsWith(midway), `saw partial text: ${midway}`);
  assert.equal((await call(`/api/runs/${runId}/partial`, owner)).data.text, "", "cleared once finished");
  assert.equal((await call(`/api/runs/${runId}/partial`, other)).status, 404);
  const s = (await call("/api/state", owner)).data;
  assert.equal(s.messages.at(-1).text, 'Hello there, "friend".\nHow are you?');
});
