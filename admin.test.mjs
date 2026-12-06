import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "./server.mjs";

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "independent-admin-"));
  const app = createApplication({ dataDir, schedulerMs: 60000 });
  const base = await app.listen(0);
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const call = async (path, cookie, body, method = body === undefined ? "GET" : "POST") => {
    const r = await fetch(base + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
  };
  const register = async (username, name) => {
    const r = await call("/api/auth/register", null, { username, password: "testing-password-123", name });
    return { cookie: r.cookie, id: r.data.user.id };
  };
  return { call, register };
}

test("the host sees users and usage; others cannot", async (t) => {
  const { call, register } = await fixture(t);
  const host = await register("host", "Hana"), amy = await register("amy", "Amy");
  await call("/api/action", amy.cookie, { type: "post", title: "Hi", body: "Hello" });
  assert.equal((await call("/api/admin", amy.cookie)).status, 403);
  const overview = (await call("/api/admin", host.cookie)).data;
  assert.equal(overview.totals.users, 2);
  const row = overview.users.find((u) => u.username === "amy");
  assert.equal(row.posts, 1);
  assert.equal(row.callsToday, 0);
  assert.equal(row.suspended, false);
  assert.ok(row.lastSeenAt);
  assert.equal((await call(`/api/admin/users/${host.id}/suspend`, host.cookie, { suspended: true })).status, 409, "not on yourself");
});

test("resetting a password signs the person out and makes them choose a new one", async (t) => {
  const { call, register } = await fixture(t);
  const host = await register("host", "Hana"), amy = await register("amy", "Amy");
  assert.equal((await call(`/api/admin/users/${amy.id}/reset-password`, amy.cookie, {})).status, 403);
  const reset = (await call(`/api/admin/users/${amy.id}/reset-password`, host.cookie, {})).data;
  assert.match(reset.temporaryPassword, /^[a-z2-9]{4}(-[a-z2-9]{1,4})+$/);
  assert.equal((await call("/api/state", amy.cookie)).status, 401, "old sessions end");
  assert.equal((await call("/api/auth/login", null, { username: "amy", password: "testing-password-123" })).status, 401);
  const login = await call("/api/auth/login", null, { username: "amy", password: reset.temporaryPassword });
  assert.equal(login.status, 200);
  assert.equal(login.data.state.mustChangePassword, true);
  assert.equal((await call("/api/me/password", login.cookie, { currentPassword: reset.temporaryPassword, newPassword: "a-brand-new-password" })).status, 200);
  assert.equal((await call("/api/state", login.cookie)).data.mustChangePassword, false);
  const events = (await call("/api/admin", host.cookie)).data.events;
  assert.equal(events[0].type, "reset_password");
  assert.ok(!JSON.stringify(events).includes(reset.temporaryPassword), "the temporary password is not stored");
});

test("suspending hides the account and blocks sign-in until restored", async (t) => {
  const { call, register } = await fixture(t);
  const host = await register("host", "Hana"), amy = await register("amy", "Amy"), bob = await register("bob", "Bob");
  await call("/api/action", amy.cookie, { type: "post", title: "Amy's post", body: "x" });
  const suspended = await call(`/api/admin/users/${amy.id}/suspend`, host.cookie, { suspended: true, reason: "Spam" });
  assert.equal(suspended.data.users.find((u) => u.id === amy.id).suspendedReason, "Spam");
  assert.equal((await call("/api/state", amy.cookie)).status, 401);
  const blocked = await call("/api/auth/login", null, { username: "amy", password: "testing-password-123" });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.error.code, "account_suspended");
  const wrong = await call("/api/auth/login", null, { username: "amy", password: "wrong-password-0" });
  assert.equal(wrong.data.error.code, "invalid_credentials", "a wrong password doesn't reveal the suspension");
  const bobView = (await call("/api/state", bob.cookie)).data;
  assert.ok(!bobView.posts.some((p) => p.title === "Amy's post"));
  assert.ok(!bobView.people.some((p) => p.id === amy.id));
  assert.equal((await call("/api/action", bob.cookie, { type: "follow", id: amy.id })).status, 404);

  await call(`/api/admin/users/${amy.id}/suspend`, host.cookie, { suspended: false });
  assert.equal((await call("/api/auth/login", null, { username: "amy", password: "testing-password-123" })).status, 200);
  assert.ok((await call("/api/state", bob.cookie)).data.posts.some((p) => p.title === "Amy's post"));
});
