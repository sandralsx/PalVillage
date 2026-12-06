import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createApplication } from "./server.mjs";
import { Store, validateAnswers } from "./store.mjs";
import { composePersona } from "./client/onboarding-options.js";

const answers = { type: "creature", identity: "gardener", personality: ["warm", "curious"], intention: "create", talents: ["writing", "art"], extra: "Loves rainy days." };

test("persona text is composed from validated answers", () => {
  assert.equal(
    composePersona(validateAnswers(answers, true), "Sam"),
    "You are a small non-human creature and a gardener at heart.\nYou are warm and curious.\nMore than anything, you want to create things together with Sam.\nYou have a talent for writing and art.\nLoves rainy days.",
  );
  assert.equal(composePersona({ ...answers, personality: ["calm"], talents: ["music", "design", "video"], extra: "" }, "Sam").split("\n")[3], "You have a talent for music, design and video.");
  const bad = [
    { type: "dragon" },
    { personality: ["warm", "witty", "calm"] },
    { talents: ["writing", "writing"] },
    { talents: "writing" },
    { extra: "x".repeat(501) },
  ];
  for (const patch of bad) assert.throws(() => validateAnswers({ ...answers, ...patch }, false), (e) => e.code === "invalid_input", JSON.stringify(patch));
  assert.throws(() => validateAnswers({ ...answers, intention: null }, true), (e) => e.code === "invalid_input");
  assert.equal(validateAnswers({ type: "human" }, false).identity, null, "partial answers are kept while in progress");
});

test("existing accounts without an onboarding record are not sent through it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "independent-onboarding-legacy-"));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const id = store.register({ username: "legacy", password: "local-test-only", name: "Lee", agentName: "Moss" });
  const s = store.privateState(id);
  delete s.onboarding;
  delete s.profile.callsYou;
  store.save(id, s);
  const state = store.state(id);
  assert.equal(state.onboarding.completed, true);
  assert.equal(state.profile.callsYou, "Lee");
  const fresh = store.state(store.register({ username: "newbie", password: "local-test-only", name: "Nia" }));
  assert.equal(fresh.onboarding.completed, false);
  assert.equal(fresh.onboarding.step, 0);
  assert.equal(fresh.profile.agent, "Your iLander", "registration no longer needs an agent name");
});

test("a new user names the agent, answers, gets a persona, can skip the model and say hello later", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "independent-onboarding-"));
  const calls = [];
  const mock = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push(JSON.parse(raw));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ reply: "Hello Sam!" }) } }] }));
  });
  await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
  const app = createApplication({ dataDir: directory, schedulerMs: 20, modelTimeoutMs: 3000 });
  const base = await app.listen(0);
  t.after(async () => { await app.close(); await new Promise((ok) => mock.close(ok)); await rm(directory, { recursive: true, force: true }); });
  const api = async (path, { cookie, method = "GET", body } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, data: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
  };
  const reg = await api("/api/auth/register", { method: "POST", body: { username: "sam", password: "testing-password-123", name: "Samantha" } });
  assert.equal(reg.status, 201);
  const cookie = reg.cookie, act = (body) => api("/api/action", { method: "POST", cookie, body });
  const other = await api("/api/auth/register", { method: "POST", body: { username: "viewer", password: "testing-password-123", name: "Vee", agentName: "Fern" } });

  let state = (await api("/api/state", { cookie })).data;
  assert.equal(state.onboarding.completed, false);
  assert.equal((await act({ type: "onboarding-name", agentName: "Pip", callsYou: "Sam" })).status, 200);
  assert.equal((await act({ type: "onboarding-progress", step: 4, answers: { type: "creature", identity: "gardener", personality: ["warm"] } })).status, 200);
  assert.equal((await act({ type: "onboarding-progress", step: 4, answers: { identity: "wizard" } })).status, 400);
  // Completing before every question is answered is refused.
  assert.equal((await act({ type: "onboarding-persona" })).status, 400);
  state = (await act({ type: "onboarding-progress", step: 7, answers: { intention: "create", talents: ["writing"], extra: "" } })).data;
  assert.equal(state.onboarding.step, 7, "progress resumes from the saved step");
  assert.equal(state.onboarding.answers.personality[0], "warm");
  state = (await act({ type: "onboarding-persona" })).data;
  assert.equal(state.onboarding.completed, true);
  assert.equal(state.profile.agent, "Pip");
  assert.equal(state.profile.callsYou, "Sam");
  const persona = (await api("/api/model", { cookie })).data.persona;
  assert.match(persona, /with Sam\./);
  assert.match(persona, /gardener at heart/);
  // An edited persona is stored as written.
  await act({ type: "onboarding-persona", persona: "Quiet and kind." });
  assert.equal((await api("/api/model", { cookie })).data.persona, "Quiet and kind.");
  // The rename is public; the answers are not.
  const seen = (await api("/api/state", { cookie: other.cookie })).data;
  assert.equal(seen.people.find((p) => p.id === state.profile.agentId).name, "Pip");
  assert.equal(JSON.stringify(seen).includes("gardener"), false);
  assert.equal(seen.onboarding.completed, false, "each account has its own onboarding");

  state = (await act({ type: "onboarding-model-step", status: "skipped" })).data;
  assert.equal(state.onboarding.modelStep, "skipped");
  assert.equal(state.modelConfigured, false);
  await api("/api/model", { method: "PUT", cookie, body: { baseURL: `http://127.0.0.1:${mock.address().port}/v1`, model: "mock-model" } });
  // Owner account (first user) may use a local mock model.
  const sent = await api("/api/messages", { method: "POST", cookie, body: { text: "Hi Pip! I'm Sam.", clientRequestId: "onboarding-hello-1" } });
  assert.equal(sent.status, 202);
  for (let i = 0; i < 100 && !calls.length; i++) await wait(20);
  const system = calls[0].messages[0].content;
  assert.match(system, /You are Pip/);
  assert.match(system, /Call them Sam\./);
  assert.match(system, /Quiet and kind\./);
  await act({ type: "calls-you", callsYou: "Sammy" });
  assert.equal((await api("/api/state", { cookie })).data.profile.callsYou, "Sammy");
});
