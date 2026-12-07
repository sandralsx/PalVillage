import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { Store } from "./store.mjs";
import { createApplication } from "./server.mjs";
import { demoDir } from "./demo.mjs";
import { legacyDefaultPalName, legacyDemoMarker, readSessionCookie } from "./brand-compat.mjs";

test("the brand upgrade retains device language, appearance and pending invitations", () => {
  const source = readFileSync(new URL("./client/theme-boot.js", import.meta.url), "utf8");
  const stored = new Map([
    ["ilands:appearance", "dark"], ["ilands:locale", "zh-CN"],
    ["ilands.pendingInviteCode.v1", '{"version":2,"code":"friend-code","receivedAt":123}'],
  ]);
  const attrs = new Map();
  const context = {
    localStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) },
    document: { documentElement: { setAttribute: (key, value) => attrs.set(key, value) }, querySelector: () => null },
    window: {}, navigator: { language: "en-US" },
  };
  runInNewContext(source, context);
  assert.equal(attrs.get("data-theme"), "dark");
  assert.equal(attrs.get("lang"), "zh-CN");
  assert.equal(stored.get("palvillage.pendingInviteCode.v1"), '{"version":2,"code":"friend-code","receivedAt":123}');
  assert.ok([...stored.keys()].every(key => key.startsWith("palvillage")));
  stored.set("ilands:appearance", "dark");
  stored.set("palvillage:appearance", "light");
  runInNewContext(source, context);
  assert.equal(attrs.get("data-theme"), "light", "an existing new preference takes priority");
  context.localStorage.getItem = () => { throw new Error("Storage denied"); };
  assert.doesNotThrow(() => runInNewContext(source, context));
});

test("existing accounts, encrypted settings and sessions survive the PalVillage upgrade", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "palvillage-brand-upgrade-"));
  const previous = new Store(dir);
  const owner = previous.register({ username: "owner", password: "local-test-password", name: "Owner", agentName: legacyDefaultPalName });
  const chosen = previous.register({ username: "custom", password: "local-test-password", name: "Custom", agentName: "Mori" });
  const state = previous.privateState(owner);
  state.agent.memory = "A memory to keep through the rename.";
  previous.save(owner, state);
  previous.setModel(owner, { baseURL: "https://models.example/v1", model: "test", apiKey: "local-upgrade-key" });
  const session = previous.session(owner);
  previous.close();
  const app = createApplication({ dataDir: dir, backupIntervalHours: 0, schedulerMs: 3600000 });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const base = await app.listen(0);
  const response = await fetch(`${base}/api/session`, { headers: { Cookie: `island_session=${session}` } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).user.id, owner);
  assert.match(response.headers.get("set-cookie"), /^palvillage_session=/);
  assert.equal(app.store.privateState(owner).profile.agent, "Your Pal");
  assert.equal(app.store.privateState(owner).agent.name, "Your Pal");
  assert.equal(app.store.privateState(owner).agent.memory, state.agent.memory);
  assert.equal(app.store.privateState(chosen).profile.agent, "Mori");
  assert.equal(app.store.modelPrivate(owner).apiKey, "local-upgrade-key");
  assert.deepEqual(readSessionCookie("island_session=old; palvillage_session=new", "palvillage_session"), { token: "new", legacy: false });
  const logout = await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { Cookie: `island_session=${session}`, "Content-Type": "application/json" }, body: "{}" });
  assert.equal(logout.status, 200);
  assert.equal((await (await fetch(`${base}/api/session`, { headers: { Cookie: `island_session=${session}` } })).json()).authenticated, false);
});

test("old demo directories adopt the new marker without resetting saved work", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "palvillage-brand-demo-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, legacyDemoMarker), "demo data");
  await writeFile(join(dir, "saved-work.txt"), "Keep this work.");
  assert.equal(demoDir(dir), dir);
  assert.ok(existsSync(join(dir, ".palvillage-demo")));
  assert.equal(existsSync(join(dir, legacyDemoMarker)), false);
  assert.equal(await readFile(join(dir, "saved-work.txt"), "utf8"), "Keep this work.");
});
