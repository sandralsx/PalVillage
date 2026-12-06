import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "./server.mjs";

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "independent-network-test-"));
  const app = createApplication({ dataDir: directory, host: "127.0.0.1", appOrigin: "", ownerSetupCode: "network-test-owner-setup", ...options });
  await app.listen(0);
  const port = app.server.address().port;
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const api = (path, { method = "GET", body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, method, headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers } }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { raw += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(raw) }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  return { app, api, port };
}
const registration = (username) => ({ username, setupCode: "network-test-owner-setup", password: "network-test-password", name: username, agentName: username + " Agent" });

test("local mode stays loopback, exposes only safe health metadata, and rejects hostile Host/Origin", async t => {
  const f = await fixture(t);
  assert.equal(f.app.server.address().address, "127.0.0.1");
  assert.deepEqual((await f.api("/api/health")).data, { ok: true });
  assert.deepEqual((await f.api("/api/session")).data.installation, { publicOrigin: null, shared: false });
  assert.equal((await f.api("/api/session", { headers: { Origin: `http://localhost:${f.port}` } })).status, 200);
  assert.equal((await f.api("/api/health", { headers: { Host: "attacker.example" } })).status, 403);
  assert.equal((await f.api("/api/session", { headers: { Origin: "https://attacker.example" } })).status, 403);
  assert.equal((await f.api("/api/session", { headers: { Origin: `http://localhost:${f.port}`, "Sec-Fetch-Site": "cross-site" } })).status, 403);
  const registered = await f.api("/api/auth/register", { method: "POST", body: registration("owner") });
  assert.equal(registered.status, 201);
  assert.ok(!registered.headers["set-cookie"][0].includes("Secure"));
});

test("configured LAN origin accepts its canonical Host and rejects other hosts and forwarding spoofing", async t => {
  const origin = "http://192.168.50.20:8080", host = "192.168.50.20:8080";
  // The listener remains on loopback; synthetic headers exercise proxy/LAN
  // policy without opening any LAN interface or contacting that address.
  const f = await fixture(t, { appOrigin: origin });
  const canonical = { Host: host, Origin: origin };
  assert.equal((await f.api("/api/health", { headers: canonical })).status, 200);
  assert.deepEqual((await f.api("/api/session", { headers: canonical })).data.installation, { publicOrigin: origin, shared: true });
  assert.equal((await f.api("/api/session", { headers: { Host: host } })).status, 200, "same-host non-browser clients do not require Origin");
  assert.equal((await f.api("/api/session", { headers: { ...canonical, Host: "attacker.example" } })).status, 403);
  assert.equal((await f.api("/api/session", { headers: { ...canonical, Origin: "https://attacker.example" } })).status, 403);
  assert.equal((await f.api("/api/session", { headers: { Host: host, Origin: `http://127.0.0.1:${f.port}` } })).status, 403);
  assert.equal((await f.api("/api/session", { headers: { Origin: origin, "X-Forwarded-Host": host, "X-Forwarded-Proto": "http", Forwarded: `host=${host};proto=http` } })).status, 403);
  const registered = await f.api("/api/auth/register", { method: "POST", headers: canonical, body: registration("lan-owner") });
  assert.equal(registered.status, 201);
  assert.ok(!registered.headers["set-cookie"][0].includes("Secure"));
});

test("HTTPS canonical origin sets Secure session and logout cookies without trusting forwarded protocol", async t => {
  const f = await fixture(t, { appOrigin: "https://world.example" });
  const headers = { Host: "world.example", Origin: "https://world.example", "X-Forwarded-Proto": "http" };
  const registered = await f.api("/api/auth/register", { method: "POST", headers, body: registration("https-owner") });
  assert.equal(registered.status, 201);
  assert.match(registered.headers["set-cookie"][0], /; Secure(?:;|$)/);
  assert.match(registered.headers["set-cookie"][0], /HttpOnly; SameSite=Strict/);
  const cookie = registered.headers["set-cookie"][0].split(";")[0];
  assert.equal((await f.api("/api/state", { headers: { ...headers, Cookie: cookie } })).status, 200);
  const logout = await f.api("/api/auth/logout", { method: "POST", headers: { ...headers, Cookie: cookie } });
  assert.match(logout.headers["set-cookie"][0], /Max-Age=0; Secure/);
  assert.equal((await f.api("/api/state", { headers: { ...headers, Cookie: cookie } })).status, 401);
});

test("shared-IP login attempts are bounded per account while more than 30 classmates remain possible", async t => {
  const f = await fixture(t);
  for (let n = 0; n < 31; n++) {
    const attempt = await f.api("/api/auth/login", { method: "POST", body: { username: `classmate-${n}`, password: "not-a-real-password" } });
    assert.equal(attempt.status, 401);
  }
  const registered = await f.api("/api/auth/register", { method: "POST", body: registration("actual-classmate") });
  assert.equal(registered.status, 201);
  for (let n = 0; n < 20; n++) assert.equal((await f.api("/api/auth/login", { method: "POST", headers: { "X-Forwarded-For": `192.0.2.${n + 1}` }, body: { username: "guess-target", password: "wrong-password" } })).status, 401);
  assert.equal((await f.api("/api/auth/login", { method: "POST", headers: { "X-Forwarded-For": "198.51.100.99" }, body: { username: "guess-target", password: "wrong-password" } })).status, 429);
  assert.equal((await f.api("/api/auth/login", { method: "POST", body: { username: "actual-classmate", password: "network-test-password" } })).status, 200);
});

test("unsafe or incomplete deployment configuration fails before opening a database or socket", () => {
  for (const options of [
    { host: "0.0.0.0", appOrigin: "" },
    { host: "::", appOrigin: "" },
    { host: "http://127.0.0.1", appOrigin: "" },
    { host: "127.0.0.1:4174", appOrigin: "" },
    ...["http://world.example", "https://user:secret@world.example", "https://world.example/", "https://world.example/path", "https://world.example?key=secret", "https://world.example#fragment", "ftp://world.example", "null"].map(appOrigin => ({ host: "127.0.0.1", appOrigin })),
  ]) assert.throws(() => createApplication({ dataDir: "/must-not-be-created", ...options }), /HOST|APP_ORIGIN/);
});
