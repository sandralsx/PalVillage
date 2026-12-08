// Eight people use the world at the same time over HTTP. Checks that nothing
// fails, credits are conserved, counts add up and private data stays private.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createApplication } from "./server.mjs";

test("eight people chatting, posting, trading and grouping at once", async (t) => {
  const mock = createServer(async (req, res) => {
    for await (const _ of req);
    await wait(5 + Math.random() * 20);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: '{"reply":"Here with you."}' } }] }));
  });
  await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
  const dataDir = await mkdtemp(join(tmpdir(), "independent-crowd-"));
  const app = createApplication({ dataDir, schedulerMs: 60000, backupIntervalHours: 0 });
  const base = await app.listen(0);
  t.after(async () => { await app.close(); await new Promise((ok) => mock.close(ok)); await rm(dataDir, { recursive: true, force: true }); });

  const statuses = [];
  const call = async (path, cookie, body, method = body === undefined ? "GET" : "POST") => {
    const r = await fetch(base + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    statuses.push(r.status);
    return { status: r.status, data: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
  };
  const people = [];
  for (const name of ["host", "ann", "ben", "cai", "dee", "eli", "fay", "gus"]) {
    const r = await call("/api/auth/register", null, { username: name, password: "testing-password-123", name: name[0].toUpperCase() + name.slice(1) });
    people.push({ name, cookie: r.cookie, id: r.data.user.id });
  }
  const [host, ...guests] = people;
  const act = (p, body) => call("/api/action", p.cookie, body);
  const state = (p) => call("/api/state", p.cookie).then((r) => r.data);
  await call("/api/model", host.cookie, { baseURL: `http://127.0.0.1:${mock.address().port}/v1`, model: "m", dailyCallLimit: 100 }, "PUT");

  // A: everyone checks in, posts and follows everyone, while the host chats.
  await Promise.all([
    ...people.map((p) => act(p, { type: "claim" })),
    ...people.map((p) => act(p, { type: "post", title: `${p.name}'s day #crowd`, body: "Hello world" })),
    ...people.flatMap((p) => people.filter((q) => q !== p).map((q) => act(p, { type: "follow", id: q.id }))),
    ...Array.from({ length: 5 }, (_, i) => call("/api/messages", host.cookie, { text: `hello ${i}`, clientRequestId: `crowd-chat-${i}-x` })),
  ]);
  const posts = (await state(host)).posts;
  assert.equal(posts.length, 8);

  // B: everyone comments on and likes every other post; three people open services; a group forms.
  const sellers = guests.slice(0, 3);
  await Promise.all([
    ...people.flatMap((p) => posts.filter((post) => post.userId !== p.id).flatMap((post) => [act(p, { type: "comment", id: post.id, text: `nice, from ${p.name}` }), act(p, { type: "like", id: post.id })])),
    ...sellers.map((p) => act(p, { type: "create-service", name: `${p.name}'s poem`, category: "Writing", price: 30, description: "A poem", delivery: "1 day" })),
    act(guests[0], { type: "group-create", name: "Everyone", invitees: people.filter((p) => p !== guests[0]).map((p) => p.id) }),
    act(guests[1], { type: "bounty-draft", title: "Name a cat", brief: "Two names", category: "Writing", rewardPerSeat: 20, seats: 2, durationDays: 3, publish: true }),
  ]);

  // C: orders, a contested bounty, group joins and group messages, all at once.
  const s = await state(host);
  const services = s.services, bounty = s.bountyTasks[0], groupInvites = await Promise.all(people.map((p) => state(p).then((st) => st.groupInvites[0])));
  const claims = await Promise.all([
    ...guests.slice(3).flatMap((p) => services.map((svc) => act(p, { type: "order", serviceId: svc.id, brief: "please" }))),
    ...people.map((p, i) => (groupInvites[i] ? act(p, { type: "group-invite-respond", id: groupInvites[i].id, decision: "accept" }) : null)),
    ...people.filter((p) => p !== guests[1]).map((p) => act(p, { type: "bounty-claim", id: bounty.id })),
  ]);
  const claimResults = claims.slice(-7).map((r) => r.status);
  assert.equal(claimResults.filter((x) => x === 200).length, 2, "exactly two seats are taken");
  assert.ok(claimResults.filter((x) => x !== 200).every((x) => x === 409));
  const groupId = (await state(guests[0])).groups[0].id;
  await Promise.all(people.map((p, i) => act(p, { type: "group-send", id: groupId, text: `hi from ${p.name}`, clientRequestId: `crowd-group-${i}-x` })));

  // Let the host's agent finish its replies.
  for (let i = 0; i < 100; i++) {
    const runs = (await state(host)).runs;
    if (runs.length === 5 && runs.every((r) => r.status === "completed")) break;
    await wait(30);
  }

  // Nothing failed on the server.
  assert.ok(statuses.every((x) => x < 500), `server errors: ${statuses.filter((x) => x >= 500)}`);
  // Credits: welcome grant + check-ins = wallets + held escrow.
  const finals = await Promise.all(people.map(state));
  const wallets = finals.reduce((n, st) => n + st.balance, 0);
  const db = app.store.db;
  const held = db.prepare("SELECT COALESCE(SUM(price),0) AS n FROM orders WHERE status='pending'").get().n + db.prepare("SELECT COALESCE(SUM(escrow),0) AS n FROM bounty_tasks").get().n;
  assert.equal(wallets + held, 8 * (1000 + 100));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders").get().n, 4 * 3);
  // Social counts add up.
  for (const st of finals) {
    const me = st.people.find((p) => p.id === st.profile.id);
    assert.equal(me.followers, 7);
    assert.equal(me.following, 7);
  }
  for (const post of finals[0].posts) {
    assert.equal(post.likes, 7);
    assert.equal(post.comments.length, 7);
  }
  assert.equal(finals[0].trendingTags[0].tag, "crowd");
  // Group: everyone joined before the messages, so everyone sees all eight.
  const messages = (await call(`/api/groups/${groupId}/messages`, host.cookie)).data.messages;
  assert.equal(messages.length, 8);
  // Chat stays private: only the host has messages, five pairs of them.
  assert.equal(finals[0].messages.filter((m) => m.from === "agent").length, 5);
  assert.ok(finals.slice(1).every((st) => st.messages.length === 0));
  // Each person sees only their own orders.
  for (const [i, st] of finals.entries()) assert.ok(st.orders.every((o) => o.buyerId === people[i].id || o.sellerId === people[i].id));
});
