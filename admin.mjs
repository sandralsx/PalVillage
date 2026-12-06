// Host-only administration: users, usage, password resets and suspensions
// (reconstruction/ADMIN-DESIGN.md). The original runs these on its own
// servers; there is no client evidence to follow.
import { randomBytes, scryptSync } from "node:crypto";
import { fail, now, text, today } from "./store.mjs";

export const adminSchema = `
  CREATE TABLE IF NOT EXISTS user_flags(user_id TEXT PRIMARY KEY REFERENCES users(id), suspended_at TEXT, suspended_reason TEXT, must_change_password INTEGER NOT NULL DEFAULT 0, password_reset_at TEXT);
  CREATE TABLE IF NOT EXISTS admin_events(id INTEGER PRIMARY KEY AUTOINCREMENT, admin_id TEXT NOT NULL REFERENCES users(id), user_id TEXT NOT NULL REFERENCES users(id), type TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL);`;

export const isSuspended = (store, id) => !!store.db.prepare("SELECT 1 FROM user_flags WHERE user_id=? AND suspended_at IS NOT NULL").get(id);
export const mustChangePassword = (store, id) => !!store.db.prepare("SELECT 1 FROM user_flags WHERE user_id=? AND must_change_password=1").get(id);
const flag = (store, id) => store.db.prepare("INSERT OR IGNORE INTO user_flags(user_id) VALUES(?)").run(id);
function hostOnly(store, id) {
  if (!store.row(id).owner) fail(403, "forbidden", "Only the host can do that.");
}
function target(store, adminId, userId) {
  hostOnly(store, adminId);
  const row = store.db.prepare("SELECT * FROM users WHERE id=?").get(text(userId, "User", 128));
  if (!row || store.db.prepare("SELECT 1 FROM deleted_users WHERE user_id=?").get(row.id)) fail(404, "not_found", "This account is unavailable.");
  if (row.id === adminId) fail(409, "own_account", "Use Settings to manage your own account.");
  return row;
}
const event = (store, adminId, userId, type, note = null) =>
  store.db.prepare("INSERT INTO admin_events(admin_id,user_id,type,note,created_at) VALUES(?,?,?,?,?)").run(adminId, userId, type, note, now());

// A readable temporary password; shown to the host once and never stored.
export function resetPassword(store, adminId, userId) {
  const row = target(store, adminId, userId);
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = randomBytes(14),
    temporary = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("").replace(/(.{4})(?=.)/g, "$1-");
  const salt = randomBytes(16).toString("hex");
  store.transaction(() => {
    store.db.prepare("UPDATE users SET salt=?,password_hash=? WHERE id=?").run(salt, scryptSync(temporary, salt, 64).toString("hex"), row.id);
    store.db.prepare("DELETE FROM sessions WHERE user_id=?").run(row.id);
    flag(store, row.id);
    store.db.prepare("UPDATE user_flags SET must_change_password=1,password_reset_at=? WHERE user_id=?").run(now(), row.id);
    event(store, adminId, row.id, "reset_password");
  });
  return { temporaryPassword: temporary, username: row.username };
}

export function setSuspended(store, adminId, userId, suspended, reason) {
  const row = target(store, adminId, userId);
  if (typeof suspended !== "boolean") fail(400, "invalid_input", "Choose suspend or restore.");
  const note = suspended ? text(reason ?? "", "Reason", 300, false) || null : null;
  store.transaction(() => {
    flag(store, row.id);
    store.db.prepare("UPDATE user_flags SET suspended_at=?,suspended_reason=? WHERE user_id=?").run(suspended ? now() : null, note, row.id);
    if (suspended) {
      store.db.prepare("DELETE FROM sessions WHERE user_id=?").run(row.id);
      // Stop model work queued for the suspended account.
      store.db.prepare("UPDATE runs SET status='failed',error='Account suspended',finished_at=? WHERE user_id=? AND status IN ('accepted','running')").run(now(), row.id);
    }
    event(store, adminId, row.id, suspended ? "suspend" : "restore", note);
  });
}

// Called after a successful password change by the user.
export function clearPasswordFlag(store, id) {
  store.db.prepare("UPDATE user_flags SET must_change_password=0 WHERE user_id=?").run(id);
}

export function adminOverview(store, adminId) {
  hostOnly(store, adminId);
  const day = today(),
    weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
  const users = store.db
    .prepare("SELECT u.*,f.suspended_at,f.suspended_reason,f.must_change_password,d.deleted_at FROM users u LEFT JOIN user_flags f ON f.user_id=u.id LEFT JOIN deleted_users d ON d.user_id=u.id ORDER BY u.created_at")
    .all()
    .filter((u) => !u.deleted_at)
    .map((u) => {
      const profile = JSON.parse(u.state_json).profile,
        model = JSON.parse(u.model_json || "{}");
      const calls = store.db.prepare("SELECT day,usage_json FROM model_calls WHERE user_id=?").all(u.id);
      const tokens = calls.reduce((n, c) => n + (c.usage_json ? JSON.parse(c.usage_json).total_tokens || 0 : 0), 0);
      const lastSession = store.db.prepare("SELECT MAX(expires_at) AS e FROM sessions WHERE user_id=?").get(u.id).e;
      return {
        id: u.id,
        username: u.username,
        name: profile.name,
        agentName: profile.agent,
        host: !!u.owner,
        createdAt: u.created_at,
        lastSeenAt: lastSession ? new Date(lastSession - 7 * 86400000).toISOString() : null,
        suspended: !!u.suspended_at,
        suspendedReason: u.suspended_reason,
        mustChangePassword: !!u.must_change_password,
        modelConfigured: !!(model.baseURL && model.model),
        dailyLimit: model.dailyCallLimit ?? null,
        callsToday: calls.filter((c) => c.day === day).length,
        callsWeek: store.db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE user_id=? AND created_at>=?").get(u.id, weekAgo).n,
        callsTotal: calls.length,
        tokensTotal: tokens,
        failedRuns: store.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE user_id=? AND status='failed' AND created_at>=?").get(u.id, weekAgo).n,
        posts: store.db.prepare("SELECT COUNT(*) AS n FROM posts WHERE user_id=?").get(u.id).n,
        groups: store.db.prepare("SELECT COUNT(*) AS n FROM group_members WHERE user_id=?").get(u.id).n,
        openReports: store.db.prepare("SELECT COUNT(*) AS n FROM content_reports WHERE target_user_id=? AND status='open'").get(u.id).n,
      };
    });
  const totals = users.reduce(
    (t, u) => ({ users: t.users + 1, suspended: t.suspended + (u.suspended ? 1 : 0), callsToday: t.callsToday + u.callsToday, callsWeek: t.callsWeek + u.callsWeek, tokensTotal: t.tokensTotal + u.tokensTotal }),
    { users: 0, suspended: 0, callsToday: 0, callsWeek: 0, tokensTotal: 0 },
  );
  const events = store.db
    .prepare("SELECT e.*,u.username FROM admin_events e JOIN users u ON u.id=e.user_id ORDER BY e.id DESC LIMIT 30")
    .all()
    .map((e) => ({ type: e.type, username: e.username, note: e.note, at: e.created_at }));
  return { totals, users, events };
}
