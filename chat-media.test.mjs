import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createApplication } from "./server.mjs";
import { audioType, textType, cleanupUploads } from "./community.mjs";

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(200, 3)]);
const notes = Buffer.from("# Garden plan\nTomatoes by the fence.\n雨天也要浇水。\n");

// An OpenAI-compatible provider: chat completions and audio transcriptions.
async function provider(t, { rejectImages = false } = {}) {
  const chats = [],
    transcriptions = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    if (req.url.endsWith("/audio/transcriptions")) {
      transcriptions.push({ type: req.headers["content-type"], body: raw.toString("latin1") });
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ text: "Please water the tomatoes" }));
    }
    const body = JSON.parse(raw.toString("utf8"));
    chats.push(body);
    if (rejectImages && JSON.stringify(body.messages).includes("image_url")) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "This model does not support image input." } }));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ reply: "Lovely." }) } }] }));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  return { baseURL: `http://127.0.0.1:${server.address().port}/v1`, chats, transcriptions };
}

async function fixture(t, options) {
  const model = await provider(t, options);
  const dataDir = await mkdtemp(join(tmpdir(), "independent-chat-media-"));
  const app = createApplication({ dataDir, schedulerMs: 60000 });
  const base = await app.listen(0);
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const request = async (path, { cookie, method = "GET", body, raw, type } = {}) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (raw) headers["Content-Type"] = type || "application/octet-stream";
    const r = await fetch(base + path, { method, headers, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    const ct = r.headers.get("content-type") || "";
    return { status: r.status, headers: r.headers, data: ct.includes("json") ? await r.json() : Buffer.from(await r.arrayBuffer()), cookie: r.headers.get("set-cookie")?.split(";")[0] };
  };
  const register = async (username) => {
    const r = await request("/api/auth/register", { method: "POST", body: { username, password: "testing-password-123", name: username } });
    assert.equal(r.status, 201);
    return { cookie: r.data && r.cookie, id: r.data.user.id };
  };
  const upload = (user, bytes, query = "") => request(`/api/uploads${query}`, { cookie: user.cookie, method: "POST", raw: bytes });
  const state = async (user) => (await request("/api/state", { cookie: user.cookie })).data;
  // Sends a chat message and waits for the reply.
  const send = async (user, body) => {
    const r = await request("/api/messages", { cookie: user.cookie, method: "POST", body });
    if (r.status !== 202) return r;
    for (let i = 0; i < 300; i++) {
      const s = await state(user);
      if (s.runs.find((x) => x.id === r.data.runId)?.status === "completed") return { ...r, state: s };
      await wait(10);
    }
    throw new Error("no reply");
  };
  return { app, model, request, register, upload, state, send };
}

test("text files and recordings are recognised by their bytes", () => {
  assert.equal(textType(notes), "text/plain; charset=utf-8");
  assert.equal(textType(Buffer.from([0xff, 0xfe, 0x00, 0x41])), null, "not UTF-8");
  assert.equal(textType(png), null);
  assert.equal(audioType(webm), "audio/webm");
  assert.equal(audioType(Buffer.from("OggS\0\0\0\0")), "audio/ogg");
  assert.equal(audioType(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypM4A "), Buffer.alloc(8)])), "audio/mp4");
  assert.equal(audioType(Buffer.from("RIFF\0\0\0\0WAVEfmt ")), "audio/wav");
  assert.equal(audioType(notes), null);
});

test("photos and text files reach the model; voice is transcribed; only the owner can read them", async (t) => {
  const f = await fixture(t);
  const amy = await f.register("amy"),
    bob = await f.register("bob");
  assert.equal((await f.request("/api/model", { cookie: amy.cookie, method: "PUT", body: { baseURL: f.model.baseURL, model: "m", transcribeModel: "whisper-test" } })).status, 200);
  assert.equal((await f.request("/api/action", { cookie: amy.cookie, method: "POST", body: { type: "set-locale", locale: "zh-CN" } })).status, 200);
  assert.equal((await f.request("/api/action", { cookie: amy.cookie, method: "POST", body: { type: "set-locale", locale: "fr" } })).status, 400);

  const photo = (await f.upload(amy, png)).data,
    file = (await f.upload(amy, notes, "?kind=file&name=../plans/garden.md")).data;
  assert.equal(file.name, "garden.md", "folders are dropped from names");
  assert.equal((await f.upload(amy, Buffer.from([0xff, 0xfe, 0x00]), "?kind=file&name=x.bin")).status, 415);
  assert.equal((await f.upload(amy, notes, "?kind=voice")).status, 415);
  assert.equal((await f.upload(amy, Buffer.alloc(201 * 1024, 65), "?kind=file&name=big.txt")).status, 413);
  assert.equal((await f.request(`/api/media/${file.id}`, { cookie: bob.cookie })).status, 404);

  // Someone else's upload cannot be attached, and a chat file is not a post image.
  const bobs = (await f.upload(bob, png)).data;
  assert.equal((await f.request("/api/messages", { cookie: amy.cookie, method: "POST", body: { text: "yours", clientRequestId: "amy-steal-0001", attachments: [bobs.id] } })).status, 400);
  assert.equal((await f.request("/api/action", { cookie: amy.cookie, method: "POST", body: { type: "post", title: "x", body: "x", media: [file.id] } })).status, 400);

  const sent = await f.send(amy, { text: "Look at this", clientRequestId: "amy-media-0001", attachments: [photo.id, file.id] });
  assert.equal(sent.status, 202);
  const mine = sent.state.messages.find((m) => m.from === "you");
  assert.deepEqual(mine.attachments.map((a) => a.kind), ["image", "file"]);
  assert.equal(mine.attachments[1].name, "garden.md");
  const user = f.model.chats.at(-1).messages.at(-1);
  assert.equal(user.role, "user");
  assert.ok(Array.isArray(user.content), "a photo makes the message multi-part");
  assert.match(user.content[0].text, /Look at this[\s\S]*Attached file “garden.md”[\s\S]*Tomatoes by the fence/);
  assert.match(user.content[1].image_url.url, /^data:image\/png;base64,/);
  assert.match(f.model.chats.at(-1).messages[0].content, /Simplified Chinese/, "the agent is told the app language");
  // Same request ID with different attachments is a different request.
  assert.equal((await f.request("/api/messages", { cookie: amy.cookie, method: "POST", body: { text: "Look at this", clientRequestId: "amy-media-0001" } })).status, 409);
  // Bound files are kept by the daily clean-up and named on download.
  cleanupUploads(f.app.store, Date.now() + 3 * 86400000);
  const download = await f.request(`/api/media/${file.id}?download`, { cookie: amy.cookie });
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-disposition"), /^attachment; filename\*=UTF-8''garden\.md$/);
  assert.ok(download.data.equals(notes));

  // The next turn mentions the earlier photo without sending it again.
  await f.send(amy, { text: "And now?", clientRequestId: "amy-media-0002" });
  const second = f.model.chats.at(-1).messages;
  assert.ok(second.every((m) => typeof m.content === "string"));
  assert.match(second.at(-3).content, /\[A photo they shared earlier\]/);

  // A voice message: the provider's transcript replaces the browser's.
  const voice = (await f.upload(amy, webm, "?kind=voice")).data;
  const spoken = await f.send(amy, { text: "", clientRequestId: "amy-voice-0001", voice: { mediaId: voice.id, durationMs: 3200, waveform: [0.1, 0.9, 2, -1], transcript: "pleas water tomato" } });
  assert.equal(spoken.status, 202);
  const v = spoken.state.messages.filter((m) => m.from === "you").at(-1).attachments[0];
  assert.equal(v.kind, "voice");
  assert.equal(v.transcript, "Please water the tomatoes");
  assert.equal(v.transcriptSource, "model");
  assert.deepEqual(v.waveform, [0.1, 0.9, 1, 0]);
  assert.equal(f.model.transcriptions.length, 1);
  assert.match(f.model.transcriptions[0].body, /name="model"\r\n\r\nwhisper-test/);
  assert.match(f.model.transcriptions[0].body, /name="language"\r\n\r\nzh/);
  assert.match(f.model.chats.at(-1).messages.at(-1).content, /^\[Voice message, 0:03\] Please water the tomatoes$/);
  assert.equal((await f.request("/api/messages", { cookie: amy.cookie, method: "POST", body: { clientRequestId: "amy-voice-0002", voice: { mediaId: voice.id, durationMs: 3200 } } })).status, 400, "a recording is used once");
  const tooShort = (await f.upload(amy, webm, "?kind=voice")).data;
  assert.equal((await f.request("/api/messages", { cookie: amy.cookie, method: "POST", body: { clientRequestId: "amy-voice-0003", voice: { mediaId: tooShort.id, durationMs: 300 } } })).status, 400);
  assert.equal((await f.request("/api/messages", { cookie: amy.cookie, method: "POST", body: { text: "  ", clientRequestId: "amy-empty-0001" } })).status, 400, "text or an attachment is needed");

  // Deleting the message deletes its files.
  const msg = spoken.state.messages.filter((m) => m.from === "you").at(-1);
  assert.equal((await f.request("/api/action", { cookie: amy.cookie, method: "POST", body: { type: "delete-message", id: msg.id } })).status, 200);
  assert.equal((await f.request(`/api/media/${voice.id}`, { cookie: amy.cookie })).status, 404);
});

test("a model that cannot see photos still replies, and the photo is marked", async (t) => {
  const f = await fixture(t, { rejectImages: true });
  const amy = await f.register("amy");
  await f.request("/api/model", { cookie: amy.cookie, method: "PUT", body: { baseURL: f.model.baseURL, model: "text-only" } });
  const photo = (await f.upload(amy, png)).data;
  const sent = await f.send(amy, { text: "What is this?", clientRequestId: "amy-vision-0001", attachments: [photo.id] });
  // Streaming, then plain (both refused), then once more without the photo.
  assert.ok(JSON.stringify(f.model.chats[0].messages).includes("image_url"));
  assert.ok(!JSON.stringify(f.model.chats.at(-1).messages).includes("image_url"), "asked again without the photo");
  assert.match(f.model.chats.at(-1).messages.at(-1).content, /cannot view images/);
  const mine = sent.state.messages.find((m) => m.from === "you");
  assert.equal(mine.imagesSkipped, true);
  assert.equal(sent.state.messages.at(-1).text, "Lovely.");
});
