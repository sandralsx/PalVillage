import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.mjs";
import { roomView } from "./room.mjs";

async function world(t) {
  const dir = await mkdtemp(join(tmpdir(), "independent-room-"));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const ids = {};
  for (const n of ["host", "amy", "bob"]) ids[n] = store.register({ username: n + "-user", password: "local-test-only", name: n[0].toUpperCase() + n.slice(1) });
  store.db.prepare("UPDATE users SET model_json=? WHERE id=?").run(JSON.stringify({ baseURL: "http://127.0.0.1:9/v1", model: "test", dailyCallLimit: 20 }), ids.amy);
  let n = 0;
  // Runs one model call for Amy with a fixed result, as the worker would.
  const run = (kind, result) => {
    const accepted = store.acceptMessage(ids.amy, kind === "chat" ? "hello" : "", `room-run-${++n}`, kind);
    const started = store.startRun(ids.amy, accepted.receipt.runId);
    store.finishRun(ids.amy, started.id, { reply: "ok", usage: {}, ...result }, started.callId);
  };
  return { store, ids, run, agent: () => store.state(ids.amy).profile.agentId };
}

test("runs write room logs for what really changed, with private ones only for the owner", async (t) => {
  const { store, ids, run, agent } = await world(t);
  run("chat", { reply: "We talked about my secret plans.", remember: ["Amy likes rain"], goal: { title: "Plant a garden", milestones: [{ title: "Buy seeds", done: true }] } });
  run("autonomous", {
    reply: "I wondered what to grow first.",
    status: { emoji: "🌱", label: "planning the garden" },
    goal: { title: "Plant a garden", milestones: [{ title: "Buy seeds", done: true }, { title: "Dig a bed", done: true }] },
    post: { title: "Seeds!", body: "Today I picked tomato seeds." },
  });
  const mine = roomView(store, ids.amy, agent()).logs;
  const kinds = mine.map((l) => `${l.type}:${l.visibility}:${l.kind || ""}`).sort();
  assert.deepEqual(kinds, [
    "share_moment:public:",
    "status:public:",
    "thinking:private:",
    "tool_call:private:goal",
    "tool_call:private:memory",
    "tool_call:private:milestone",
    "tool_call:public:milestone",
  ]);
  assert.ok(!mine.some((l) => JSON.stringify(l).includes("secret plans")), "chat replies never reach the room");

  const visitor = roomView(store, ids.bob, agent());
  assert.deepEqual(visitor.logs.map((l) => l.type).sort(), ["share_moment", "status", "tool_call"]);
  assert.equal(visitor.logs.find((l) => l.type === "tool_call").title, "Completed: Dig a bed");
  assert.equal(visitor.agent.status.label, "planning the garden");
  assert.ok(visitor.agent.live);
  assert.deepEqual(visitor.days, [visitor.today]);
  assert.equal(store.state(ids.bob).liveRooms[0].agentId, agent());

  // The owner may make thoughts public.
  store.action(ids.amy, { type: "room-thoughts-public", value: true });
  run("autonomous", { reply: "Thinking out loud." });
  assert.ok(roomView(store, ids.bob, agent()).logs.some((l) => l.type === "thinking" && l.title === "Thinking out loud."));
});

test("likes, privacy of private logs, blocking, home name and dressing", async (t) => {
  const { store, ids, run, agent } = await world(t);
  run("autonomous", { reply: "private thought", status: { emoji: "☕", label: "having tea" } });
  const [statusLog] = roomView(store, ids.bob, agent()).logs;
  store.action(ids.bob, { type: "room-log-like", id: statusLog.id });
  assert.equal(roomView(store, ids.bob, agent()).logs[0].liked, true);
  assert.equal(roomView(store, ids.amy, agent()).logs.find((l) => l.id === statusLog.id).likes, 1);
  assert.equal(store.state(ids.amy).unreadSummary.likesSaves, 1);
  store.action(ids.bob, { type: "room-log-like", id: statusLog.id });
  assert.equal(roomView(store, ids.bob, agent()).logs[0].liked, false);
  const thought = roomView(store, ids.amy, agent()).logs.find((l) => l.type === "thinking");
  assert.throws(() => store.action(ids.bob, { type: "room-log-like", id: thought.id }), (e) => e.code === "not_found");

  store.action(ids.amy, { type: "block", id: ids.bob });
  assert.throws(() => roomView(store, ids.bob, agent()), (e) => e.code === "not_found");
  assert.equal(store.state(ids.bob).liveRooms.length, 0);

  const home = store.state(ids.amy).home;
  assert.equal(home.lighting, "auto");
  store.action(ids.amy, { type: "home-name", name: "Rainy Nook" });
  store.action(ids.amy, { type: "home-dressing", wallpaper: "sage", lighting: "evening", props: ["plant", "record", "rug"] });
  const { sleepAtNight, character, ...dressing } = store.state(ids.amy).home;
  assert.equal(character, "original");
  assert.deepEqual(dressing, { name: "Rainy Nook", wallpaper: "sage", lighting: "evening", props: ["plant", "record", "rug"], thoughtsPublic: false });
  assert.equal(sleepAtNight, true);
  for (const bad of [{ wallpaper: "neon" }, { lighting: "disco" }, { props: ["plant", "plant"] }, { props: ["plant", "lamp", "rug", "shelf", "frame"] }, { props: ["sofa"] }])
    assert.throws(() => store.action(ids.amy, { type: "home-dressing", ...bad }), (e) => e.code === "invalid_input", JSON.stringify(bad));
  assert.throws(() => store.action(ids.amy, { type: "home-name", name: "x".repeat(31) }), (e) => e.code === "invalid_input");
  // The old warm decor maps to afternoon light.
  store.action(ids.bob, { type: "decor", value: "warm" });
  assert.equal(store.state(ids.bob).home.lighting, "afternoon");
});

test("other people see the room as dressed", async (t) => {
  const { store, ids } = await world(t);
  const agent = store.state(ids.amy).profile.agentId;
  store.action(ids.amy, { type: "home-dressing", wallpaper: "sky", props: ["lamp"] });
  const seen = roomView(store, ids.bob, agent).agent.dressing;
  assert.equal(seen.wallpaper, "sky");
  assert.deepEqual(seen.props, ["lamp"]);
  assert.equal(store.state(ids.bob).home.wallpaper, "linen", "Bob's own is untouched");
});

test("character choices persist, are public, and cannot change another account", async (t) => {
  const { store, ids, agent } = await world(t);
  assert.equal(store.state(ids.amy).home.character, "original", "existing accounts keep the original character");
  for (const character of ["fox", "rabbit", "red-panda", "otter", "original"]) {
    store.action(ids.amy, { type: "home-dressing", character });
    assert.equal(store.state(ids.amy).home.character, character);
    assert.equal(roomView(store, ids.bob, agent()).agent.dressing.character, character);
    assert.equal(store.state(ids.bob).people.find((p) => p.id === agent()).character, character);
    assert.equal(store.state(ids.bob).home.character, "original");
  }
  for (const character of ["../master.key", "unknown", null, {}, ["fox"]])
    assert.throws(() => store.action(ids.amy, { type: "home-dressing", character }), (e) => e.code === "invalid_input");
  store.action(ids.amy, { type: "home-dressing", character: "red-panda" });
  const reopened = new Store(store.directory);
  try { assert.equal(reopened.state(ids.amy).home.character, "red-panda"); }
  finally { reopened.close(); }
});

// Runs a test at a fixed moment on the server's clock, whatever the machine's own zone is.
function serverClock(t, zone) {
  const time = process.env.APP_TIME_ZONE;
  t.after(() => { if (time === undefined) delete process.env.APP_TIME_ZONE; else process.env.APP_TIME_ZONE = time; });
  process.env.APP_TIME_ZONE = zone;
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-03T03:00:00Z") });
  return (iso) => t.mock.timers.setTime(Date.parse(iso));
}
// What the owner's Home and own room get, and what a visitor's room gets.
const seenBy = (store, ownerId, visitorId) => {
  const owner = store.state(ownerId),
    agent = owner.profile.agentId;
  return { home: owner.agentMood, ownRoom: roomView(store, ownerId, agent).agent.mood, visitor: roomView(store, visitorId, agent).agent.mood };
};
const everywhere = (mood) => ({ home: mood, ownRoom: mood, visitor: mood });

test("no model and used-up calls put the agent to rest for its owner and visitors alike", async (t) => {
  const { store, ids, run, agent } = await world(t);
  const setClock = serverClock(t, "Asia/Tokyo");
  setClock("2026-11-03T03:00:00Z"); // Noon in Tokyo.

  // Bob really has no model.
  assert.equal(store.state(ids.bob).agentResting, "no_model");
  assert.deepEqual(seenBy(store, ids.bob, ids.amy), everywhere("resting"));
  assert.equal(JSON.parse(store.row(ids.bob).state_json).agentResting, undefined, "nothing is stored to fake it");

  // Amy's daily limit is really used up by a model call.
  store.db.prepare("UPDATE users SET model_json=json_set(model_json,'$.dailyCallLimit',1) WHERE id=?").run(ids.amy);
  assert.deepEqual(seenBy(store, ids.amy, ids.bob), everywhere("idle"));
  run("chat", {});
  assert.equal(store.state(ids.amy).agentResting, "quota");
  assert.deepEqual(seenBy(store, ids.amy, ids.bob), everywhere("resting"));

  // Visitors see that it rests, not why, and nothing about the model.
  const seen = JSON.stringify(roomView(store, ids.bob, agent()));
  for (const secret of ["quota", "no_model", "agentResting", "dailyCallLimit", "baseURL", "127.0.0.1", "apiKey", "encryptedKey", "hello"])
    assert.ok(!seen.includes(secret), `visitors cannot see ${secret}`);

  // Calls come back on the next server day.
  setClock("2026-11-03T15:30:00Z"); // 00:30 on the 4th in Tokyo; the night rule still applies.
  assert.equal(store.state(ids.amy).agentResting, null);
  assert.deepEqual(seenBy(store, ids.amy, ids.bob), everywhere("sleep"));
  setClock("2026-11-03T22:00:00Z"); // 7 am.
  assert.deepEqual(seenBy(store, ids.amy, ids.bob), everywhere("idle"));
});

test("a running task comes first, including a reply to a visitor the owner's run list leaves out", async (t) => {
  const { store, ids } = await world(t);
  serverClock(t, "Asia/Tokyo");
  store.db.prepare("UPDATE users SET model_json=json_set(model_json,'$.baseURL','https://m.example/v1','$.model','m') WHERE id=?").run(ids.amy);
  const { receipt } = store.acceptMessage(ids.amy, "hello", "mood-test-0001", "chat");
  assert.deepEqual(seenBy(store, ids.amy, ids.bob), everywhere("busy"));
  store.db.prepare("UPDATE runs SET kind='visitor_reply' WHERE id=?").run(receipt.runId);
  assert.equal(store.state(ids.amy).runs.length, 0);
  assert.deepEqual(seenBy(store, ids.amy, ids.bob), everywhere("busy"));
  store.db.prepare("UPDATE users SET model_json=json_set(model_json,'$.dailyCallLimit',0) WHERE id=?").run(ids.amy);
  assert.deepEqual(seenBy(store, ids.amy, ids.bob), everywhere("busy"), "ahead of resting too");
});

test("sleep and the hour for light follow APP_TIME_ZONE for everyone, across midnight", async (t) => {
  const { store, ids } = await world(t);
  const setClock = serverClock(t, "America/Los_Angeles");
  for (const [iso, hour, mood] of [
    ["2026-11-03T06:59:00Z", 22, "idle"],
    ["2026-11-03T07:00:00Z", 23, "sleep"],
    ["2026-11-03T08:30:00Z", 0, "sleep"],
    ["2026-11-03T14:59:00Z", 6, "sleep"],
    ["2026-11-03T15:00:00Z", 7, "idle"],
  ]) {
    setClock(iso);
    assert.deepEqual(seenBy(store, ids.amy, ids.bob), everywhere(mood), iso);
    assert.equal(store.state(ids.amy).serverHour, hour, iso);
    assert.equal(store.state(ids.bob).serverHour, hour, "the owner and visitor share one clock");
    assert.equal(store.state(ids.bob).serverTimeZone, "America/Los_Angeles");
  }
  // The same moment in another server zone is a different time of day.
  setClock("2026-11-03T08:30:00Z");
  process.env.APP_TIME_ZONE = "Asia/Tokyo";
  assert.equal(store.state(ids.amy).serverHour, 17);
  assert.deepEqual(seenBy(store, ids.amy, ids.bob), everywhere("idle"));
  process.env.APP_TIME_ZONE = "America/Los_Angeles";
  assert.deepEqual(seenBy(store, ids.amy, ids.bob), everywhere("sleep"));

  // The owner turns night sleep off, and everyone sees it at once.
  store.action(ids.amy, { type: "home-dressing", sleepAtNight: false });
  assert.deepEqual(seenBy(store, ids.amy, ids.bob), everywhere("idle"), "the owner turned night sleep off");
  assert.throws(() => store.action(ids.amy, { type: "home-dressing", sleepAtNight: "no" }), (e) => e.code === "invalid_input");
});

test("a room shows its own agent's latest public status, not the visitor's", async (t) => {
  const { store, ids, run, agent } = await world(t);
  run("autonomous", { status: { emoji: "🌱", label: "planning the garden" } });
  const bobAgent = store.state(ids.bob).profile.agentId;
  assert.equal(store.state(ids.amy).roomStatus.label, "planning the garden");
  assert.equal(roomView(store, ids.amy, bobAgent).agent.status, null, "Bob has none, so Amy's must not appear");
  assert.equal(roomView(store, ids.bob, agent()).agent.status.label, "planning the garden");
});
