import test from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "./server.mjs";

// Caddy keeps an idle connection to the app for up to two minutes and reuses it. If the
// app closes it first, a request sent at that moment is reset; Caddy cannot retry a POST,
// so the person gets an empty 502. The app must keep idle connections longer than Caddy.
test("an idle connection stays open longer than a reverse proxy keeps it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "independent-keepalive-"));
  const app = createApplication({ dataDir: dir, schedulerMs: 3600000 });
  const base = new URL(await app.listen(0));
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  assert.ok(app.server.keepAliveTimeout > 120000, `keep-alive is ${app.server.keepAliveTimeout} ms`);
  assert.ok(app.server.headersTimeout > app.server.keepAliveTimeout);

  // One connection, as a proxy would hold it: a request, an idle pause, then a POST.
  const socket = connect(Number(base.port), "127.0.0.1");
  let received = "", closed = false;
  socket.on("data", (d) => (received += d));
  socket.on("close", () => (closed = true));
  socket.on("error", () => (closed = true));
  await new Promise((ok) => socket.once("connect", ok));
  const ask = (raw) => {
    received = "";
    socket.write(raw);
    return new Promise((ok) => { const done = () => (/\r\n\r\n/.test(received) || closed ? ok() : setTimeout(done, 20)); done(); });
  };
  await ask(`GET /api/session HTTP/1.1\r\nHost: ${base.host}\r\nConnection: keep-alive\r\n\r\n`);
  assert.match(received, /^HTTP\/1\.1 200/);
  await new Promise((ok) => setTimeout(ok, 6000));
  assert.equal(closed, false, "the app closed the idle connection");
  const body = JSON.stringify({ username: "after-idle", password: "local-test-only" });
  await ask(`POST /api/auth/login HTTP/1.1\r\nHost: ${base.host}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: keep-alive\r\n\r\n${body}`);
  assert.match(received, /^HTTP\/1\.1 \d{3}/, "the POST on the reused connection got an answer");
  socket.destroy();
});
