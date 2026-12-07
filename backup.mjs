// Automatic backups and restore checks (operating steps: deploy/README.md).
// A backup is a folder with a consistent copy of the database, the key that
// decrypts saved API keys, uploaded images and a manifest to verify against.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readdirSync, readFileSync, writeFileSync, copyFileSync, existsSync, rmSync, statSync, chmodSync, mkdtempSync, cpSync, renameSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

export const keepBackups = 14;
export const keepMigrationBackups = 3;
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const stamp = (date = new Date()) => date.toISOString().replace(/[:.]/g, "-").slice(0, 19);

export function tableCounts(db) {
  return Object.fromEntries(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map(({ name }) => [name, db.prepare(`SELECT COUNT(*) AS n FROM "${name.replaceAll('"', '""')}"`).get().n]),
  );
}

export function listBackups(backupDir) {
  if (!existsSync(backupDir)) return [];
  return readdirSync(backupDir)
    .filter((name) => existsSync(join(backupDir, name, "manifest.json")))
    .sort()
    .reverse()
    .map((name) => {
      const manifest = JSON.parse(readFileSync(join(backupDir, name, "manifest.json"), "utf8"));
      return { name, path: join(backupDir, name), createdAt: manifest.createdAt, bytes: manifest.bytes, ok: manifest.verified === true, reason: manifest.reason, uploads: manifest.uploads.length };
    });
}

// Copies the live data into a new folder and verifies the copy before keeping it.
export function createBackup(store, backupDir, { reason = "scheduled", keep = keepBackups } = {}) {
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  chmodSync(backupDir, 0o700);
  let name = stamp();
  for (let n = 2; existsSync(join(backupDir, name)); n++) name = `${stamp()}-${n}`;
  const folder = join(backupDir, name),
    partial = folder + ".partial";
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { mode: 0o700 });
  try {
    // VACUUM INTO writes a consistent snapshot, even while the server keeps running.
    store.db.exec(`VACUUM INTO '${join(partial, "world.sqlite").replaceAll("'", "''")}'`);
    const counts = tableCounts(store.db);
    for (const file of ["master.key", "owner-setup.code"])
      if (existsSync(join(store.directory, file))) copyFileSync(join(store.directory, file), join(partial, file));
    const uploads = existsSync(join(store.directory, "uploads")) ? readdirSync(join(store.directory, "uploads")) : [];
    if (uploads.length) {
      mkdirSync(join(partial, "uploads"), { mode: 0o700 });
      for (const f of uploads) copyFileSync(join(store.directory, "uploads", f), join(partial, "uploads", f));
    }
    for (const f of readdirSync(partial)) if (f !== "uploads") chmodSync(join(partial, f), 0o600);
    const files = Object.fromEntries(readdirSync(partial).filter((f) => f !== "uploads").map((f) => [f, sha256(join(partial, f))]));
    const manifest = {
      createdAt: new Date().toISOString(),
      reason,
      counts,
      files,
      uploads: uploads.map((f) => ({ name: f, sha256: sha256(join(partial, "uploads", f)) })),
      bytes: statSync(join(partial, "world.sqlite")).size + uploads.reduce((n, f) => n + statSync(join(partial, "uploads", f)).size, 0),
    };
    const check = verifyFolder(partial, manifest);
    manifest.verified = check.ok;
    if (!check.ok) throw new Error(`Backup verification failed: ${check.problems.join("; ")}`);
    writeFileSync(join(partial, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    // Only a verified copy gets its final name; renaming keeps its private permissions.
    renameSync(partial, folder);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
  // A release that fails its migration restarts and backs up again each time;
  // those copies rotate among themselves so the older backups survive.
  const all = listBackups(backupDir),
    beforeMigration = (b) => b.reason?.startsWith("before-migration-");
  for (const old of [...all.filter((b) => !beforeMigration(b)).slice(keep), ...all.filter(beforeMigration).slice(keepMigrationBackups)]) rmSync(old.path, { recursive: true, force: true });
  return listBackups(backupDir)[0];
}

// Integrity, row counts and file hashes of a backup folder.
export function verifyFolder(folder, manifest = JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"))) {
  const problems = [];
  const db = new DatabaseSync(join(folder, "world.sqlite"), { readOnly: true });
  try {
    const integrity = db.prepare("PRAGMA integrity_check").get();
    if (Object.values(integrity)[0] !== "ok") problems.push("database integrity check failed");
    const counts = tableCounts(db);
    for (const [table, n] of Object.entries(manifest.counts)) if (counts[table] !== n) problems.push(`${table}: ${counts[table]} rows, expected ${n}`);
  } finally {
    db.close();
  }
  for (const [file, hash] of Object.entries(manifest.files)) if (!existsSync(join(folder, file)) || sha256(join(folder, file)) !== hash) problems.push(`${file} changed`);
  for (const u of manifest.uploads) if (!existsSync(join(folder, "uploads", u.name)) || sha256(join(folder, "uploads", u.name)) !== u.sha256) problems.push(`upload ${u.name} changed`);
  return { ok: !problems.length, problems };
}

// A restore drill: copy a backup into a scratch folder, open it with the app's
// own store, and check that the data and saved API keys are readable.
export async function restoreDrill(folder, StoreClass) {
  const check = verifyFolder(folder);
  if (!check.ok) return { ok: false, problems: check.problems };
  const scratch = mkdtempSync(join(tmpdir(), "palvillage-restore-drill-"));
  try {
    cpSync(folder, scratch, { recursive: true });
    rmSync(join(scratch, "manifest.json"));
    const manifest = JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"));
    const store = new StoreClass(scratch);
    const problems = [];
    try {
      const counts = tableCounts(store.db);
      for (const [table, n] of Object.entries(manifest.counts)) if (counts[table] !== n) problems.push(`${table}: ${counts[table]} rows after restore, expected ${n}`);
      let keys = 0;
      for (const u of store.db.prepare("SELECT id,model_json FROM users").all()) {
        const model = JSON.parse(u.model_json || "{}");
        if (!model.encryptedKey) continue;
        try {
          store.decrypt(model.encryptedKey);
          keys++;
        } catch {
          problems.push(`saved API key of ${u.id} cannot be decrypted`);
        }
      }
      return { ok: !problems.length, problems, tables: Object.keys(counts).length, rows: Object.values(counts).reduce((a, b) => a + b, 0), apiKeysChecked: keys };
    } finally {
      store.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
