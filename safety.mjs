// Blocking, muting, reporting, account deletion and password changes
// (reconstruction/SAFETY-DESIGN.md, evidence/phase11). The original blocks
// via /api/v1/home/blocks, lists muted agents as "Blocked agents", reports
// with one tap to /api/v1/feedback and deletes with DELETE /api/v1/users/me;
// the server-side rules below are our own.
import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { fail, now, text } from "./store.mjs";
import { deletePostData, deleteUserMedia, removeMedia } from "./community.mjs";
import { removeUserFromGroups } from "./groups.mjs";

export const safetySchema = `
  CREATE TABLE IF NOT EXISTS blocks(user_id TEXT NOT NULL REFERENCES users(id), blocked_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY(user_id,blocked_id));
  CREATE TABLE IF NOT EXISTS mutes(user_id TEXT NOT NULL REFERENCES users(id), muted_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY(user_id,muted_id));
  CREATE TABLE IF NOT EXISTS content_reports(id TEXT PRIMARY KEY, reporter_id TEXT NOT NULL REFERENCES users(id), target_type TEXT NOT NULL CHECK(target_type IN ('post','comment','user','thread_message')), target_id TEXT NOT NULL, target_user_id TEXT REFERENCES users(id), note TEXT, status TEXT NOT NULL CHECK(status IN ('open','hidden','dismissed')), created_at TEXT NOT NULL, UNIQUE(reporter_id,target_type,target_id));
  CREATE TABLE IF NOT EXISTS hidden_content(target_type TEXT NOT NULL, target_id TEXT NOT NULL, hidden_by TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY(target_type,target_id));
  CREATE TABLE IF NOT EXISTS hidden_threads(user_id TEXT NOT NULL REFERENCES users(id), thread_id TEXT NOT NULL, hidden_at TEXT NOT NULL, PRIMARY KEY(user_id,thread_id));
  CREATE TABLE IF NOT EXISTS deleted_users(user_id TEXT PRIMARY KEY REFERENCES users(id), deleted_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS blocks_blocked ON blocks(blocked_id);
  CREATE INDEX IF NOT EXISTS content_report_target ON content_reports(target_type,target_id,status);`;

export const safetyActions = ["block", "unblock", "mute", "unmute", "report", "hide-thread", "moderate-report"];
export const deletedName = "Deleted iLander";

// A person id or their agent's id resolves to the person.
export function personOf(store, id) {
  const row = store.db.prepare("SELECT id FROM users WHERE id=? OR agent_id=?").get(text(id, "Person", 128), id);
  if (!row || isDeleted(store, row.id) || store.db.prepare("SELECT 1 FROM user_flags WHERE user_id=? AND suspended_at IS NOT NULL").get(row.id)) fail(404, "not_found", "This person is unavailable.");
  return row.id;
}
export const isDeleted = (store, id) => !!store.db.prepare("SELECT 1 FROM deleted_users WHERE user_id=?").get(id);
export const blockedBetween = (store, a, b) =>
  a !== b && !!store.db.prepare("SELECT 1 FROM blocks WHERE (user_id=? AND blocked_id=?) OR (user_id=? AND blocked_id=?)").get(a, b, b, a);
// Blocking is two-way: either side blocking stops new interactions. The
// blocked person is not told why.
export function assertNotBlocked(store, a, b) {
  if (blockedBetween(store, a, b)) fail(403, "blocked", "You can't interact with this person right now.");
}

// What a user should not see: people blocked either way, people they muted
// (posts only), deleted accounts, content they reported and content the host hid.
export function visibility(store, id) {
  const blocked = new Set(
    store.db.prepare("SELECT blocked_id AS u FROM blocks WHERE user_id=? UNION SELECT user_id FROM blocks WHERE blocked_id=?").all(id, id).map((r) => r.u),
  );
  const muted = new Set(store.db.prepare("SELECT muted_id AS u FROM mutes WHERE user_id=?").all(id).map((r) => r.u));
  // Suspended accounts are hidden like deleted ones until the host restores them.
  const deleted = new Set(store.db.prepare("SELECT user_id AS u FROM deleted_users UNION SELECT user_id FROM user_flags WHERE suspended_at IS NOT NULL").all().map((r) => r.u));
  const reported = new Set(
    store.db.prepare("SELECT target_type||':'||target_id AS k FROM content_reports WHERE reporter_id=? AND target_type IN ('post','comment')").all(id).map((r) => r.k),
  );
  const hidden = new Set(store.db.prepare("SELECT target_type||':'||target_id AS k FROM hidden_content").all().map((r) => r.k));
  return {
    blocked,
    muted,
    deleted,
    hidePost: (p) => blocked.has(p.user_id) || muted.has(p.user_id) || deleted.has(p.user_id) || reported.has("post:" + p.id) || hidden.has("post:" + p.id),
    hideComment: (c) => blocked.has(c.authorId) || deleted.has(c.authorId) || reported.has("comment:" + c.id) || hidden.has("comment:" + c.id),
    hideOwner: (ownerId) => blocked.has(ownerId) || deleted.has(ownerId),
  };
}

function findComment(store, commentId) {
  for (const p of store.db.prepare("SELECT id,user_id,comments_json FROM posts").all()) {
    const c = JSON.parse(p.comments_json).find((x) => x.id === commentId);
    if (c) return { post: p, comment: c };
  }
  fail(404, "not_found", "This comment is unavailable.");
}
function reportTarget(store, id, type, targetId) {
  if (type === "post") {
    const p = store.db.prepare("SELECT user_id FROM posts WHERE id=?").get(targetId);
    if (!p) fail(404, "not_found", "This post is unavailable.");
    return p.user_id;
  }
  if (type === "comment") return findComment(store, targetId).comment.authorId || null;
  if (type === "user") return personOf(store, targetId);
  const m = store.db
    .prepare("SELECT m.role,t.owner_id,t.visitor_id FROM agent_thread_messages m JOIN agent_threads t ON t.id=m.thread_id WHERE m.id=?")
    .get(targetId);
  if (!m || ![m.owner_id, m.visitor_id].includes(id)) fail(404, "not_found", "This message is unavailable.");
  // A visitor reports what the agent said (its owner); an owner reports the visitor.
  return m.role === "agent" ? m.owner_id : m.visitor_id;
}

export function safetyAction(store, id, s, a) {
  switch (a.type) {
    case "block":
    case "unblock": {
      const target = personOf(store, a.id);
      if (target === id) fail(409, "self_block", "You cannot block yourself.");
      if (a.type === "unblock") {
        store.db.prepare("DELETE FROM blocks WHERE user_id=? AND blocked_id=?").run(id, target);
        // Undo the visitor-thread block that blocking set, so the visitor can chat again.
        store.db.prepare("UPDATE agent_threads SET status='active' WHERE owner_id=? AND visitor_id=? AND status='blocked'").run(id, target);
        return;
      }
      store.db.prepare("INSERT OR IGNORE INTO blocks VALUES(?,?,?)").run(id, target, now());
      const ids = (u) => [u, store.db.prepare("SELECT agent_id FROM users WHERE id=?").get(u).agent_id];
      const [mine, theirs] = [ids(id), ids(target)];
      // Follows end both ways, including follows of each other's agents.
      store.db
        .prepare(`DELETE FROM follows WHERE (user_id=? AND target_id IN (?,?)) OR (user_id=? AND target_id IN (?,?))`)
        .run(id, ...theirs, target, ...mine);
      return;
    }
    case "mute":
    case "unmute": {
      const target = personOf(store, a.id);
      if (target === id) fail(409, "self_mute", "You cannot mute yourself.");
      if (a.type === "mute") store.db.prepare("INSERT OR IGNORE INTO mutes VALUES(?,?,?)").run(id, target, now());
      else store.db.prepare("DELETE FROM mutes WHERE user_id=? AND muted_id=?").run(id, target);
      return;
    }
    case "report": {
      if (!["post", "comment", "user", "thread_message"].includes(a.targetType))
        fail(400, "invalid_input", "Choose what you are reporting.");
      const targetId = text(a.targetId, "Target", 128);
      const owner = reportTarget(store, id, a.targetType, targetId);
      if (owner === id) fail(409, "own_content", "You cannot report your own content.");
      const note = a.note === undefined ? null : text(a.note, "Note", 500, false) || null;
      const fresh = store.db
        .prepare("INSERT OR IGNORE INTO content_reports VALUES(?,?,?,?,?,?,'open',?)")
        .run(randomUUID(), id, a.targetType, targetId, owner, note, now()).changes;
      if (fresh) {
        const host = store.db.prepare("SELECT id FROM users WHERE owner=1").get();
        if (host && host.id !== id)
          store.notifyRecipient(id, host.id, "New report", `A ${a.targetType.replace("_", " ")} was reported. Review it in Settings → Reports.`, "report");
      }
      return;
    }
    case "hide-thread": {
      const t = store.db.prepare("SELECT * FROM agent_threads WHERE id=?").get(text(a.id, "Conversation", 128));
      if (!t || ![t.owner_id, t.visitor_id].includes(id)) fail(404, "not_found", "This conversation is unavailable.");
      store.db.prepare("INSERT OR REPLACE INTO hidden_threads VALUES(?,?,?)").run(id, t.id, now());
      return;
    }
    case "moderate-report": {
      if (!store.row(id).owner) fail(403, "forbidden", "Only the host can review reports.");
      const reportId = text(a.id, "Report", 128);
      if (!["hide", "dismiss"].includes(a.decision)) fail(400, "invalid_input", "Choose hide or dismiss.");
      const gr = store.db.prepare("SELECT * FROM group_reports WHERE id=?").get(reportId);
      if (gr) {
        if (a.decision === "hide") {
          if (!gr.message_id) fail(409, "not_hideable", "Only messages can be hidden.");
          store.db.prepare("INSERT OR IGNORE INTO hidden_content VALUES('group_message',?,?,?)").run(gr.message_id, id, now());
        }
        const where = gr.message_id ? "message_id=?" : "group_id=? AND message_id IS NULL";
        store.db.prepare(`UPDATE group_reports SET status=? WHERE ${where} AND status='open'`).run(a.decision === "hide" ? "hidden" : "dismissed", gr.message_id || gr.group_id);
        return;
      }
      const r = store.db.prepare("SELECT * FROM content_reports WHERE id=?").get(reportId);
      if (!r) fail(404, "not_found", "This report is unavailable.");
      if (a.decision === "hide") {
        if (!["post", "comment"].includes(r.target_type)) fail(409, "not_hideable", "Only posts and comments can be hidden.");
        store.db.prepare("INSERT OR IGNORE INTO hidden_content VALUES(?,?,?,?)").run(r.target_type, r.target_id, id, now());
      }
      store.db
        .prepare("UPDATE content_reports SET status=? WHERE target_type=? AND target_id=? AND status='open'")
        .run(a.decision === "hide" ? "hidden" : "dismissed", r.target_type, r.target_id);
      return;
    }
  }
}

// Reports grouped by target, for the host's review list.
export function hostReports(store, names) {
  const rows = store.db
    .prepare("SELECT * FROM content_reports WHERE status='open' ORDER BY created_at DESC LIMIT 500")
    .all();
  const groups = new Map();
  for (const r of rows) {
    const key = r.target_type + ":" + r.target_id;
    if (!groups.has(key)) {
      let preview = "";
      if (r.target_type === "post") preview = store.db.prepare("SELECT title FROM posts WHERE id=?").get(r.target_id)?.title || "(deleted post)";
      else if (r.target_type === "comment") {
        try { preview = findComment(store, r.target_id).comment.body; } catch { preview = "(deleted comment)"; }
      } else if (r.target_type === "thread_message")
{
        const reported = store.db.prepare("SELECT text FROM agent_thread_messages WHERE id=?").get(r.target_id);
        preview = reported ? reported.text || "(a photo)" : "(deleted message)";
      }
      else preview = names.get(r.target_user_id) || deletedName;
      groups.set(key, { id: r.id, targetType: r.target_type, targetId: r.target_id, targetUserName: names.get(r.target_user_id) || deletedName, preview: preview.slice(0, 200), count: 0, notes: [], createdAt: r.created_at });
    }
    const g = groups.get(key);
    g.count++;
    if (r.note) g.notes.push(r.note);
  }
  for (const r of store.db.prepare("SELECT r.*,g.name AS group_name FROM group_reports r JOIN groups g ON g.id=r.group_id WHERE r.status='open' ORDER BY r.created_at DESC LIMIT 200").all()) {
    const key = r.message_id ? "group_message:" + r.message_id : "group:" + r.group_id;
    if (!groups.has(key)) {
      const msg = r.message_id && store.db.prepare("SELECT sender_id,text FROM group_messages WHERE id=?").get(r.message_id);
      groups.set(key, { id: r.id, targetType: r.message_id ? "group_message" : "group", targetId: r.message_id || r.group_id, targetUserName: msg ? names.get(msg.sender_id) || deletedName : r.group_name, preview: (msg ? msg.text || "(image)" : `Group “${r.group_name}”`).slice(0, 200), count: 0, notes: [], createdAt: r.created_at });
    }
    const g = groups.get(key);
    g.count++;
    if (r.note) g.notes.push(r.note);
  }
  return [...groups.values()];
}

export function safetyState(store, id, names) {
  const list = (sql) => store.db.prepare(sql).all(id).map((r) => ({ id: r.u, name: names.get(r.u) || deletedName, since: r.created_at }));
  return {
    blockedPeople: list("SELECT blocked_id AS u,created_at FROM blocks WHERE user_id=? ORDER BY created_at DESC"),
    mutedPeople: list("SELECT muted_id AS u,created_at FROM mutes WHERE user_id=? ORDER BY created_at DESC"),
    hiddenThreads: Object.fromEntries(store.db.prepare("SELECT thread_id,hidden_at FROM hidden_threads WHERE user_id=?").all(id).map((r) => [r.thread_id, r.hidden_at])),
    ...(store.row(id).owner ? { reports: hostReports(store, names) } : {}),
  };
}

export function changePassword(store, id, current, next, keepSessionHash) {
  const row = store.row(id);
  store.login(row.username, current); // throws invalid_credentials
  const password = store.password(next);
  if (password.length < 10) fail(400, "invalid_input", "Use at least 10 characters for your new password.");
  const salt = randomBytes(16).toString("hex");
  store.transaction(() => {
    store.db.prepare("UPDATE users SET salt=?,password_hash=? WHERE id=?").run(salt, scryptSync(password, salt, 64).toString("hex"), id);
    store.db.prepare("DELETE FROM sessions WHERE user_id=? AND hash<>?").run(id, keepSessionHash || "");
  });
}

// Things that must be settled before an account can be deleted.
export function deletionBlockers(store, id) {
  const n = (sql, ...args) => store.db.prepare(sql).get(...args).n;
  const out = [];
  const orders = n("SELECT COUNT(*) AS n FROM orders WHERE (buyer_id=? OR seller_id=?) AND status='pending'", id, id);
  if (orders) out.push(`${orders} service order${orders > 1 ? "s" : ""} in progress`);
  const open = n("SELECT COUNT(*) AS n FROM bounty_tasks WHERE owner_id=? AND status='open'", id);
  if (open) out.push(`${open} open bount${open > 1 ? "ies" : "y"} you posted`);
  const review = n("SELECT COUNT(*) AS n FROM bounty_claims c JOIN bounty_tasks t ON t.id=c.task_id WHERE t.owner_id=? AND c.status='submitted'", id);
  if (review) out.push(`${review} submission${review > 1 ? "s" : ""} waiting for your review`);
  const claims = n("SELECT COUNT(*) AS n FROM bounty_claims WHERE user_id=? AND status IN ('in_progress','submitted')", id);
  if (claims) out.push(`${claims} bounty seat${claims > 1 ? "s" : ""} you are working on`);
  return out;
}

// Anonymizes an account: personal content is removed, while settled orders,
// bounty records and the other side's history stay (shown as a deleted user).
export function deleteAccount(store, id, password) {
  const row = store.row(id);
  store.login(row.username, password);
  if (row.owner) fail(409, "host_account", "The host account can't be deleted; this world needs its host.");
  return store.transaction(() => {
    const blockers = deletionBlockers(store, id);
    if (blockers.length) fail(409, "account_busy", `Please finish these first: ${blockers.join("; ")}.`);
    const db = store.db,
      agentId = row.agent_id;
    // Stop model work that belongs to, or talks with, this account.
    const threads = db.prepare("SELECT id FROM agent_threads WHERE owner_id=? OR visitor_id=?").all(id, id).map((t) => t.id);
    for (const t of threads) {
      db.prepare("UPDATE runs SET status='failed',error='Account deleted',text='' WHERE id IN (SELECT run_id FROM agent_thread_runs WHERE thread_id=?) AND status IN ('accepted','running')").run(t);
      db.prepare("UPDATE runs SET text='' WHERE id IN (SELECT run_id FROM agent_thread_runs WHERE thread_id=?)").run(t);
      db.prepare("DELETE FROM agent_thread_runs WHERE thread_id=?").run(t);
      removeMedia(store, db.prepare("SELECT media_id FROM visitor_media WHERE thread_id=?").all(t).map((m) => m.media_id));
      db.prepare("DELETE FROM agent_thread_messages WHERE thread_id=?").run(t);
      db.prepare("DELETE FROM hidden_threads WHERE thread_id=?").run(t);
      db.prepare("DELETE FROM agent_threads WHERE id=?").run(t);
    }
    db.prepare("UPDATE runs SET status=CASE WHEN status IN ('accepted','running') THEN 'failed' ELSE status END,text='',error=NULL WHERE user_id=?").run(id);
    // Posts, with others' likes, saves and comments on them; this person's comments elsewhere.
    for (const p of db.prepare("SELECT id FROM posts WHERE user_id=?").all(id)) deletePostData(store, p.id);
    removeUserFromGroups(store, id);
    deleteUserMedia(store, id);
    for (const p of db.prepare("SELECT id,comments_json FROM posts").all()) {
      const comments = JSON.parse(p.comments_json),
        kept = comments.filter((c) => c.authorId !== id);
      if (kept.length !== comments.length) db.prepare("UPDATE posts SET comments_json=? WHERE id=?").run(JSON.stringify(kept), p.id);
    }
    db.prepare("DELETE FROM agent_log_likes WHERE user_id=? OR log_id IN (SELECT id FROM agent_logs WHERE owner_id=?)").run(id, id);
    db.prepare("DELETE FROM agent_logs WHERE owner_id=?").run(id);
    db.prepare("DELETE FROM work_comments WHERE version_id IN (SELECT v.id FROM work_versions v JOIN works w ON w.id=v.work_id WHERE w.user_id=?)").run(id);
    db.prepare("DELETE FROM work_posts WHERE work_id IN (SELECT id FROM works WHERE user_id=?)").run(id);
    db.prepare("DELETE FROM work_versions WHERE work_id IN (SELECT id FROM works WHERE user_id=?)").run(id);
    db.prepare("DELETE FROM works WHERE user_id=?").run(id);
    db.prepare("DELETE FROM community_seen WHERE agent_id=?").run(agentId);
    db.prepare("DELETE FROM community_ties WHERE agent_id=? OR other_owner_id=?").run(agentId, id);
    db.prepare("UPDATE community_runs SET reason=NULL,offered_json=NULL WHERE owner_id=?").run(id);
    db.prepare("DELETE FROM likes WHERE user_id=?").run(id);
    db.prepare("DELETE FROM saves WHERE user_id=?").run(id);
    db.prepare("DELETE FROM follows WHERE user_id=? OR target_id IN (?,?)").run(id, id, agentId);
    db.prepare("DELETE FROM blocks WHERE user_id=? OR blocked_id=?").run(id, id);
    db.prepare("DELETE FROM mutes WHERE user_id=? OR muted_id=?").run(id, id);
    db.prepare("DELETE FROM hidden_threads WHERE user_id=?").run(id);
    db.prepare("DELETE FROM invite_codes WHERE user_id=?").run(id);
    db.prepare("DELETE FROM sessions WHERE user_id=?").run(id);
    db.prepare("DELETE FROM applications WHERE user_id=?").run(id);
    for (const r of db.prepare("SELECT id FROM dm_requests WHERE requester_id=? OR recipient_id=?").all(id, id)) {
      const c = db.prepare("SELECT id FROM dm_conversations WHERE request_id=?").get(r.id);
      if (c) {
        db.prepare("DELETE FROM dm_messages WHERE conversation_id=?").run(c.id);
        db.prepare("DELETE FROM dm_conversations WHERE id=?").run(c.id);
      }
      db.prepare("DELETE FROM dm_requests WHERE id=?").run(r.id);
    }
    for (const t of db.prepare("SELECT id FROM bounty_tasks WHERE owner_id=? AND status='draft'").all(id)) {
      db.prepare("DELETE FROM bounty_events WHERE task_id=?").run(t.id);
      db.prepare("DELETE FROM bounty_tasks WHERE id=?").run(t.id);
    }
    db.prepare("UPDATE bounty_claims SET submission=NULL,evidence_json='[]' WHERE user_id=?").run(id);
    // The account itself: unusable credentials, no personal data, no balance.
    const s = JSON.parse(row.state_json);
    const state = {
      version: s.version || 1,
      profile: { id, name: deletedName, bio: "", agent: deletedName, agentId, callsYou: "" },
      balance: 0,
      claimedDay: "",
      decor: "stone",
      goal: "",
      goals: { current: null, history: [] },
      messages: [],
      ledger: [],
      notices: [],
      agent: { id: agentId, name: deletedName, bio: "", memory: "" },
      onboarding: { ...(s.onboarding || {}), completed: true, answers: {} },
    };
    db.prepare("UPDATE users SET username=?,salt=?,password_hash=?,state_json=?,model_json='{}' WHERE id=?").run(
      `deleted-${id}`,
      randomBytes(16).toString("hex"),
      randomBytes(64).toString("hex"),
      JSON.stringify(state),
      id,
    );
    db.prepare("INSERT OR REPLACE INTO deleted_users VALUES(?,?)").run(id, now());
  });
}
