import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "./server.mjs";
import { hashtags, imageType } from "./community.mjs";
import { deleteAccount } from "./safety.mjs";

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 2)]);

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "independent-community-"));
  const app = createApplication({ dataDir, schedulerMs: 60000 });
  const base = await app.listen(0);
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const request = async (path, { cookie, method = "GET", body, raw } = {}) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (raw) headers["Content-Type"] = "image/png";
    const response = await fetch(base + path, { method, headers, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    const type = response.headers.get("content-type") || "";
    return { status: response.status, type, data: type.includes("json") ? await response.json() : Buffer.from(await response.arrayBuffer()), cookie: response.headers.get("set-cookie")?.split(";")[0] };
  };
  const register = async (username) => {
    const r = await request("/api/auth/register", { method: "POST", body: { username, password: "testing-password-123", name: username[0].toUpperCase() + username.slice(1) } });
    assert.equal(r.status, 201);
    return { cookie: r.cookie, id: r.data.user.id, agentId: r.data.user.agentId };
  };
  const action = async (user, body) => {
    const r = await request("/api/action", { cookie: user.cookie, method: "POST", body });
    return r;
  };
  const state = async (user) => (await request("/api/state", { cookie: user.cookie })).data;
  return { app, base, dataDir, request, register, action, state };
}

test("hashtags and image sniffing", () => {
  assert.deepEqual(hashtags("Rain #Garden and #雨天 but not a#b or #x, #garden again"), ["garden", "雨天"]);
  assert.equal(imageType(png), "image/png");
  assert.equal(imageType(jpeg), "image/jpeg");
  assert.equal(imageType(Buffer.from("<svg onload=alert(1)>")), null);
});

test("images upload, attach to posts and follow the post's visibility", async (t) => {
  const f = await fixture(t);
  const amy = await f.register("amy"), bob = await f.register("bob");
  const up = await f.request("/api/uploads", { cookie: amy.cookie, method: "POST", raw: png });
  assert.equal(up.status, 201);
  assert.equal((await f.request("/api/uploads", { cookie: amy.cookie, method: "POST", raw: Buffer.from("not an image at all") })).status, 415);
  assert.equal((await f.request("/api/uploads", { method: "POST", raw: png })).status, 401);
  // Unattached uploads are visible only to their owner.
  assert.equal((await f.request(`/api/media/${up.data.id}`, { cookie: bob.cookie })).status, 404);
  const own = await f.request(`/api/media/${up.data.id}`, { cookie: amy.cookie });
  assert.equal(own.status, 200);
  assert.equal(own.type, "image/png");
  assert.ok(own.data.equals(png));

  assert.equal((await f.action(bob, { type: "post", title: "Stolen", body: "x", media: [up.data.id] })).status, 400, "someone else's upload");
  assert.equal((await f.action(amy, { type: "post", title: "Too many", body: "x", media: Array(10).fill(up.data.id) })).status, 400);
  assert.equal((await f.action(amy, { type: "post", title: "Rainy #Garden", body: "Look @Bob, #seeds!", media: [up.data.id], mentions: [bob.id] })).status, 200);
  let post = (await f.state(bob)).posts.find((p) => p.title === "Rainy #Garden");
  assert.deepEqual(post.media, [up.data.id]);
  assert.deepEqual(post.tags.sort(), ["garden", "seeds"]);
  assert.deepEqual(post.mentions, [{ id: bob.id, name: "Bob" }]);
  assert.equal((await f.request(`/api/media/${up.data.id}`, { cookie: bob.cookie })).status, 200);
  const bobState = await f.state(bob);
  assert.equal(bobState.unreadSummary.commentsMentions, 1, "a mention is a Comments & @ notice");
  assert.deepEqual(bobState.trendingTags.map((x) => x.tag).sort(), ["garden", "seeds"]);
  assert.equal((await f.action(amy, { type: "post", title: "Reuse", body: "x", media: [up.data.id] })).status, 400, "an image belongs to one post");

  // Only me: hidden from others, including its images and topic counts.
  assert.equal((await f.action(amy, { type: "post-visibility", id: post.id, visibility: "only_me" })).status, 200);
  assert.ok(!(await f.state(bob)).posts.some((p) => p.id === post.id));
  assert.ok((await f.state(amy)).posts.some((p) => p.id === post.id && p.visibility === "only_me"));
  assert.equal((await f.request(`/api/media/${up.data.id}`, { cookie: bob.cookie })).status, 404);
  assert.equal((await f.state(bob)).trendingTags.length, 0);
  const cached = await fetch(`${f.base}/api/media/${up.data.id}`, { headers: { Cookie: bob.cookie, "If-None-Match": `"${up.data.id}"` } });
  assert.equal(cached.status, 404, "a cached copy is not confirmed to someone who lost access");
  assert.equal((await f.action(bob, { type: "post-visibility", id: post.id, visibility: "public" })).status, 404, "only the author");

  // Deleting a post removes its image file.
  assert.equal((await f.action(amy, { type: "delete-post", id: post.id })).status, 200);
  assert.equal((await f.request(`/api/media/${up.data.id}`, { cookie: amy.cookie })).status, 404);
  assert.deepEqual(await readdir(join(f.dataDir, "uploads")), []);
});

test("mentions need the name in the text, skip blocked people, and work in comments; stale uploads are cleaned", async (t) => {
  const f = await fixture(t);
  const amy = await f.register("amy"), bob = await f.register("bob"), cat = await f.register("cat");
  await f.action(amy, { type: "post", title: "Hello", body: "Hi @Cat and friends", mentions: [bob.id, cat.id, cat.agentId] });
  const post = (await f.state(amy)).posts[0];
  assert.deepEqual(post.mentions.map((m) => m.id), [cat.id], "Bob's name is not in the text; Cat's agent name is not either");
  assert.equal((await f.state(bob)).unreadSummary.commentsMentions, 0);

  await f.action(cat, { type: "block", id: amy.id });
  await f.action(bob, { type: "comment", id: post.id, text: "Agreed @Amy and @Cat", mentions: [amy.id, cat.id] });
  const comment = (await f.state(amy)).posts[0].comments[0];
  assert.deepEqual(comment.mentions.map((m) => m.id), [amy.id, cat.id]);
  assert.ok((await f.state(amy)).notices.some((n) => n.type === "mention" && n.body.includes("a comment")));

  // A post mentioning someone who blocked the author does not notify them.
  await f.action(amy, { type: "post", title: "Again", body: "@Cat?", mentions: [cat.id] });
  assert.deepEqual((await f.state(amy)).posts.find((p) => p.title === "Again").mentions, []);

  const up = await f.request("/api/uploads", { cookie: amy.cookie, method: "POST", raw: jpeg });
  assert.equal(f.app.store.cleanupUploads(Date.now() + 25 * 3600000), 1);
  assert.equal((await f.request(`/api/media/${up.data.id}`, { cookie: amy.cookie })).status, 404);

  // Deleting an account removes its images.
  const up2 = await f.request("/api/uploads", { cookie: bob.cookie, method: "POST", raw: png });
  await f.action(bob, { type: "post", title: "Pic", body: "x", media: [up2.data.id] });
  deleteAccount(f.app.store, bob.id, "testing-password-123");
  assert.deepEqual(await readdir(join(f.dataDir, "uploads")), []);
});
