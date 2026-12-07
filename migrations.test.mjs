import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.mjs";
import { migrate, migrations } from "./migrations.mjs";

test("migrations run once, in order, after a backup, and roll back on failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "independent-migrate-"));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const backups = [];
  assert.deepEqual(migrate(store.db, { backup: (r) => backups.push(r) }), { version: 2, applied: [1, 2] });
  assert.deepEqual(backups, [], "an empty baseline needs no backup");
  assert.deepEqual(migrate(store.db).applied, [], "idempotent");

  store.register({ username: "amy", password: "local-test-only", name: "Amy" });
  const later = [
    ...migrations,
    { version: 4, name: "second", up: (db) => db.exec("UPDATE users SET owner=owner") },
    { version: 3, name: "add a column", up: (db) => db.exec("ALTER TABLE services ADD COLUMN archived INTEGER NOT NULL DEFAULT 0") },
  ];
  assert.deepEqual(migrate(store.db, { list: later, backup: (r) => backups.push(r) }), { version: 4, applied: [3, 4] });
  assert.deepEqual(backups, ["before-migration-4"]);
  assert.ok(store.db.prepare("PRAGMA table_info(services)").all().some((c) => c.name === "archived"));

  const broken = [...later, { version: 5, name: "broken", up: (db) => { db.exec("CREATE TABLE half_done(x)"); throw new Error("boom"); } }];
  assert.throws(() => migrate(store.db, { list: broken }), /Migration 5 \(broken\) failed: boom/);
  assert.equal(store.db.prepare("SELECT name FROM sqlite_master WHERE name='half_done'").get(), undefined, "rolled back");
  assert.equal(store.db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get().v, 4);
});
