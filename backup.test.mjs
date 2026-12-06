import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Store } from "./store.mjs";
import { createBackup, listBackups, verifyFolder, restoreDrill } from "./backup.mjs";
import { saveUpload } from "./community.mjs";
import { createApplication } from "./server.mjs";

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(30, 7)]);
async function world(t) {
  const dir = await mkdtemp(join(tmpdir(), "independent-backup-"));
  const store = new Store(join(dir, "data"));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const host = store.register({ username: "host", password: "local-test-only", name: "Hana" });
  const amy = store.register({ username: "amy", password: "local-test-only", name: "Amy" });
  store.setModel(host, { baseURL: "https://models.example/v1", model: "m", apiKey: "sk-test-not-real" });
  const img = saveUpload(store, amy, png);
  store.action(amy, { type: "post", title: "With a picture", body: "x", media: [img.id] });
  return { store, dir, backups: join(dir, "backups"), host, amy };
}

test("a backup is a verified copy of the database, key and images, and restores cleanly", async (t) => {
  const { store, backups } = await world(t);
  const made = createBackup(store, backups, { reason: "manual" });
  assert.equal(made.ok, true);
  const { statSync } = await import("node:fs");
  await t.test("backup folder has private POSIX permissions", {
    skip: process.platform === "win32" && "Windows uses ACLs rather than POSIX mode bits",
  }, () => {
    assert.equal(statSync(made.path).mode & 0o777, 0o700, "backup folders are private");
  });
  assert.equal(made.uploads, 1);
  const files = await readdir(made.path);
  assert.deepEqual(files.sort(), ["manifest.json", "master.key", "owner-setup.code", "uploads", "world.sqlite"].filter((f) => f !== "owner-setup.code" || files.includes(f)).sort());
  const manifest = JSON.parse(await readFile(join(made.path, "manifest.json"), "utf8"));
  assert.equal(manifest.counts.users, 2);
  assert.equal(manifest.counts.posts, 1);
  const drill = await restoreDrill(made.path, Store);
  assert.deepEqual(drill.problems, []);
  assert.equal(drill.ok, true);
  assert.equal(drill.apiKeysChecked, 1, "the saved API key decrypts with the backed-up key");

  // Later changes don't touch the earlier backup.
  store.action(store.db.prepare("SELECT id FROM users WHERE username='amy'").get().id, { type: "post", title: "After", body: "y" });
  assert.equal(verifyFolder(made.path).ok, true);
});

test("tampering, a wrong key and a broken database are caught", async (t) => {
  const { store, backups } = await world(t);
  const made = createBackup(store, backups);
  const image = (await readdir(join(made.path, "uploads")))[0];
  await writeFile(join(made.path, "uploads", image), Buffer.from("changed"));
  assert.match(verifyFolder(made.path).problems.join(), /upload .* changed/);

  const second = createBackup(store, backups);
  await writeFile(join(second.path, "master.key"), Buffer.alloc(32, 1));
  // Make the manifest match the swapped key, so only the decryption check can notice.
  const manifestPath = join(second.path, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.files["master.key"] = (await import("node:crypto")).createHash("sha256").update(Buffer.alloc(32, 1)).digest("hex");
  await writeFile(manifestPath, JSON.stringify(manifest));
  const drill = await restoreDrill(second.path, Store);
  assert.equal(drill.ok, false);
  assert.match(drill.problems.join(), /cannot be decrypted/);

  const third = createBackup(store, backups);
  await writeFile(join(third.path, "world.sqlite"), Buffer.from("not a database"));
  assert.throws(() => verifyFolder(third.path));
});

test("a release that keeps failing its migration cannot push out older backups", async (t) => {
  const { store, backups } = await world(t);
  const scheduled = createBackup(store, backups, { keep: 2 }).name;
  for (let i = 0; i < 6; i++) createBackup(store, backups, { reason: "before-migration-2", keep: 2 });
  const kept = listBackups(backups);
  assert.ok(kept.some((b) => b.name === scheduled), "the scheduled backup survives");
  assert.equal(kept.filter((b) => b.reason === "before-migration-2").length, 3);
});

test("old backups are pruned and the server backs up on schedule", async (t) => {
  const { store, backups } = await world(t);
  const names = new Set();
  for (let i = 0; i < 4; i++) names.add(createBackup(store, backups, { keep: 3 }).name);
  assert.equal(names.size, 4, "backups in the same second get distinct folders");
  assert.equal(listBackups(backups).length, 3);

  const dataDir = await mkdtemp(join(tmpdir(), "independent-backup-app-"));
  const app = createApplication({ dataDir, schedulerMs: 30, backupIntervalHours: 24 });
  await app.listen(0);
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  for (let i = 0; i < 50 && !listBackups(join(dataDir, "backups")).length; i++) await wait(20);
  const first = listBackups(join(dataDir, "backups"));
  assert.equal(first.length, 1);
  await wait(200);
  assert.equal(listBackups(join(dataDir, "backups")).length, 1, "not again until the interval passes");
});
