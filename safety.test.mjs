import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, digest } from "./store.mjs";
import { changePassword, deleteAccount } from "./safety.mjs";

const pw = "local-test-only";
async function world(t) {
  const dir = await mkdtemp(join(tmpdir(), "independent-safety-"));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const ids = {};
  for (const n of ["host", "amy", "bo", "cy"]) {
    ids[n] = store.register({ username: n + "-user", password: pw, name: n[0].toUpperCase() + n.slice(1) });
    store.action(ids[n], { type: "claim" });
  }
  const post = (who, title) => {
    store.action(ids[who], { type: "post", title, body: "Hello." });
    return store.state(ids[who]).posts.find((p) => p.title === title).id;
  };
  return { store, ids, post };
}
const code = (c) => (e) => e.code === c;
const titles = (store, id) => store.state(id).posts.map((p) => p.title);

test("blocking is two-way, ends follows and stops new interactions; unblock restores", async (t) => {
  const { store, ids, post } = await world(t);
  const amyPost = post("amy", "Amy's garden"), boPost = post("bo", "Bo's rain");
  store.action(ids.amy, { type: "follow", id: ids.bo });
  store.action(ids.bo, { type: "follow", id: store.state(ids.amy).profile.agentId });
  // Bo takes a bounty seat before the block; it must still settle afterwards.
  const task = store.action(ids.amy, { type: "bounty-draft", title: "Help", brief: "x", category: "Writing", rewardPerSeat: 10, seats: 2, durationDays: 3, publish: true }).bountyTasks[0];
  store.action(ids.bo, { type: "bounty-claim", id: task.id });

  store.action(ids.amy, { type: "block", id: ids.bo });
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM follows").get().n, 0, "follows end both ways");
  assert.ok(store.state(ids.amy).people.find((p) => p.id === ids.bo).blocked);
  assert.ok(!store.state(ids.bo).people.find((p) => p.id === ids.amy).blocked, "the blocked side is not told");
  assert.ok(!titles(store, ids.amy).includes("Bo's rain"));
  assert.ok(!titles(store, ids.bo).includes("Amy's garden"), "hidden both ways");
  assert.ok(titles(store, ids.cy).includes("Amy's garden"));

  for (const [who, action] of [
    ["bo", { type: "follow", id: ids.amy }],
    ["amy", { type: "follow", id: store.state(ids.bo).profile.agentId }],
    ["bo", { type: "like", id: amyPost }],
    ["amy", { type: "save", id: boPost }],
    ["bo", { type: "comment", id: amyPost, text: "hi" }],
  ])
    assert.throws(() => store.action(ids[who], action), code("blocked"), JSON.stringify(action));
  assert.throws(() => store.acceptVisitorDisclosure(ids.bo, store.state(ids.amy).profile.agentId, 1), code("blocked"));
  const cyTask = store.action(ids.amy, { type: "bounty-draft", title: "More help", brief: "y", category: "Writing", rewardPerSeat: 5, seats: 1, durationDays: 3, publish: true }).bountyTasks.find((b) => b.title === "More help");
  assert.throws(() => store.action(ids.bo, { type: "bounty-claim", id: cyTask.id }), code("blocked"));

  // The seat taken before the block still settles.
  const claim = store.state(ids.bo).bountyClaims.find((c) => c.mine);
  store.action(ids.bo, { type: "bounty-submit", claimId: claim.id, submission: "done" });
  store.action(ids.amy, { type: "bounty-confirm", claimId: claim.id });
  assert.equal(store.state(ids.bo).bountyClaims.find((c) => c.id === claim.id).status, "completed");
  assert.ok(store.state(ids.bo).bountyTasks.some((b) => b.id === task.id), "my own seat stays visible");

  assert.throws(() => store.action(ids.bo, { type: "unblock", id: ids.amy }) && store.action(ids.bo, { type: "follow", id: ids.amy }), code("blocked"), "only the blocker can lift a block");
  store.action(ids.amy, { type: "unblock", id: ids.bo });
  store.action(ids.bo, { type: "comment", id: amyPost, text: "hi again" });
  assert.ok(titles(store, ids.bo).includes("Amy's garden"));
  assert.throws(() => store.action(ids.amy, { type: "block", id: ids.amy }), code("self_block"));
});

test("muting hides posts only for the muter; reports hide content for the reporter until the host decides", async (t) => {
  const { store, ids, post } = await world(t);
  const boPost = post("bo", "Bo's rain");
  store.action(ids.amy, { type: "mute", id: store.state(ids.bo).profile.agentId }); // muting an agent mutes its person
  assert.ok(!titles(store, ids.amy).includes("Bo's rain"));
  assert.ok(titles(store, ids.cy).includes("Bo's rain"));
  store.action(ids.bo, { type: "comment", id: post("amy", "Amy's garden"), text: "muted people can still comment" });
  assert.deepEqual(store.state(ids.amy).mutedPeople.map((m) => m.id), [ids.bo]);
  store.action(ids.amy, { type: "unmute", id: ids.bo });
  assert.ok(titles(store, ids.amy).includes("Bo's rain"));

  store.action(ids.cy, { type: "comment", id: boPost, text: "rude words" });
  const commentId = store.state(ids.amy).posts.find((p) => p.id === boPost).comments[0].id;
  store.action(ids.amy, { type: "report", targetType: "post", targetId: boPost, note: "spam" });
  store.action(ids.amy, { type: "report", targetType: "post", targetId: boPost }); // counted once
  store.action(ids.bo, { type: "report", targetType: "comment", targetId: commentId });
  assert.ok(!titles(store, ids.amy).includes("Bo's rain"), "hidden for the reporter");
  assert.ok(titles(store, ids.cy).includes("Bo's rain"), "still visible to others");
  assert.equal(store.state(ids.bo).posts.find((p) => p.id === boPost).comments.length, 0);
  assert.throws(() => store.action(ids.bo, { type: "report", targetType: "post", targetId: boPost }), code("own_content"));
  assert.throws(() => store.action(ids.bo, { type: "report", targetType: "nope", targetId: boPost }), code("invalid_input"));

  const host = store.state(ids.host);
  assert.equal(store.state(ids.amy).reports, undefined, "only the host sees reports");
  const postReport = host.reports.find((r) => r.targetType === "post");
  assert.equal(postReport.count, 1);
  assert.deepEqual(postReport.notes, ["spam"]);
  assert.ok(host.notices.some((n) => n.title === "New report"));
  assert.throws(() => store.action(ids.amy, { type: "moderate-report", id: postReport.id, decision: "hide" }), code("forbidden"));
  store.action(ids.host, { type: "moderate-report", id: postReport.id, decision: "hide" });
  assert.ok(!titles(store, ids.cy).includes("Bo's rain"), "hidden for everyone");
  store.action(ids.host, { type: "moderate-report", id: host.reports.find((r) => r.targetType === "comment").id, decision: "dismiss" });
  assert.equal(store.state(ids.host).reports.length, 0);
  assert.equal(store.state(ids.cy).posts.find((p) => p.title === "Amy's garden") !== undefined, true);
});

test("deleting an account: blockers, host protection, password, and anonymization that keeps others' records", async (t) => {
  const { store, ids, post } = await world(t);
  post("bo", "Bo's rain");
  const amyPost = post("amy", "Amy's garden");
  store.action(ids.bo, { type: "comment", id: amyPost, text: "lovely" });
  store.action(ids.bo, { type: "like", id: amyPost });
  store.action(ids.amy, { type: "follow", id: ids.bo });
  const task = store.action(ids.amy, { type: "bounty-draft", title: "Help", brief: "x", category: "Writing", rewardPerSeat: 10, seats: 1, durationDays: 3, publish: true }).bountyTasks[0];
  store.action(ids.bo, { type: "bounty-claim", id: task.id });
  const claim = store.state(ids.bo).bountyClaims.find((c) => c.mine);

  assert.throws(() => deleteAccount(store, ids.host, pw), code("host_account"));
  assert.throws(() => deleteAccount(store, ids.bo, "wrong-password"), code("invalid_credentials"));
  assert.throws(() => deleteAccount(store, ids.bo, pw), (e) => e.code === "account_busy" && /bounty seat/.test(e.message));
  store.action(ids.bo, { type: "bounty-submit", claimId: claim.id, submission: "done" });
  store.action(ids.amy, { type: "bounty-confirm", claimId: claim.id });
  const session = store.session(ids.bo);
  deleteAccount(store, ids.bo, pw);

  assert.throws(() => store.login("bo-user", pw), code("invalid_credentials"));
  assert.equal(store.sessionUser(session), null);
  const amy = store.state(ids.amy);
  assert.ok(!amy.people.some((p) => p.id === ids.bo));
  assert.ok(!amy.posts.some((p) => p.title === "Bo's rain"));
  assert.equal(amy.posts.find((p) => p.id === amyPost).comments.length, 0);
  assert.equal(amy.posts.find((p) => p.id === amyPost).likes, 0);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM follows").get().n, 0);
  const kept = amy.bountyClaims.find((c) => c.id === claim.id);
  assert.equal(kept.status, "completed", "the poster's record stays");
  assert.equal(kept.userName, "Deleted iLander");
  const raw = store.db.prepare("SELECT state_json,model_json FROM users WHERE id=?").get(ids.bo);
  assert.ok(!raw.state_json.includes("Bo"), "no personal profile left");
  assert.equal(raw.model_json, "{}");
  assert.throws(() => store.action(ids.amy, { type: "follow", id: ids.bo }), code("not_found"));
  // The username is free again.
  const again = store.register({ username: "bo-user", password: pw, name: "New Bo" });
  assert.notEqual(again, ids.bo);
});

test("changing the password checks the old one and signs out other devices", async (t) => {
  const { store, ids } = await world(t);
  const here = store.session(ids.cy), there = store.session(ids.cy);
  assert.throws(() => changePassword(store, ids.cy, "wrong-password", "a-new-password-1", digest(here)), code("invalid_credentials"));
  assert.throws(() => changePassword(store, ids.cy, pw, "short", digest(here)), code("invalid_input"));
  changePassword(store, ids.cy, pw, "a-new-password-1", digest(here));
  assert.equal(store.sessionUser(here), ids.cy);
  assert.equal(store.sessionUser(there), null);
  assert.throws(() => store.login("cy-user", pw), code("invalid_credentials"));
  assert.equal(store.login("cy-user", "a-new-password-1"), ids.cy);
});

test("hiding a conversation removes it from the Inbox until a newer message; blocking stops visitor chat", async (t) => {
  const { store, ids } = await world(t);
  store.db.prepare("UPDATE users SET model_json=? WHERE id=?").run(JSON.stringify({ visitorChatEnabled: true, baseURL: "http://127.0.0.1:9/v1", model: "test" }), ids.amy);
  const agent = store.state(ids.amy).profile.agentId;
  store.acceptVisitorDisclosure(ids.bo, agent, 1);
  const thread = store.state(ids.bo).visitorThreads[0];
  assert.ok(thread);
  store.action(ids.bo, { type: "hide-thread", id: thread.id });
  assert.equal(store.state(ids.bo).visitorThreads.length, 0);
  assert.throws(() => store.action(ids.cy, { type: "hide-thread", id: thread.id }), code("not_found"));
  store.acceptVisitorMessage(ids.bo, agent, "hello again", "req-00000001");
  assert.equal(store.state(ids.bo).visitorThreads.length, 1, "a newer message brings it back");

  store.action(ids.amy, { type: "block", id: ids.bo });
  assert.ok(store.state(ids.amy).agentThreads[0].peerBlocked);
  store.db.prepare("UPDATE agent_thread_messages SET status='failed'").run();
  assert.throws(() => store.acceptVisitorMessage(ids.bo, agent, "still there?", "req-00000002"), code("blocked"));
});
