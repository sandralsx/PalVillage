import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.mjs";
import { groupDetail, groupMessages } from "./groups.mjs";
import { saveUpload, readMedia, cleanupUploads } from "./community.mjs";
import { deleteAccount } from "./safety.mjs";

const pw = "local-test-only";
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(30, 3)]);
async function world(t, names = ["host", "amy", "bob", "cat", "dan"]) {
  const dir = await mkdtemp(join(tmpdir(), "independent-groups-"));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const ids = {};
  for (const n of names) ids[n] = store.register({ username: n + "-user", password: pw, name: n[0].toUpperCase() + n.slice(1) });
  let k = 0;
  const send = (who, groupId, text, extra = {}) => store.action(ids[who], { type: "group-send", id: groupId, text, clientRequestId: `req-${++k}-abcdef`, ...extra });
  const create = (who, extra = {}) => {
    const before = new Set(store.state(ids[who]).groups.map((g) => g.id));
    return store.action(ids[who], { type: "group-create", name: "Garden club", rules: "Be kind.", ...extra }).groups.find((g) => !before.has(g.id)).id;
  };
  const invite = (who) => store.state(ids[who]).groupInvites[0];
  return { store, ids, send, create, invite };
}
const code = (c) => (e) => e.code === c;

test("create, invite, accept or decline, chat with replies and mentions, unread and mute", async (t) => {
  const { store, ids, send, create, invite } = await world(t);
  const g = create("amy", { invitees: [ids.bob, ids.cat] });
  assert.equal(store.state(ids.amy).groups[0].role, "owner");
  assert.equal(invite("bob").groupName, "Garden club");
  assert.ok(store.state(ids.bob).notices.some((n) => n.title === "Group invitation"));
  send("amy", g, "Before Bob joins");
  store.action(ids.bob, { type: "group-invite-respond", id: invite("bob").id, decision: "accept" });
  store.action(ids.cat, { type: "group-invite-respond", id: invite("cat").id, decision: "decline" });
  assert.throws(() => store.action(ids.amy, { type: "group-invite", id: g, invitees: [ids.cat] }), code("group_invite_cooldown"));
  assert.throws(() => store.action(ids.cat, { type: "group-send", id: g, text: "hi", clientRequestId: "req-cat-0001" }), code("not_found"), "non-members can't post");

  // New members only see messages from after they joined.
  assert.deepEqual(groupMessages(store, ids.bob, g).messages.map((m) => m.text), []);
  const first = send("amy", g, "Welcome @Bob! #seeds", { mentions: [ids.bob] });
  const msgs = groupMessages(store, ids.bob, g).messages;
  assert.equal(msgs[0].mentions[0].id, ids.bob);
  assert.ok(store.state(ids.bob).notices.some((n) => n.type === "mention" && n.body.includes("Garden club")));
  assert.equal(store.state(ids.bob).groups[0].unread, 1);
  send("bob", g, "Thanks!", { replyTo: msgs[0].id });
  assert.equal(groupMessages(store, ids.amy, g).messages.at(-1).replyTo.text, "Welcome @Bob! #seeds");
  store.action(ids.bob, { type: "group-read", id: g });
  assert.equal(store.state(ids.bob).groups[0].unread, 0);
  store.action(ids.bob, { type: "group-mute", id: g, muted: true });
  assert.equal(store.state(ids.bob).groups[0].muted, true);

  // Resending with the same request id does not duplicate.
  const count = groupMessages(store, ids.amy, g).messages.length;
  store.action(ids.amy, { type: "group-send", id: g, text: "once", clientRequestId: "same-request-01" });
  store.action(ids.amy, { type: "group-send", id: g, text: "once", clientRequestId: "same-request-01" });
  assert.equal(groupMessages(store, ids.amy, g).messages.length, count + 1);
  assert.throws(() => store.action(ids.amy, { type: "group-send", id: g, text: "different", clientRequestId: "same-request-01" }), code("idempotency_conflict"));
  assert.throws(() => send("amy", g, ""), code("invalid_input"));
  void first;
});

test("owner powers: edit, remove with reason, transfer before leaving, close; limits", async (t) => {
  const { store, ids, send, create, invite } = await world(t);
  const g = create("amy", { invitees: [ids.bob, ids.cat] });
  for (const who of ["bob", "cat"]) store.action(ids[who], { type: "group-invite-respond", id: invite(who).id, decision: "accept" });
  assert.throws(() => store.action(ids.bob, { type: "group-update", id: g, name: "Mine now" }), code("forbidden"));
  store.action(ids.amy, { type: "group-update", id: g, announcement: "Meet on Sunday" });
  assert.equal(groupDetail(store, ids.bob, g).group.announcement, "Meet on Sunday");

  store.action(ids.amy, { type: "group-remove", id: g, target: ids.cat, reason: "Spam links" });
  assert.ok(store.state(ids.cat).notices.some((n) => n.body.includes("Spam links")));
  assert.throws(() => groupDetail(store, ids.cat, g), code("not_found"));

  assert.throws(() => store.action(ids.amy, { type: "group-leave", id: g }), code("group_owner_must_transfer"));
  store.action(ids.amy, { type: "group-transfer", id: g, target: ids.bob });
  assert.equal(groupDetail(store, ids.bob, g).group.role, "owner");
  store.action(ids.amy, { type: "group-leave", id: g });
  assert.equal(store.state(ids.amy).groups.length, 0);

  store.action(ids.bob, { type: "group-close", id: g });
  assert.throws(() => send("bob", g, "anyone?"), code("group_closed"));
  assert.equal(groupDetail(store, ids.bob, g).group.status, "closed", "closed groups stay readable");

  for (let i = 0; i < 5; i++) create("dan");
  assert.throws(() => create("dan"), code("group_rate_limited"));
  assert.throws(() => store.action(ids.amy, { type: "group-create", name: "x".repeat(31) }), code("invalid_input"));
});

test("blocking, reports, images and account deletion", async (t) => {
  const { store, ids, send, create, invite } = await world(t);
  const g = create("amy", { invitees: [ids.bob, ids.cat] });
  for (const who of ["bob", "cat"]) store.action(ids[who], { type: "group-invite-respond", id: invite(who).id, decision: "accept" });

  store.action(ids.bob, { type: "block", id: ids.cat });
  send("cat", g, "Cat says hi");
  const forBob = groupMessages(store, ids.bob, g).messages.at(-1);
  assert.equal(forBob.hidden, true);
  assert.equal(forBob.text, "");
  assert.equal(groupMessages(store, ids.amy, g).messages.at(-1).text, "Cat says hi");
  assert.throws(() => store.action(ids.bob, { type: "group-invite", id: g, invitees: [ids.cat] }), (e) => ["group_already_member", "not_found"].includes(e.code));

  // An image in a group message: members only, kept past the upload cleanup.
  const img = saveUpload(store, ids.amy, png);
  send("amy", g, "", { media: [img.id] });
  assert.equal(cleanupUploads(store, Date.now() + 2 * 86400000), 0);
  assert.ok(readMedia(store, ids.bob, img.id).bytes.equals(png));
  assert.throws(() => readMedia(store, ids.dan, img.id), code("not_found"));

  // Report a message; the host hides it for everyone.
  const target = groupMessages(store, ids.amy, g).messages.find((m) => m.text === "Cat says hi");
  store.action(ids.amy, { type: "group-report", id: g, messageId: target.id, note: "rude" });
  const report = store.state(ids.host).reports.find((r) => r.targetType === "group_message");
  assert.deepEqual(report.notes, ["rude"]);
  store.action(ids.host, { type: "moderate-report", id: report.id, decision: "hide" });
  assert.equal(groupMessages(store, ids.amy, g).messages.find((m) => m.id === target.id).removed, true);
  assert.equal(store.state(ids.host).reports.length, 0);

  // Deleting the owner's account hands the group to the earliest member.
  deleteAccount(store, ids.amy, pw);
  const detail = groupDetail(store, ids.bob, g);
  assert.equal(detail.group.role, "owner");
  assert.ok(!detail.members.some((m) => m.id === ids.amy));
  assert.ok(!detail.messages.some((m) => m.senderId === ids.amy), "the deleted account's messages are removed");
});
