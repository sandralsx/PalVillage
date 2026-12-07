import { legacyDefaultPalName } from "./brand-compat.mjs";

// Numbered schema changes. Tables are still created with CREATE TABLE IF NOT
// EXISTS (version 1 is that baseline); anything that changes existing tables
// goes here as a new version and runs once, after a verified backup.
export const migrations = [
  { version: 1, name: "baseline: every table created by CREATE TABLE IF NOT EXISTS as of 2026-10-19", up() {} },
  {
    version: 2,
    name: "PalVillage: upgrade generated default Pal names",
    up(db) {
      db.prepare(`UPDATE users SET state_json=json_set(state_json,
        '$.profile.agent', CASE WHEN json_extract(state_json,'$.profile.agent')=? THEN 'Your Pal' ELSE json_extract(state_json,'$.profile.agent') END,
        '$.agent.name', CASE WHEN json_extract(state_json,'$.agent.name')=? THEN 'Your Pal' ELSE json_extract(state_json,'$.agent.name') END)
        WHERE json_extract(state_json,'$.profile.agent')=? OR json_extract(state_json,'$.agent.name')=?`)
        .run(legacyDefaultPalName, legacyDefaultPalName, legacyDefaultPalName, legacyDefaultPalName);
    },
  },
];

export function migrate(db, { list = migrations, backup } = {}) {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  const applied = new Set(db.prepare("SELECT version FROM schema_migrations").all().map((r) => r.version));
  const pending = list.filter((m) => !applied.has(m.version)).sort((a, b) => a.version - b.version);
  const hasData = db.prepare("SELECT COUNT(*) AS n FROM users").get().n > 0;
  // The baseline changes nothing; real changes to existing data get a backup first.
  if (backup && hasData && pending.some((m) => m.version > 1)) backup(`before-migration-${pending.at(-1).version}`);
  for (const m of pending) {
    db.exec("BEGIN IMMEDIATE");
    try {
      m.up(db);
      db.prepare("INSERT INTO schema_migrations VALUES(?,?,?)").run(m.version, m.name, new Date().toISOString());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(`Migration ${m.version} (${m.name}) failed: ${error.message}`);
    }
  }
  return { version: db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get().v, applied: pending.map((m) => m.version) };
}
