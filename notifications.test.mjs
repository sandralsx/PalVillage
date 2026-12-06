import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.mjs";

test("notices carry an unread summary per Inbox category and are marked read by id", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "independent-notices-"));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const author = store.register({ username: "author", password: "local-test-only", name: "Ada" });
  const fan = store.register({ username: "fan", password: "local-test-only", name: "Fin" });
  const other = store.register({ username: "other", password: "local-test-only", name: "Oli" });
  store.action(author, { type: "post", title: "Rain", body: "A rainy day." });
  const postId = store.state(author).posts.find((p) => p.title === "Rain").id;

  store.action(fan, { type: "like", id: postId });
  store.action(fan, { type: "save", id: postId });
  store.action(fan, { type: "follow", id: author });
  store.action(fan, { type: "comment", id: postId, text: "Lovely" });
  store.action(author, { type: "like", id: postId }); // own like: no notice

  let s = store.state(author);
  const before = s.unreadSummary.world;
  assert.deepEqual({ ...s.unreadSummary, world: 0 }, { likesSaves: 2, newFollowers: 1, commentsMentions: 1, world: 0 });
  assert.ok(s.notices.some((n) => n.type === "save" && n.title === "New save"));

  const likeIds = s.notices.filter((n) => ["like", "save"].includes(n.type)).map((n) => n.id);
  store.action(author, { type: "mark-notices-read", notificationIds: likeIds });
  s = store.state(author);
  assert.equal(s.unreadSummary.likesSaves, 0);
  assert.equal(s.unreadSummary.newFollowers, 1);
  assert.equal(s.unreadSummary.world, before);
  const readAt = s.notices.find((n) => n.id === likeIds[0]).readAt;
  assert.ok(readAt);

  // Marking again keeps the first read time; unknown ids and other users' ids are ignored.
  const followId = s.notices.find((n) => n.type === "follow").id;
  store.action(other, { type: "mark-notices-read", notificationIds: [followId] });
  store.action(author, { type: "mark-notices-read", notificationIds: [likeIds[0], "nope"] });
  s = store.state(author);
  assert.equal(s.notices.find((n) => n.id === likeIds[0]).readAt, readAt);
  assert.equal(s.unreadSummary.newFollowers, 1, "another user cannot mark my notices");

  for (const bad of [{}, { notificationIds: "x" }, { notificationIds: Array(201).fill("x") }, { notificationIds: [5] }])
    assert.throws(() => store.action(author, { type: "mark-notices-read", ...bad }), (e) => e.code === "invalid_input", JSON.stringify(bad).slice(0, 40));
});
