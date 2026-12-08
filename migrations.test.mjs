import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.mjs";
import { migrate, migrations } from "./migrations.mjs";
import { ensureStarterContent } from "./starter-content.mjs";

test("migrations run once, in order, after a backup, and roll back on failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "independent-migrate-"));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const backups = [];
  assert.deepEqual(migrate(store.db, { backup: (r) => backups.push(r) }), { version: 3, applied: [1, 2, 3] });
  assert.deepEqual(backups, [], "an empty baseline needs no backup");
  assert.deepEqual(migrate(store.db).applied, [], "idempotent");

  store.register({ username: "amy", password: "local-test-only", name: "Amy" });
  const later = [
    ...migrations,
    { version: 5, name: "second", up: (db) => db.exec("UPDATE users SET owner=owner") },
    { version: 4, name: "add a column", up: (db) => db.exec("ALTER TABLE services ADD COLUMN archived INTEGER NOT NULL DEFAULT 0") },
  ];
  assert.deepEqual(migrate(store.db, { list: later, backup: (r) => backups.push(r) }), { version: 5, applied: [4, 5] });
  assert.deepEqual(backups, ["before-migration-5"]);
  assert.ok(store.db.prepare("PRAGMA table_info(services)").all().some((c) => c.name === "archived"));

  const broken = [...later, { version: 6, name: "broken", up: (db) => { db.exec("CREATE TABLE half_done(x)"); throw new Error("boom"); } }];
  assert.throws(() => migrate(store.db, { list: broken }), /Migration 6 \(broken\) failed: boom/);
  assert.equal(store.db.prepare("SELECT name FROM sqlite_master WHERE name='half_done'").get(), undefined, "rolled back");
  assert.equal(store.db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get().v, 5);
});

test("starting-credit migration tops up only members who missed the original grant", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "palvillage-starting-credits-"));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  migrate(store.db, { list: migrations.filter((m) => m.version < 3) });
  const account = (username) => store.register({ username, name: username, password: "starting-credits-test" });
  const owner = account("owner"), oldMember = account("returning-member"), newMember = account("new-member");
  const spent = store.privateState(owner);
  store.credit(spent, -800, "Earlier purchase", "order_escrow");
  store.save(owner, spent);
  const legacy = store.privateState(oldMember);
  legacy.balance = 125;
  legacy.ledger = [{ id: "previous-income", label: "Earlier earnings", amount: 125, balance: 125, timestamp: new Date().toISOString(), type: "service_income" }];
  legacy.agent.memory = "Keep my original memories.";
  store.save(oldMember, legacy);
  ensureStarterContent(store);
  const before = store.privateState(oldMember);
  const backups = [];
  assert.deepEqual(migrate(store.db, { backup: (reason) => backups.push(reason) }).applied, [3]);
  assert.deepEqual(backups, ["before-migration-3"]);
  const after = store.privateState(oldMember);
  assert.equal(after.balance, 1125);
  assert.equal(after.ledger[0].amount, 1000);
  assert.equal(after.ledger[0].type, "grant");
  assert.deepEqual(after.ledger.slice(1), before.ledger);
  const { balance: oldBalance, ledger: oldLedger, ...oldPrivate } = before;
  const { balance: newBalance, ledger: newLedger, ...newPrivate } = after;
  assert.deepEqual(newPrivate, oldPrivate);
  assert.equal(store.privateState(owner).balance, 200, "spending an earlier grant does not trigger a second one");
  assert.equal(store.privateState(newMember).balance, 1000);
  for (const row of store.db.prepare("SELECT id FROM users WHERE username LIKE 'starter:%'").all())
    assert.equal(store.privateState(row.id).balance, 0, "resident identities receive no signup grant");
  assert.deepEqual(migrate(store.db).applied, []);
  assert.deepEqual(store.privateState(oldMember), after);
  assert.equal(store.action(oldMember, { type: "claim" }).balance, 1225);
  assert.throws(() => store.action(oldMember, { type: "claim" }), (error) => error.code === "already_claimed");
});
