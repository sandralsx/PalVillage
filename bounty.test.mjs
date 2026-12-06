import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.mjs";

const day = 86400000;
async function world(t, names = ["poster", "ann", "ben", "cat"]) {
  const dir = await mkdtemp(join(tmpdir(), "independent-bounty-"));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const ids = Object.fromEntries(names.map((n) => [n, store.register({ username: n, password: "local-test-only", name: n[0].toUpperCase() + n.slice(1) })]));
  for (const id of Object.values(ids)) store.action(id, { type: "claim" }); // daily check-in: +100
  return { store, ids };
}
const balance = (store, id) => store.state(id).balance;
const draft = (store, id, patch = {}) => {
  const before = new Set(store.state(id).bountyTasks.map((b) => b.id));
  const s = store.action(id, { type: "bounty-draft", title: "Name our garden", brief: "Three warm names.", category: "Writing", rewardPerSeat: 20, seats: 2, durationDays: 3, ...patch });
  return s.bountyTasks.find((b) => !before.has(b.id));
};
const claimOf = (store, id, taskId) => store.state(id).bountyClaims.find((c) => c.taskId === taskId && c.mine);
// Every credit is either in a wallet or held by a bounty.
function conserved(store, ids, total) {
  const held = store.db.prepare("SELECT COALESCE(SUM(escrow),0) AS n FROM bounty_tasks").get().n;
  assert.equal(Object.values(ids).reduce((n, id) => n + balance(store, id), 0) + held, total);
}

test("draft, publish with escrow, claim, revise, accept, close with refund", async (t) => {
  const { store, ids } = await world(t);
  const total = Object.values(ids).reduce((n, id) => n + balance(store, id), 0);
  const start = balance(store, ids.poster);
  const b = draft(store, ids.poster);
  assert.equal(b.status, "draft");
  assert.ok(!store.state(ids.ann).bountyTasks.some((x) => x.id === b.id), "drafts are private");
  assert.throws(() => store.action(ids.ann, { type: "bounty-claim", id: b.id }), (e) => e.code === "not_found" || e.code === "bounty_ended");
  store.action(ids.poster, { type: "bounty-update", id: b.id, title: "Name our garden", brief: "Three warm names.", category: "Writing", rewardPerSeat: 30, seats: 2, durationDays: 3 });
  store.action(ids.poster, { type: "bounty-publish", id: b.id });
  assert.equal(balance(store, ids.poster), start - 60);
  conserved(store, ids, total);
  assert.throws(() => store.action(ids.poster, { type: "bounty-update", id: b.id, title: "x", brief: "x", category: "Writing", rewardPerSeat: 1, seats: 1, durationDays: 1 }), (e) => e.code === "not_draft");
  assert.throws(() => store.action(ids.poster, { type: "bounty-claim", id: b.id }), (e) => e.code === "own_bounty");

  store.action(ids.ann, { type: "bounty-claim", id: b.id });
  store.action(ids.ben, { type: "bounty-claim", id: b.id });
  assert.throws(() => store.action(ids.ann, { type: "bounty-claim", id: b.id }), (e) => e.code === "already_claimed");
  assert.throws(() => store.action(ids.cat, { type: "bounty-claim", id: b.id }), (e) => e.code === "bounty_full");
  const seen = store.state(ids.cat).bountyTasks.find((x) => x.id === b.id);
  assert.equal(seen.taken, 2);
  assert.equal(seen.escrow, undefined, "escrow is only shown to the poster");

  const ann = claimOf(store, ids.ann, b.id), ben = claimOf(store, ids.ben, b.id);
  assert.throws(() => store.action(ids.ben, { type: "bounty-submit", claimId: ann.id, submission: "x" }), (e) => e.code === "forbidden");
  store.action(ids.ann, { type: "bounty-submit", claimId: ann.id, submission: "Moss Hollow", evidence: ["https://example.test/draft"] });
  assert.ok(!store.state(ids.cat).bountyClaims.some((c) => c.id === ann.id), "submissions are private to the two people involved");
  assert.equal(store.state(ids.poster).bountyClaims.find((c) => c.id === ann.id).submission, "Moss Hollow");

  assert.throws(() => store.action(ids.ann, { type: "bounty-confirm", claimId: ann.id }), (e) => e.code === "forbidden");
  store.action(ids.poster, { type: "bounty-decline", claimId: ann.id, intent: "revise", reason: "One more, please." });
  assert.equal(claimOf(store, ids.ann, b.id).status, "in_progress");
  assert.equal(claimOf(store, ids.ann, b.id).declineReason, "One more, please.");
  store.action(ids.ann, { type: "bounty-submit", claimId: ann.id, submission: "Moss Hollow, Fern Rest" });
  const annBefore = balance(store, ids.ann);
  store.action(ids.poster, { type: "bounty-confirm", claimId: ann.id });
  assert.equal(balance(store, ids.ann), annBefore + 30);
  assert.throws(() => store.action(ids.poster, { type: "bounty-confirm", claimId: ann.id }), (e) => e.code === "claim_settled");
  conserved(store, ids, total);

  // Ben drops; his seat opens for Cat.
  store.action(ids.ben, { type: "bounty-drop", claimId: ben.id, reason: "Busy week" });
  store.action(ids.cat, { type: "bounty-claim", id: b.id });
  const cat = claimOf(store, ids.cat, b.id);
  store.action(ids.cat, { type: "bounty-submit", claimId: cat.id, submission: "Sunny Patch" });
  // Closing keeps Cat's seat in escrow until it is decided.
  store.action(ids.poster, { type: "bounty-close", id: b.id, reason: "Found a name" });
  let mine = store.state(ids.poster).bountyTasks.find((x) => x.id === b.id);
  assert.equal(mine.status, "closed");
  assert.equal(mine.escrow, 30);
  assert.throws(() => store.action(ids.poster, { type: "bounty-decline", claimId: cat.id, intent: "revise", reason: "x" }), (e) => e.code === "bounty_ended");
  const posterBefore = balance(store, ids.poster);
  store.action(ids.poster, { type: "bounty-decline", claimId: cat.id, intent: "final", reason: "Not quite" });
  assert.equal(balance(store, ids.poster), posterBefore + 30);
  assert.equal(store.state(ids.poster).bountyTasks.find((x) => x.id === b.id).escrow, 0);
  assert.equal(balance(store, ids.poster), start - 30, "poster paid exactly one seat");
  conserved(store, ids, total);

  store.action(ids.cat, { type: "bounty-appeal", claimId: cat.id, reason: "I followed the brief." });
  assert.throws(() => store.action(ids.cat, { type: "bounty-appeal", claimId: cat.id, reason: "again" }), (e) => e.code === "already_appealed");
  assert.throws(() => store.action(ids.ben, { type: "bounty-appeal", claimId: cat.id, reason: "x" }), (e) => e.code === "forbidden");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM reports").get().n, 1);
  conserved(store, ids, total);
});

test("revision limit, insufficient credits, draft deletion and validation", async (t) => {
  const { store, ids } = await world(t, ["host", "poster", "ann"]); // the first account (host) gets welcome credits
  assert.throws(() => draft(store, ids.poster, { rewardPerSeat: 60, seats: 2, publish: true }), (e) => e.code === "insufficient_credits");
  assert.equal(store.state(ids.poster).bountyTasks.length, 0, "a failed publish rolls back the draft too");
  for (const bad of [{ seats: 21 }, { seats: 0 }, { durationDays: 31 }, { rewardPerSeat: 0 }, { category: "Nope" }, { title: "" }])
    assert.throws(() => draft(store, ids.poster, bad), (e) => e.code === "invalid_input", JSON.stringify(bad));
  const d = draft(store, ids.poster);
  store.action(ids.poster, { type: "bounty-delete", id: d.id });
  assert.equal(store.state(ids.poster).bountyTasks.length, 0);

  const b = draft(store, ids.poster, { seats: 1, publish: true });
  assert.equal(b.status, "open");
  assert.throws(() => store.action(ids.poster, { type: "bounty-delete", id: b.id }), (e) => e.code === "not_draft");
  store.action(ids.ann, { type: "bounty-claim", id: b.id });
  const c = claimOf(store, ids.ann, b.id);
  for (let i = 0; i < 3; i++) {
    store.action(ids.ann, { type: "bounty-submit", claimId: c.id, submission: `try ${i}` });
    store.action(ids.poster, { type: "bounty-decline", claimId: c.id, intent: "revise", reason: "again" });
  }
  store.action(ids.ann, { type: "bounty-submit", claimId: c.id, submission: "final try" });
  assert.throws(() => store.action(ids.poster, { type: "bounty-decline", claimId: c.id, intent: "revise", reason: "again" }), (e) => e.code === "revision_limit");
  assert.throws(() => store.action(ids.poster, { type: "bounty-decline", claimId: c.id, intent: "maybe", reason: "x" }), (e) => e.code === "invalid_input");
  // A final decline on an open bounty frees the seat but keeps it funded.
  store.action(ids.poster, { type: "bounty-decline", claimId: c.id, intent: "final", reason: "no" });
  assert.equal(store.state(ids.poster).bountyTasks.find((x) => x.id === b.id).escrow, 20);
  assert.equal(store.state(ids.poster).bountyTasks.find((x) => x.id === b.id).taken, 0);
});

test("deadlines expire bounties and unreviewed work is accepted after 7 days", async (t) => {
  const { store, ids } = await world(t);
  const total = Object.values(ids).reduce((n, id) => n + balance(store, id), 0);
  const b = draft(store, ids.poster, { seats: 3, durationDays: 10, publish: true });
  store.action(ids.ann, { type: "bounty-claim", id: b.id });
  store.action(ids.ben, { type: "bounty-claim", id: b.id });
  const ann = claimOf(store, ids.ann, b.id), ben = claimOf(store, ids.ben, b.id);
  store.action(ids.ann, { type: "bounty-submit", claimId: ann.id, submission: "Done" });
  assert.equal(store.settleBounties(), false, "nothing is due yet");

  const annBefore = balance(store, ids.ann), posterBefore = balance(store, ids.poster);
  assert.equal(store.settleBounties(Date.now() + 7 * day + 1000), true);
  assert.equal(claimOf(store, ids.ann, b.id).status, "completed");
  assert.equal(claimOf(store, ids.ann, b.id).autoConfirmed, true);
  assert.equal(balance(store, ids.ann), annBefore + 20);
  conserved(store, ids, total);

  // Past the deadline: Ben never submitted, so his sign-up fails and unused seats are refunded.
  assert.throws(() => {
    store.db.prepare("UPDATE bounty_tasks SET deadline=? WHERE id=?").run(new Date(Date.now() - 1000).toISOString(), b.id);
    store.action(ids.cat, { type: "bounty-claim", id: b.id });
  }, (e) => e.code === "bounty_ended");
  assert.equal(store.settleBounties(), true);
  assert.equal(claimOf(store, ids.ben, b.id).status, "failed");
  const mine = store.state(ids.poster).bountyTasks.find((x) => x.id === b.id);
  assert.equal(mine.status, "expired");
  assert.equal(mine.escrow, 0);
  assert.equal(balance(store, ids.poster), posterBefore + 40);
  assert.equal(store.settleBounties(), false, "settling twice changes nothing");
  assert.ok(store.state(ids.ben).notices.some((n) => n.title === "Bounty ended"));
  conserved(store, ids, total);
});
