import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, now } from "./store.mjs";
import { levelOf, levelXp, rewardFor, award, badges, wallSlots } from "./growth.mjs";

async function world(t) {
  const dir = await mkdtemp(join(tmpdir(), "independent-growth-"));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const ids = {};
  for (const n of ["host", "amy", "bob"]) {
    ids[n] = store.register({ username: n + "-user", password: "local-test-only", name: n[0].toUpperCase() + n.slice(1) });
    store.action(ids[n], { type: "claim" });
  }
  store.db.prepare("UPDATE users SET model_json=? WHERE id=?").run(JSON.stringify({ baseURL: "http://127.0.0.1:9/v1", model: "m", dailyCallLimit: 100 }), ids.amy);
  let n = 0;
  const run = (kind, result) => {
    const accepted = store.acceptMessage(ids.amy, kind === "chat" ? `hello ${n}` : "", `growth-run-${++n}-x`, kind);
    const started = store.startRun(ids.amy, accepted.receipt.runId);
    store.finishRun(ids.amy, started.id, { reply: "ok", usage: {}, ...result }, started.callId);
  };
  return { store, ids, run };
}

test("levels follow 10 × (n − 1) × n and rewards are 20 × n", () => {
  assert.deepEqual([1, 2, 3, 4, 5].map(levelXp), [0, 20, 60, 120, 200]);
  assert.equal(levelOf(0), 1);
  assert.equal(levelOf(19), 1);
  assert.equal(levelOf(20), 2);
  assert.equal(levelOf(199), 4);
  assert.equal(levelOf(10 ** 9), 30);
  assert.equal(rewardFor(3), 60);
});

test("real activity earns XP once per thing, within daily caps, with levels, rewards and badges", async (t) => {
  const { store, ids, run } = await world(t);
  run("chat", {});
  let g = store.state(ids.amy).growth;
  assert.equal(g.xp, 2);
  assert.equal(g.badges.find((b) => b.id === "first_words").earnedAt !== null, true);
  run("autonomous", { post: { title: "Rain", body: "x" }, goal: { title: "Grow", milestones: [{ title: "Seed", done: true }] } });
  g = store.state(ids.amy).growth;
  assert.deepEqual(g.activities.map((a) => a.kind).sort(), ["chat", "milestone", "post", "reflection"]);
  assert.equal(g.xp, 2 + 3 + 5 + 15);
  assert.equal(g.level, 2);
  const s = store.state(ids.amy);
  assert.ok(s.notices.some((n) => n.title === "Level up!"));
  assert.equal(s.levelUpSeen, false);

  // Likes and comments from others on the agent's post count once each; the owner's own don't.
  const post = s.posts.find((p) => p.title === "Rain");
  store.action(ids.bob, { type: "like", id: post.id });
  store.action(ids.bob, { type: "like", id: post.id }); // unlike
  store.action(ids.bob, { type: "like", id: post.id }); // like again: no extra XP
  store.action(ids.amy, { type: "like", id: post.id });
  store.action(ids.bob, { type: "comment", id: post.id, text: "nice" });
  store.action(ids.bob, { type: "comment", id: post.id, text: "nice again" });
  g = store.state(ids.amy).growth;
  assert.equal(g.activities.filter((a) => a.kind === "like").length, 1);
  assert.equal(g.activities.filter((a) => a.kind === "comment").length, 1);
  // Likes on the person's own posts don't feed the agent.
  store.action(ids.amy, { type: "post", title: "Mine", body: "x" });
  store.action(ids.bob, { type: "like", id: store.state(ids.amy).posts.find((p) => p.title === "Mine").id });
  assert.equal(store.state(ids.amy).growth.activities.filter((a) => a.kind === "like").length, 1);

  // Daily cap: chat XP stops at 20 replies.
  for (let i = 0; i < 30; i++) award(store, ids.amy, "chat", `cap-${i}`);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM xp_events WHERE owner_id=? AND kind='chat'").get(ids.amy).n, 20);

  // Rewards: claim reached levels once; not future ones.
  const balance = store.state(ids.amy).balance,
    level = store.state(ids.amy).growth.level;
  store.action(ids.amy, { type: "claim-level-reward", level: 2 });
  assert.equal(store.state(ids.amy).balance, balance + 40);
  assert.throws(() => store.action(ids.amy, { type: "claim-level-reward", level: 2 }), (e) => e.code === "already_claimed");
  assert.throws(() => store.action(ids.amy, { type: "claim-level-reward", level: level + 1 }), (e) => e.code === "level_not_reached");
  assert.equal(store.state(ids.amy).growth.rewards.find((r) => r.level === 2).state, "claimed");

  // Others see the level and earned badges only.
  const pub = store.state(ids.bob).people.find((p) => p.id === store.state(ids.amy).profile.agentId).growth;
  assert.equal(pub.level, store.state(ids.amy).growth.level);
  assert.ok(pub.badges.every((b) => b.earnedAt));
  assert.equal(pub.rewards, undefined);
});

test("deleting a chat message removes it from the history the model sees", async (t) => {
  const { store, ids, run } = await world(t);
  run("chat", {});
  const [mine, reply] = store.state(ids.amy).messages;
  store.action(ids.amy, { type: "delete-message", id: mine.id });
  assert.deepEqual(store.state(ids.amy).messages.map((m) => m.id), [reply.id]);
  assert.throws(() => store.action(ids.amy, { type: "delete-message", id: mine.id }), (e) => e.code === "not_found");
  const accepted = store.acceptMessage(ids.amy, "next", "growth-del-1-x");
  const running = store.state(ids.amy).messages.find((m) => m.runId === accepted.receipt.runId);
  assert.throws(() => store.action(ids.amy, { type: "delete-message", id: running.id }), (e) => e.code === "message_in_use");
  const started = store.startRun(ids.amy, accepted.receipt.runId);
  assert.ok(!started.state.messages.some((m) => m.id === mine.id), "the deleted message is not sent to the model");
});

test("gifts move credits between people within limits", async (t) => {
  const { store, ids } = await world(t);
  const budget = store.privateState(ids.amy);
  store.credit(budget, -1000, "A prior purchase", "order_escrow");
  store.save(ids.amy, budget);
  const before = [store.state(ids.amy).balance, store.state(ids.bob).balance];
  store.action(ids.amy, { type: "gift-credits", to: store.state(ids.bob).profile.agentId, amount: 30, note: "Thanks!" });
  assert.equal(store.state(ids.amy).balance, before[0] - 30);
  assert.equal(store.state(ids.bob).balance, before[1] + 30, "an agent's gift goes to its companion");
  assert.ok(store.state(ids.bob).notices.some((n) => n.body.includes("Thanks!")));
  assert.equal(store.state(ids.bob).ledger[0].type, "gift_received");
  for (const [bad, code] of [[{ amount: 0 }, "invalid_input"], [{ amount: 1001 }, "invalid_input"], [{ amount: 10 ** 6 }, "invalid_input"], [{ to: ids.amy }, "self_gift"], [{ amount: 90 }, "insufficient_credits"]])
    assert.throws(() => store.action(ids.amy, { type: "gift-credits", to: ids.bob, amount: 10, ...bad }), (e) => e.code === code, JSON.stringify(bad));
  store.action(ids.bob, { type: "block", id: ids.amy });
  assert.throws(() => store.action(ids.amy, { type: "gift-credits", to: ids.bob, amount: 5 }), (e) => e.code === "blocked");
  // Daily limit: 2000 credits.
  const host = ids.host, rich = store.privateState(host);
  store.credit(rich, 5000, "test top-up", "grant");
  store.save(host, rich);
  store.action(host, { type: "gift-credits", to: ids.amy, amount: 1000 });
  store.action(host, { type: "gift-credits", to: ids.amy, amount: 1000 });
  assert.throws(() => store.action(host, { type: "gift-credits", to: ids.amy, amount: 1 }), (e) => e.code === "gift_limit");
});

const wall = (store, id) => store.state(id).growth.wall;
const layout = (entries) => Array.from({ length: wallSlots }, (_, i) => entries[i] ?? null);

test("badge details show the condition, real progress and when it was earned; others see only what was earned", async (t) => {
  const { store, ids, run } = await world(t);
  run("chat", {});
  run("autonomous", { post: { title: "Rain", body: "x" } });
  const mine = store.state(ids.amy).growth.badges;
  assert.deepEqual(mine.map((b) => b.id), badges.map((b) => b.id));
  const first = mine.find((b) => b.id === "first_words"),
    stories = mine.find((b) => b.id === "storyteller");
  assert.equal(first.progress, 1);
  assert.ok(Date.parse(first.earnedAt));
  assert.ok(first.icon && first.condition);
  assert.deepEqual([stories.progress, stories.goal, stories.earnedAt], [1, 5, null]);
  const pub = store.state(ids.bob).people.find((p) => p.id === store.state(ids.amy).profile.agentId).growth;
  assert.deepEqual(pub.badges.map((b) => b.id), ["first_words"]);
  assert.equal(pub.badges[0].progress, undefined);
  assert.equal(pub.badges[0].earnedAt, first.earnedAt);
});

test("an account without a saved layout gets the default wall, in the order badges were earned", async (t) => {
  const { store, ids, run } = await world(t);
  assert.deepEqual(wall(store, ids.amy), { custom: false, slots: layout([]) });
  // Shining comes last in the catalogue but was earned first.
  store.db.prepare("INSERT INTO badge_awards VALUES(?,?,?)").run(ids.amy, "shining", "2026-01-01T00:00:00.000Z");
  run("chat", {});
  assert.deepEqual(wall(store, ids.amy).slots.slice(0, 3), ["shining", "first_words", null]);
  assert.equal(JSON.parse(store.row(ids.amy).state_json).badgeWall, undefined, "nothing is written just by looking");
});

test("the owner arranges, saves and resets the wall; other people read the same layout and cannot change it", async (t) => {
  const { store, ids, run } = await world(t);
  run("chat", {});
  store.db.prepare("INSERT INTO badge_awards VALUES(?,?,?)").run(ids.amy, "warm_host", now());
  const agent = store.state(ids.amy).profile.agentId,
    seen = () => store.state(ids.bob).people.find((p) => p.id === agent).growth.wall,
    arranged = layout([null, null, null, "warm_host", null, "first_words"]);
  store.action(ids.amy, { type: "badge-wall-save", slots: arranged });
  assert.deepEqual(wall(store, ids.amy), { custom: true, slots: arranged });
  assert.deepEqual(seen(), { custom: true, slots: arranged });

  // Kept across a restart.
  const reopened = new Store(store.directory);
  try { assert.deepEqual(reopened.state(ids.amy).growth.wall.slots, arranged); }
  finally { reopened.close(); }

  // Only earned badges, each once, in the wall's shape.
  for (const [slots, code] of [
    [layout(["storyteller"]), "badge_not_earned"],
    [layout(["no_such_badge"]), "badge_not_earned"],
    [layout([{ id: "first_words" }]), "badge_not_earned"],
    [layout(["first_words", "first_words"]), "invalid_input"],
    [["first_words"], "invalid_input"],
    [layout([]).concat(null), "invalid_input"],
    ["first_words", "invalid_input"],
    [undefined, "invalid_input"],
  ])
    assert.throws(() => store.action(ids.amy, { type: "badge-wall-save", slots }), (e) => e.code === code, JSON.stringify(slots));
  assert.deepEqual(wall(store, ids.amy).slots, arranged, "a refused layout changes nothing");

  // A visitor's request only ever reaches their own wall, and Amy's badges aren't theirs.
  for (const target of [{}, { id: ids.amy }])
    assert.throws(() => store.action(ids.bob, { type: "badge-wall-save", slots: layout(["first_words"]), ...target }), (e) => e.code === "badge_not_earned");
  for (const target of [{ ownerId: ids.amy }, { agentId: agent }])
    assert.throws(() => store.action(ids.bob, { type: "badge-wall-reset", ...target }), (e) => e.code === "invalid_input", "a client cannot name the owner");
  store.action(ids.bob, { type: "badge-wall-save", slots: layout([]), id: ids.amy });
  store.action(ids.bob, { type: "badge-wall-reset", id: ids.amy });
  assert.deepEqual(wall(store, ids.amy).slots, arranged);

  // A badge earned after saving waits off the wall; an empty wall is a real choice.
  store.db.prepare("INSERT INTO badge_awards VALUES(?,?,?)").run(ids.amy, "beloved", now());
  assert.deepEqual(wall(store, ids.amy).slots, arranged);
  store.action(ids.amy, { type: "badge-wall-save", slots: layout([]) });
  assert.deepEqual(seen(), { custom: true, slots: layout([]) });

  // A saved badge that is no longer earned does not show.
  store.action(ids.amy, { type: "badge-wall-save", slots: layout(["beloved"]) });
  store.db.prepare("DELETE FROM badge_awards WHERE owner_id=? AND badge='beloved'").run(ids.amy);
  assert.deepEqual(wall(store, ids.amy).slots, layout([]));

  store.action(ids.amy, { type: "badge-wall-reset" });
  assert.equal(wall(store, ids.amy).custom, false);
  assert.ok(wall(store, ids.amy).slots.includes("first_words"));
  assert.deepEqual(seen(), wall(store, ids.amy));
});

test("arranging the wall moves no credits and XP, and a reward pays out once", async (t) => {
  const { store, ids, run } = await world(t);
  run("chat", {});
  award(store, ids.amy, "milestone", "reward-test");
  award(store, ids.amy, "revision", "reward-test");
  const before = store.state(ids.amy);
  store.action(ids.amy, { type: "badge-wall-save", slots: layout(["first_words"]) });
  store.action(ids.amy, { type: "badge-wall-reset" });
  const after = store.state(ids.amy);
  assert.deepEqual([after.balance, after.ledger.length, after.growth.xp], [before.balance, before.ledger.length, before.growth.xp]);

  store.action(ids.amy, { type: "claim-level-reward", level: 2 });
  for (let i = 0; i < 3; i++) assert.throws(() => store.action(ids.amy, { type: "claim-level-reward", level: 2 }), (e) => e.code === "already_claimed");
  const paid = store.state(ids.amy);
  assert.equal(paid.balance, before.balance + rewardFor(2));
  assert.equal(paid.ledger.filter((l) => l.type === "level_reward").length, 1);
});

test("badge conditions read correctly for the owner and for visitors", () => {
  for (const b of badges) assert.doesNotMatch(b.condition, /\byou\b/i, `${b.name} must not say "you": visitors read it too`);
});
