// Full release drill on throwaway data:
//   node deploy/verify/upgrade-drill.mjs [old commit ...]
// For each old commit: run that release, fill it with data, upgrade to the
// current tree, restart, kill, back up, fail a release, restore in place and
// restore onto an empty volume from a copy kept outside Docker. Old releases are
// packaged with today's Dockerfile, because their own images could not start.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Stack, chat, counts, docker, fingerprint, repoDir, seedWorld, step, trade } from "./lib.mjs";

// 4cb269e: the code base of this roadmap. 5aa14a4: last commit on the old origin.
// e8321cd: before backups and schema versions existed.
const commits = process.argv.slice(2).length ? process.argv.slice(2) : ["4cb269e", "5aa14a4", "e8321cd"];
const current = `palvillage:drill-${process.pid}`;

function buildOldRelease(commit) {
  const folder = mkdtempSync(join(tmpdir(), "palvillage-old-release-")),
    tag = `palvillage:old-${commit}-${process.pid}`;
  try {
    execSync(`git -C "${repoDir}" archive ${commit} | tar -x -C "${folder}"`, { stdio: "pipe" });
    cpSync(join(repoDir, "Dockerfile"), join(folder, "Dockerfile"));
    cpSync(join(repoDir, ".dockerignore"), join(folder, ".dockerignore"));
    docker("build", "-q", "-t", tag, folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  return tag;
}

// Waits for the health check after an upgrade-style change and asserts nothing was lost.
async function sameData(stack, world, expected, what) {
  assert.deepEqual(await fingerprint(stack, world), expected, `${what} kept all data`);
}

async function failedRelease(stack, world, label, scratch, expected) {
  const failing = join(scratch, "failing-migrations.mjs"),
    overlay = join(scratch, "failing-release.yml");
  const source = readFileSync(join(repoDir, "migrations.mjs"), "utf8");
  writeFileSync(failing, source.replace("export const migrations = [", `export const migrations = [\n  { version: 9999, name: "drill: always fails", up(db) { db.exec("CREATE TABLE failed_release_canary(x)"); throw new Error("deliberate failure"); } },`));
  writeFileSync(overlay, `services:\n  app:\n    volumes:\n      - ${failing}:/app/migrations.mjs:ro\n`);
  const before = stack.exec("ls /app/.data/backups").split("\n");
  stack.compose(["up", "-d", "--no-deps", "--no-build", "app"], { extra: [overlay] });
  // Restart policy keeps retrying, as it would on a server until someone rolls back.
  await wait(30000);
  const logs = stack.compose(["logs", "app"], { allowFail: true }).stdout,
    restarts = JSON.parse(docker("inspect", stack.compose(["ps", "-a", "-q", "app"]).stdout))[0].RestartCount;
  assert.match(logs, /Migration 9999 .* failed: deliberate failure/);
  assert.ok(restarts >= 2, "the failing release kept restarting");
  assert.notEqual((await stack.api("/api/health").catch(() => ({ status: 0 }))).status, 200, "the failing release does not serve");
  stack.compose(["up", "-d", "--wait", "--no-deps", "--no-build", "app"]);
  stack.startMockModel();
  await sameData(stack, world, expected, "rolling back a failed release");
  const after = stack.exec("ls /app/.data/backups").split("\n"),
    added = after.filter((name) => !before.includes(name)),
    survivors = before.filter((name) => after.includes(name));
  assert.equal(survivors.length, before.length, `older backups survive a failing release (kept ${survivors.length} of ${before.length})`);
  assert.ok(added.length <= 3, `a failing release rotates its own backups (added ${added.length})`);
  const leftover = stack.exec(`node --no-warnings --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; const d = new DatabaseSync('/app/.data/world.sqlite', { readOnly: true }); console.log(d.prepare(\\"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='failed_release_canary'\\").get().n)"`);
  assert.equal(leftover, "0", "the failed migration was rolled back");
  step(`[${label}] failed release`, `refused to start, restarted ${restarts} times, ${added.length} extra backup(s), older backups kept, rollback restored service`);
}

async function drill(commit, scratch) {
  const label = commit,
    stack = new Stack("palvillage-drill"),
    second = new Stack("palvillage-drill-new-host"),
    oldImage = buildOldRelease(commit);
  try {
    stack.up(oldImage);
    step(`[${label}] old release running`, oldImage);
    const world = await seedWorld(stack, { label });
    const seeded = await fingerprint(stack, world);
    step(`[${label}] old data`, counts(seeded));

    stack.up(current);
    assert.equal(JSON.parse(docker("inspect", stack.compose(["ps", "-q", "app"]).stdout))[0].Config.Image, current);
    await sameData(stack, world, seeded, "the upgrade");
    assert.equal(stack.exec("stat -c '%U' /app/.data/world.sqlite /app/.data/master.key | sort -u"), "node");
    await chat(stack, world.owner, "Hello after the upgrade", `${label}-chat-upgrade`);
    await trade(stack, world, `${label}-upgraded`);
    const upgraded = await fingerprint(stack, world);
    step(`[${label}] upgrade`, `sessions, logins, balances, chats, orders and files kept; saved key still works; now ${counts(upgraded)}`);

    stack.compose(["restart", "app"]);
    stack.up();
    await sameData(stack, world, upgraded, "a restart");
    stack.compose(["kill", "-s", "SIGKILL", "app"]);
    stack.compose(["up", "-d", "--wait", "--no-build", "app"]);
    stack.startMockModel();
    await sameData(stack, world, upgraded, "a hard kill");
    step(`[${label}] restart and hard kill`, "no data lost");

    const made = await stack.api("/api/admin/backup", { cookie: world.owner.cookie, body: {} });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    const name = made.data.backup.name,
      copy = join(scratch, `backup-${label}`);
    // What an off-host copy starts from. Its destination is still a deployment decision.
    stack.compose(["cp", `app:/app/.data/backups/${name}`, copy]);
    assert.ok(existsSync(join(copy, "master.key")) && existsSync(join(copy, "manifest.json")));
    const manifest = JSON.parse(readFileSync(join(copy, "manifest.json"), "utf8"));
    assert.equal(manifest.uploads.length, readdirSync(join(copy, "uploads")).length);
    step(`[${label}] backup copied out of Docker`, `${manifest.uploads.length} uploads, ${manifest.bytes} bytes`);

    // Changes after the backup: the in-place restore must take these back.
    await chat(stack, world.owner, "Written after the backup", `${label}-chat-after-backup`);
    await trade(stack, world, `${label}-after-backup`);
    const changed = await fingerprint(stack, world);
    assert.notDeepEqual(changed, upgraded);
    await failedRelease(stack, world, label, scratch, changed);

    const restored = stack.script("./restore-backup.sh", [copy]);
    assert.match(restored, /"ok": true/);
    stack.up();
    await sameData(stack, world, upgraded, "the in-place restore");
    assert.match(stack.exec("ls /app/.data"), /pre-restore-/);
    await chat(stack, world.owner, "Hello after the restore", `${label}-chat-restore`);
    step(`[${label}] restore in place`, "later changes gone, files back, saved key decrypts, replaced data kept aside");

    // A new machine: empty volume, same backup copy.
    second.image = current;
    second.compose(["create", "--no-build", "app"]);
    second.script("./restore-backup.sh", [copy]);
    second.up();
    await sameData(second, world, upgraded, "the restore onto an empty volume");
    await chat(second, world.owner, "Hello from the new volume", `${label}-chat-new-volume`);
    assert.equal((await second.api("/api/session")).data.setupRequired, false, "no second owner can be created");
    step(`[${label}] restore onto an empty volume`, `${counts(upgraded)}; chat works`);
  } catch (error) {
    console.error(stack.compose(["logs", "--tail", "60", "app"], { allowFail: true }).stdout);
    throw error;
  } finally {
    stack.down();
    second.down();
    try { docker("image", "rm", "-f", oldImage); } catch { /* Already gone. */ }
  }
}

const scratch = mkdtempSync(join(tmpdir(), "palvillage-drill-"));
try {
  docker("build", "-q", "-t", current, repoDir);
  step("current release built", current);
  for (const commit of commits) await drill(commit, scratch);
  console.log(`UPGRADE DRILL PASSED for ${commits.join(", ")}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
  try { docker("image", "rm", "-f", current); } catch { /* It may not have been built. */ }
}
