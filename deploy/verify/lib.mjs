// Shared helpers for the container checks. Everything runs in a throwaway
// Compose project with its own volumes and the mock model; no real data or keys.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { dirname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const deployDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const repoDir = resolve(deployDir, "..");
export const mockReply = "Mock reply from the container check.";
export const password = "disposable-test-password";
const modelKey = "disposable-test-model-key";
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function step(name, detail = "") {
  console.log(`ok - ${name}${detail ? `: ${detail}` : ""}`);
}

export const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export class Stack {
  constructor(name, extraFiles = [], { port } = {}) {
    this.project = `${name}-${process.pid}`;
    this.extraFiles = extraFiles;
    this.image = "";
    this.domain = port ? `localhost:${port}` : "localhost";
    this.verifyPort = port;
  }
  env(extra = []) {
    return {
      ...process.env,
      COMPOSE_PROJECT_NAME: this.project,
      COMPOSE_FILE: ["compose.yml", "verify/compose.override.yml", ...this.extraFiles, ...extra].join(":"),
      PALVILLAGE_IMAGE: this.image,
      DOMAIN: this.domain,
      APP_ORIGIN: `https://${this.domain}`,
      ...(this.verifyPort ? { VERIFY_PORT: String(this.verifyPort) } : {}),
      TMP_SIZE: "256m",
    };
  }
  compose(args, { extra, allowFail = false } = {}) {
    const run = spawnSync("docker", ["compose", ...args], { cwd: deployDir, env: this.env(extra), encoding: "utf8" });
    if (run.status !== 0 && !allowFail) throw new Error(`docker compose ${args.join(" ")} failed:\n${run.stdout}\n${run.stderr}`);
    return { status: run.status, stdout: run.stdout.trim(), stderr: run.stderr.trim() };
  }
  // --wait makes Compose honor the health checks in compose.yml.
  up(image) {
    if (image) this.image = image;
    this.compose(["up", "-d", "--wait", "--no-build"]);
    this.port = this.verifyPort || this.compose(["port", "caddy", "443"]).stdout.split(":").at(-1);
    this.startMockModel();
  }
  // Does nothing if the mock is still running: the second copy cannot bind the port.
  startMockModel() {
    this.compose(["exec", "-T", "-d", "app", "node", "--input-type=module", "-e", readFileSync(join(deployDir, "verify/mock-model.mjs"), "utf8")]);
  }
  exec(script) {
    return this.compose(["exec", "-T", "app", "sh", "-c", script]).stdout;
  }
  // Runs a script of this repository that uses the same project settings.
  script(path, args) {
    return execFileSync(path, args, { cwd: deployDir, env: this.env(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }
  down() {
    this.compose(["down", "-v", "--remove-orphans"], { allowFail: true });
  }
  // Goes through Caddy, sending what a browser on the canonical origin would send.
  api(path, { cookie, method, body, raw } = {}) {
    const headers = { Host: "localhost", Origin: "https://localhost" };
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (raw) headers["Content-Type"] = "application/octet-stream";
    const payload = raw ?? (body !== undefined ? JSON.stringify(body) : undefined);
    return new Promise((ok, reject) => {
      const req = request(
        { host: "127.0.0.1", port: this.port, servername: "localhost", path, method: method || (payload === undefined ? "GET" : "POST"), headers, rejectUnauthorized: false, timeout: 15000 },
        async (res) => {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          const bytes = Buffer.concat(chunks),
            setCookie = res.headers["set-cookie"]?.[0];
          ok({
            status: res.statusCode,
            headers: res.headers,
            bytes,
            data: String(res.headers["content-type"]).includes("json") ? JSON.parse(bytes) : bytes,
            setCookie,
            cookie: setCookie?.split(";")[0],
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error(`${path} timed out`)));
      req.on("error", reject);
      req.end(payload);
    });
  }
  // Resolves with the first bytes of the event stream, which only arrive through
  // Caddy if it flushes instead of buffering.
  firstEvent(cookie) {
    return new Promise((ok, reject) => {
      const req = request(
        { host: "127.0.0.1", port: this.port, servername: "localhost", path: "/api/events", headers: { Host: "localhost", Origin: "https://localhost", Cookie: cookie }, rejectUnauthorized: false },
        (res) => {
          res.once("data", (chunk) => {
            ok({ type: res.headers["content-type"], text: String(chunk) });
            req.destroy();
          });
        },
      );
      req.setTimeout(10000, () => req.destroy(new Error("no event within 10 seconds")));
      req.on("error", (error) => error.code === "ECONNRESET" || reject(error));
      req.end();
    });
  }
}

export async function chat(stack, user, text, requestId, extra = {}) {
  const sent = await stack.api("/api/messages", { cookie: user.cookie, body: { text, clientRequestId: requestId, ...extra } });
  assert.equal(sent.status, 202, `message accepted: ${JSON.stringify(sent.data)}`);
  for (let i = 0; i < 120; i++) {
    const state = (await stack.api("/api/state", { cookie: user.cookie })).data,
      run = state.runs.find((r) => r.id === sent.data.runId);
    if (run?.status === "completed") {
      assert.ok(state.messages.some((m) => m.text === mockReply), "the agent's reply was saved");
      return state;
    }
    assert.notEqual(run?.status, "failed", `run failed: ${JSON.stringify(run)}`);
    await wait(250);
  }
  throw new Error("no reply within 30 seconds");
}

async function action(stack, user, body, expected = 200) {
  const r = await stack.api("/api/action", { cookie: user.cookie, body });
  assert.equal(r.status, expected, `${body.type}: ${JSON.stringify(r.data).slice(0, 200)}`);
  return r.data;
}

async function upload(stack, user, bytes, query = "") {
  const r = await stack.api(`/api/uploads${query}`, { cookie: user.cookie, raw: bytes });
  return r;
}

// Registers people and uses every kind of data the upgrade has to keep. Returns
// what later steps need to log in and to read the files back.
export async function seedWorld(stack, { label }) {
  const world = { media: [] };
  const setupCode = stack.exec("cat /app/.data/owner-setup.code");
  const profile = (username) => ({ username, password, name: username });
  const refused = await stack.api("/api/auth/register", { body: profile("nobody") });
  assert.equal(refused.status, 403, "a public empty world requires the owner's setup code");
  const owner = await stack.api("/api/auth/register", { body: { ...profile("drill-owner"), setupCode } });
  assert.equal(owner.status, 201);
  assert.match(owner.setCookie, /Secure/);
  assert.match(owner.setCookie, /HttpOnly/);
  const buyer = await stack.api("/api/auth/register", { body: profile("drill-buyer") });
  assert.equal(buyer.status, 201);
  world.owner = { username: "drill-owner", id: owner.data.user.id, cookie: owner.cookie };
  world.buyer = { username: "drill-buyer", id: buyer.data.user.id, cookie: buyer.cookie };
  step(`[${label}] register`, "owner needs the setup code, second account does not");

  const login = await stack.api("/api/auth/login", { body: { username: "drill-buyer", password } });
  assert.equal(login.status, 200);
  assert.equal((await stack.api("/api/auth/login", { body: { username: "drill-buyer", password: "wrong-password-value" } })).status, 401);
  step(`[${label}] login`, "right password accepted, wrong password refused");

  assert.equal((await stack.api("/api/model", { cookie: world.owner.cookie, method: "PUT", body: { baseURL: "http://127.0.0.1:8080/v1", model: "mock", apiKey: modelKey, dailyCallLimit: 100 } })).status, 200);
  assert.equal((await stack.api("/api/model", { cookie: world.buyer.cookie, method: "PUT", body: { baseURL: "http://127.0.0.1:8080/v1", model: "mock" } })).status, 403, "ordinary accounts cannot use private endpoints");
  await wait(500);
  await chat(stack, world.owner, "Hello from the container check", `${label}-chat-0001`);
  step(`[${label}] chat`, "model key saved, streamed reply stored");

  const image = await upload(stack, world.owner, png);
  assert.equal(image.status, 201);
  world.media.push({ id: image.data.id, sha: sha(png), kind: "post image" });
  await action(stack, world.owner, { type: "post", title: `Drill post ${label}`, body: "With an image", media: [image.data.id] });
  // Chat attachments only exist from 4cb269e on; older releases treat ?kind as an image upload.
  const notes = Buffer.from(`Notes for ${label}\n雨天也要浇水。\n`),
    file = await upload(stack, world.owner, notes, "?kind=file&name=notes.txt"),
    photo = await upload(stack, world.owner, png);
  assert.equal(photo.status, 201);
  if (file.status === 201) {
    await chat(stack, world.owner, "See the attachment", `${label}-chat-0002`, { attachments: [file.data.id, photo.data.id] });
    world.media.push({ id: file.data.id, sha: sha(notes), kind: "chat file" }, { id: photo.data.id, sha: sha(png), kind: "chat image" });
    assert.equal((await stack.api(`/api/media/${photo.data.id}`, { cookie: world.buyer.cookie })).status, 404, "another account cannot read a chat attachment");
  } else world.media.push({ id: photo.data.id, sha: sha(png), kind: "unposted image" });
  for (const m of world.media) {
    const got = await stack.api(`/api/media/${m.id}`, { cookie: world.owner.cookie });
    assert.equal(got.status, 200);
    assert.equal(sha(got.bytes), m.sha);
  }
  step(`[${label}] upload`, world.media.map((m) => m.kind).join(", "));

  assert.equal((await action(stack, world.buyer, { type: "claim" })).balance, 100, "new accounts start with the daily check-in");
  await trade(stack, world, label);
  return world;
}

// A refunded order, a settled order and one left in escrow.
export async function trade(stack, world, label) {
  const before = (await stack.api("/api/state", { cookie: world.buyer.cookie })).data.balance;
  const listed = await action(stack, world.owner, { type: "create-service", name: `Poem ${label}`, category: "Writing", price: 10, description: "A short poem", delivery: "1 day" }),
    service = listed.services.find((s) => s.name === `Poem ${label}`);
  // The newest order comes first in the state.
  const refund = (await action(stack, world.buyer, { type: "order", id: service.id, brief: "please" })).orders[0];
  const afterOrder = (await stack.api("/api/state", { cookie: world.buyer.cookie })).data.balance;
  assert.equal(afterOrder, before - 10, "credits moved to escrow");
  const refunded = await action(stack, world.buyer, { type: "cancel-order", id: refund.id });
  assert.equal(refunded.balance, before, "cancelling refunds the buyer");
  await action(stack, world.buyer, { type: "cancel-order", id: refund.id }, 409);
  const settled = (await action(stack, world.buyer, { type: "order", id: service.id, brief: "second" })).orders[0];
  await action(stack, world.buyer, { type: "complete-order", id: settled.id });
  await action(stack, world.buyer, { type: "order", id: service.id, brief: "left in escrow" });
  const end = (await stack.api("/api/state", { cookie: world.buyer.cookie })).data;
  assert.equal(end.balance, before - 20);
  step(`[${label}] trade`, `refund, settlement and open escrow; buyer balance ${before} -> ${end.balance}`);
}

// The fields a user would notice if an upgrade or a restore lost them. Volatile
// values such as read markers are left out on purpose.
export async function fingerprint(stack, world) {
  const out = {};
  for (const who of ["owner", "buyer"]) {
    const cookie = world[who].cookie,
      response = await stack.api("/api/state", { cookie });
    assert.equal(response.status, 200, `${who} session is still valid`);
    const s = response.data,
      model = (await stack.api("/api/model", { cookie })).data;
    out[who] = {
      balance: s.balance,
      ledger: s.ledger.map((l) => [l.id, l.amount, l.balance, l.type]),
      messages: s.messages.map((m) => [m.id, m.from, m.text, (m.attachments || []).map((a) => a.id)]),
      orders: s.orders.map((o) => [o.id, o.status, o.price, o.buyerId, o.sellerId]),
      services: s.services.map((x) => [x.id, x.name, x.price, x.sold]),
      posts: s.posts.map((p) => [p.id, p.title]),
      model: [model.baseURL, model.model, model.hasKey],
    };
    assert.equal((await stack.api("/api/auth/login", { body: { username: world[who].username, password } })).status, 200, `${who} can log in`);
  }
  out.files = [];
  for (const m of world.media) {
    const got = await stack.api(`/api/media/${m.id}`, { cookie: world.owner.cookie });
    assert.equal(got.status, 200, `${m.kind} is readable`);
    assert.equal(sha(got.bytes), m.sha, `${m.kind} is byte-identical`);
    out.files.push([m.id, m.sha]);
  }
  return out;
}

export const counts = (print) => `${print.owner.messages.length} messages, ${print.buyer.ledger.length + print.owner.ledger.length} ledger rows, ${print.buyer.orders.length} orders, ${print.files.length} files`;
