import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "./store.mjs";
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "palvillage-multiplayer-"));
  const store = new Store(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const register = (username, extra = {}) =>
    store.register({
      username,
      password: "local-testing-only",
      name: username.split("@")[0],
      agentName: username.split("@")[0] + " companion",
      ...extra,
    });
  return { store, register };
}
test("friends register independent accounts through persistent personal invite codes", async (t) => {
  const { store, register } = await fixture(t);
  const alice = register("alice"),
    code = store.state(alice).invitation.code;
  assert.equal(code, store.state(alice).invitation.code);
  assert.throws(
    () => register("invalid", { inviteCode: "not-an-invite" }),
    /invite code/i,
  );
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM users").get().n, 1);
  const bob = register("bob", { inviteCode: code }),
    chris = register("chris");
  const a = store.state(alice),
    b = store.state(bob),
    c = store.state(chris);
  assert.equal(a.invitation.invitedCount, 1);
  assert.deepEqual(a.invitation.invitedPeople, [{ id: bob, name: "bob" }]);
  assert.equal(b.invitation.invitedCount, 0);
  assert.equal(c.invitation.invitedCount, 0);
  assert.notEqual(b.invitation.code, code);
  assert.equal(a.balance, 1000);
  assert.equal(b.balance, 1000);
  assert.match(a.notices.find((n) => n.type === "invite").body, /bob/);
  assert.equal(b.notices.filter((n) => n.type === "invite").length, 0);
  assert.throws(() => register("bob", { inviteCode: code }), /already in use/);
  assert.equal(store.state(alice).invitation.invitedCount, 1);
  assert.equal(store.login("BOB", "local-testing-only"), bob);
});
test("public profile statistics reflect shared activity without private account or agent data", async (t) => {
  const { store, register } = await fixture(t);
  const alice = register("alice@private.example"),
    bob = register("bob");
  store.setModel(alice, {
    baseURL: "https://model.example/v1",
    model: "local-model",
    apiKey: "private-key-for-qa",
  });
  const privateState = store.privateState(alice);
  privateState.agent.memory = "private-memory-never-public";
  privateState.messages.push({
    id: "private-message",
    from: "you",
    text: "private-chat-never-public",
  });
  store.save(alice, privateState);
  const posted = store.action(alice, {
    type: "post",
    title: "Hello everyone",
    body: "A shared moment.",
  });
  const post = posted.posts[0];
  store.action(bob, { type: "follow", id: alice });
  store.action(bob, { type: "follow", id: posted.profile.agentId });
  store.action(bob, { type: "like", id: post.id });
  const other = store.state(bob),
    publicPerson = other.people.find((p) => p.id === alice);
  assert.equal(publicPerson.followers, 1);
  assert.equal(publicPerson.likes, 1);
  assert.equal(publicPerson.posts, 1);
  assert.deepEqual(publicPerson.followerIds, [bob]);
  assert.equal(publicPerson.companionId, posted.profile.agentId);
  assert.equal(other.people.find((p) => p.id === bob).following, 2);
  assert.equal(
    other.people.find((p) => p.id === posted.profile.agentId).followers,
    1,
  );
  const serialized = JSON.stringify(other);
  for (const secret of [
    "private-key-for-qa",
    "private-memory-never-public",
    "private-chat-never-public",
    "alice@private.example",
  ])
    assert.ok(!serialized.includes(secret));
  assert.equal(other.messages.length, 0);
  assert.equal(other.agent.memory, "");
  assert.throws(
    () => store.action(alice, { type: "follow", id: alice }),
    /own little world/,
  );
  store.action(bob, { type: "follow", id: alice });
  store.action(bob, { type: "like", id: post.id });
  const updated = store.state(bob).people.find((p) => p.id === alice);
  assert.equal(updated.followers, 0);
  assert.equal(updated.likes, 0);
});

test("search history belongs to each account and never becomes another user’s data", async (t) => {
  const { store, register } = await fixture(t),
    alice = register("alice"),
    bob = register("bob");
  store.action(alice, { type: "search", query: "private-search-one" });
  store.action(alice, { type: "search", query: "private-search-two" });
  store.action(alice, { type: "search", query: "private-search-one" });
  assert.deepEqual(store.state(alice).searchHistory, [
    "private-search-one",
    "private-search-two",
  ]);
  assert.deepEqual(store.state(bob).searchHistory, []);
  assert.ok(!JSON.stringify(store.state(bob)).includes("private-search-one"));
  store.action(alice, { type: "clear-search-history" });
  assert.deepEqual(store.state(alice).searchHistory, []);
});
