// Multi-seat bounties (reconstruction/BOUNTY-DESIGN.md). The original's
// client shows drafts, seats, a per-seat reward, deadlines, claims with
// evidence and confirm/decline/appeal; the server rules below are our own.
import { randomUUID } from "node:crypto";
import { fail, now, text, integer, categories } from "./store.mjs";
import { assertNotBlocked } from "./safety.mjs";

const day = 86400000;
export const autoConfirmDays = 7,
  maxRevisions = 3,
  maxSeats = 20,
  maxDays = 30;
const active = "('in_progress','submitted','completed')";

export const bountySchema = `
  CREATE TABLE IF NOT EXISTS bounty_tasks(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL, brief TEXT NOT NULL, category TEXT NOT NULL, reward_per_seat INTEGER NOT NULL CHECK(reward_per_seat>0), seats INTEGER NOT NULL CHECK(seats BETWEEN 1 AND ${maxSeats}), duration_days INTEGER NOT NULL CHECK(duration_days BETWEEN 1 AND ${maxDays}), deadline TEXT, status TEXT NOT NULL CHECK(status IN ('draft','open','closed','expired')), escrow INTEGER NOT NULL DEFAULT 0 CHECK(escrow>=0), close_reason TEXT, created_at TEXT NOT NULL, published_at TEXT, closed_at TEXT);
  CREATE TABLE IF NOT EXISTS bounty_claims(id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES bounty_tasks(id), user_id TEXT NOT NULL REFERENCES users(id), status TEXT NOT NULL CHECK(status IN ('in_progress','submitted','completed','declined','abandoned','failed')), submission TEXT, evidence_json TEXT NOT NULL DEFAULT '[]', revisions INTEGER NOT NULL DEFAULT 0, decline_reason TEXT, auto_confirmed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, submitted_at TEXT, decided_at TEXT, UNIQUE(task_id,user_id));
  CREATE TABLE IF NOT EXISTS bounty_events(id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES bounty_tasks(id), claim_id TEXT, actor_id TEXT, type TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS bounty_task_status ON bounty_tasks(status,deadline);
  CREATE INDEX IF NOT EXISTS bounty_claim_task ON bounty_claims(task_id,status);
  CREATE INDEX IF NOT EXISTS bounty_claim_user ON bounty_claims(user_id,status);`;

export const bountyActions = [
  "bounty-draft",
  "bounty-update",
  "bounty-delete",
  "bounty-publish",
  "bounty-close",
  "bounty-claim",
  "bounty-submit",
  "bounty-drop",
  "bounty-confirm",
  "bounty-decline",
  "bounty-appeal",
];

function fields(a) {
  if (!categories.includes(a.category))
    fail(400, "invalid_input", "Choose an available category.");
  return {
    title: text(a.title, "Bounty title", 120),
    brief: text(a.brief, "Task brief", 4000),
    category: a.category,
    reward: integer(a.rewardPerSeat, "Reward per seat", 1, 1000000),
    seats: integer(a.seats, "Seats", 1, maxSeats),
    days: integer(a.durationDays, "Duration in days", 1, maxDays),
  };
}
function evidence(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 5)
    fail(400, "invalid_input", "Add up to 5 pieces of evidence.");
  return value.map((v) => text(v, "Evidence", 500)).filter(Boolean);
}
const ended = (t, at = Date.now()) => t.status !== "open" || Date.parse(t.deadline) <= at;

// Applies fn to a user's private state. The acting user's state is saved by
// Store.action itself, so it is changed in place.
function touch(store, actor, userId, fn) {
  if (actor && userId === actor.id) return fn(actor.state);
  const st = store.privateState(userId);
  fn(st);
  store.save(userId, st);
}
function event(store, taskId, claimId, actorId, type, note = null) {
  store.db
    .prepare("INSERT INTO bounty_events VALUES(?,?,?,?,?,?,?)")
    .run(randomUUID(), taskId, claimId, actorId, type, note, now());
}
function task(store, id) {
  const t = store.db.prepare("SELECT * FROM bounty_tasks WHERE id=?").get(text(id, "Bounty ID", 128));
  if (!t) fail(404, "not_found", "This bounty is unavailable.");
  return t;
}
function claim(store, id) {
  const c = store.db.prepare("SELECT * FROM bounty_claims WHERE id=?").get(text(id, "Claim ID", 128));
  if (!c) fail(404, "not_found", "This sign-up is unavailable.");
  return { c, t: store.db.prepare("SELECT * FROM bounty_tasks WHERE id=?").get(c.task_id) };
}
const ownerOnly = (t, id) => t.owner_id === id || fail(403, "forbidden", "Only the person who posted this bounty can do that.");
const draftOnly = (t) => t.status === "draft" || fail(409, "not_draft", "Only drafts can be changed.");
const notify = (store, actor, userId, title, body) =>
  touch(store, actor, userId, (st) => store.notice(st, title, body, "bounty"));

// Pays one seat from escrow to the claimer.
function pay(store, actor, t, c, auto = false) {
  if (t.escrow < t.reward_per_seat) fail(500, "escrow_mismatch", "This bounty's escrow is inconsistent.");
  store.db.prepare("UPDATE bounty_tasks SET escrow=escrow-? WHERE id=?").run(t.reward_per_seat, t.id);
  t.escrow -= t.reward_per_seat;
  store.db
    .prepare("UPDATE bounty_claims SET status='completed',decided_at=?,auto_confirmed=? WHERE id=?")
    .run(now(), auto ? 1 : 0, c.id);
  touch(store, actor, c.user_id, (st) => {
    store.credit(st, t.reward_per_seat, `Bounty reward: ${t.title}`, "bounty_income");
    store.notice(st, auto ? "Bounty reward released" : "Your work was accepted",
      `${t.reward_per_seat} credits for “${t.title}”${auto ? `, confirmed automatically after ${autoConfirmDays} days` : ""}.`, "bounty");
  });
  event(store, t.id, c.id, auto ? null : t.owner_id, auto ? "auto_confirm" : "confirm");
}
// Returns credits held for one seat to the poster (after the bounty ended).
function refund(store, actor, t, amount, label) {
  if (!amount) return;
  store.db.prepare("UPDATE bounty_tasks SET escrow=escrow-? WHERE id=?").run(amount, t.id);
  t.escrow -= amount;
  touch(store, actor, t.owner_id, (st) => store.credit(st, amount, label, "bounty_refund"));
}
// Ends an open bounty: unfinished sign-ups fail, unused seats are refunded,
// seats awaiting review stay in escrow until they are decided.
function finish(store, actor, t, status, reason = null) {
  const at = now();
  for (const c of store.db.prepare("SELECT * FROM bounty_claims WHERE task_id=? AND status='in_progress'").all(t.id)) {
    store.db.prepare("UPDATE bounty_claims SET status='failed',decided_at=? WHERE id=?").run(at, c.id);
    notify(store, actor, c.user_id, "Bounty ended", `“${t.title}” ${status === "closed" ? "was closed" : "reached its deadline"} before your work was submitted.`);
  }
  store.db.prepare("UPDATE bounty_tasks SET status=?,close_reason=?,closed_at=? WHERE id=?").run(status, reason, at, t.id);
  t.status = status;
  const waiting = store.db.prepare("SELECT COUNT(*) AS n FROM bounty_claims WHERE task_id=? AND status='submitted'").get(t.id).n;
  refund(store, actor, t, t.escrow - waiting * t.reward_per_seat, `Bounty refund: ${t.title}`);
  event(store, t.id, null, actor?.id ?? null, status, reason);
  touch(store, actor, t.owner_id, (st) =>
    store.notice(st, status === "closed" ? "Bounty closed" : "Bounty ended",
      `“${t.title}”${waiting ? `: ${waiting} submission${waiting > 1 ? "s" : ""} still await your review` : ""}. Unused credits were returned to your wallet.`, "bounty"));
}

export function bountyAction(store, id, s, a) {
  const actor = { id, state: s };
  switch (a.type) {
    case "bounty-draft": {
      const f = fields(a),
        taskId = randomUUID();
      store.db
        .prepare("INSERT INTO bounty_tasks(id,owner_id,title,brief,category,reward_per_seat,seats,duration_days,status,created_at) VALUES(?,?,?,?,?,?,?,?,'draft',?)")
        .run(taskId, id, f.title, f.brief, f.category, f.reward, f.seats, f.days, now());
      if (a.publish === true) bountyAction(store, id, s, { type: "bounty-publish", id: taskId });
      return taskId;
    }
    case "bounty-update": {
      const t = task(store, a.id);
      ownerOnly(t, id);
      draftOnly(t);
      const f = fields(a);
      store.db
        .prepare("UPDATE bounty_tasks SET title=?,brief=?,category=?,reward_per_seat=?,seats=?,duration_days=? WHERE id=?")
        .run(f.title, f.brief, f.category, f.reward, f.seats, f.days, t.id);
      return t.id;
    }
    case "bounty-delete": {
      const t = task(store, a.id);
      ownerOnly(t, id);
      draftOnly(t);
      store.db.prepare("DELETE FROM bounty_events WHERE task_id=?").run(t.id);
      store.db.prepare("DELETE FROM bounty_tasks WHERE id=?").run(t.id);
      return t.id;
    }
    case "bounty-publish": {
      const t = task(store, a.id);
      ownerOnly(t, id);
      draftOnly(t);
      const total = t.reward_per_seat * t.seats;
      store.credit(s, -total, `Bounty escrow: ${t.title}`, "bounty_escrow");
      const at = Date.now();
      store.db
        .prepare("UPDATE bounty_tasks SET status='open',escrow=?,deadline=?,published_at=? WHERE id=?")
        .run(total, new Date(at + t.duration_days * day).toISOString(), new Date(at).toISOString(), t.id);
      event(store, t.id, null, id, "publish");
      store.notice(s, "Bounty published", `${total} credits are held for “${t.title}” until each seat is decided or the bounty ends.`, "bounty");
      return t.id;
    }
    case "bounty-close": {
      const t = task(store, a.id);
      ownerOnly(t, id);
      if (t.status !== "open") fail(409, "bounty_ended", "This bounty is no longer open.");
      finish(store, actor, t, "closed", a.reason === undefined ? null : text(a.reason, "Reason", 500, false) || null);
      return t.id;
    }
    case "bounty-claim": {
      const t = task(store, a.id);
      if (t.owner_id === id) fail(409, "own_bounty", "You cannot sign up for your own bounty.");
      assertNotBlocked(store, id, t.owner_id);
      if (ended(t)) fail(409, "bounty_ended", "This bounty is no longer open.");
      if (store.db.prepare("SELECT 1 FROM bounty_claims WHERE task_id=? AND user_id=?").get(t.id, id))
        fail(409, "already_claimed", "You have already signed up for this bounty.");
      if (store.db.prepare(`SELECT COUNT(*) AS n FROM bounty_claims WHERE task_id=? AND status IN ${active}`).get(t.id).n >= t.seats)
        fail(409, "bounty_full", "All seats are taken.");
      const claimId = randomUUID();
      store.db
        .prepare("INSERT INTO bounty_claims(id,task_id,user_id,status,created_at) VALUES(?,?,?,'in_progress',?)")
        .run(claimId, t.id, id, now());
      event(store, t.id, claimId, id, "claim");
      notify(store, actor, t.owner_id, "New bounty sign-up", `${s.profile.name} signed up for “${t.title}”.`);
      return claimId;
    }
    case "bounty-submit": {
      const { c, t } = claim(store, a.claimId);
      if (c.user_id !== id) fail(403, "forbidden", "This is not your sign-up.");
      if (c.status !== "in_progress") fail(409, "claim_settled", "This sign-up cannot be submitted now.");
      if (ended(t)) fail(409, "bounty_ended", "This bounty is no longer open.");
      const submission = text(a.submission, "Your work", 8000);
      store.db
        .prepare("UPDATE bounty_claims SET status='submitted',submission=?,evidence_json=?,submitted_at=? WHERE id=?")
        .run(submission, JSON.stringify(evidence(a.evidence)), now(), c.id);
      event(store, t.id, c.id, id, "submit");
      notify(store, actor, t.owner_id, "Work submitted", `${s.profile.name} submitted work for “${t.title}”. Review it within ${autoConfirmDays} days, or it is accepted automatically.`);
      return c.id;
    }
    case "bounty-drop": {
      const { c, t } = claim(store, a.claimId);
      if (c.user_id !== id) fail(403, "forbidden", "This is not your sign-up.");
      if (c.status !== "in_progress") fail(409, "claim_settled", "Only work in progress can be dropped.");
      const reason = a.reason === undefined ? null : text(a.reason, "Reason", 500, false) || null;
      store.db.prepare("UPDATE bounty_claims SET status='abandoned',decided_at=? WHERE id=?").run(now(), c.id);
      event(store, t.id, c.id, id, "drop", reason);
      notify(store, actor, t.owner_id, "A seat opened up", `${s.profile.name} stepped back from “${t.title}”${reason ? `: ${reason}` : "."}`);
      return c.id;
    }
    case "bounty-confirm": {
      const { c, t } = claim(store, a.claimId);
      ownerOnly(t, id);
      if (c.status !== "submitted") fail(409, "claim_settled", "Only submitted work can be accepted.");
      pay(store, actor, t, c);
      return c.id;
    }
    case "bounty-decline": {
      const { c, t } = claim(store, a.claimId);
      ownerOnly(t, id);
      if (c.status !== "submitted") fail(409, "claim_settled", "Only submitted work can be declined.");
      if (!["revise", "final"].includes(a.intent)) fail(400, "invalid_input", "Choose whether to ask for changes or decline.");
      const reason = text(a.reason, "Reason", 1000);
      if (a.intent === "revise") {
        if (ended(t)) fail(409, "bounty_ended", "This bounty has ended, so changes can no longer be requested.");
        if (c.revisions >= maxRevisions) fail(409, "revision_limit", `Changes were already requested ${maxRevisions} times. Accept or decline the work.`);
        store.db
          .prepare("UPDATE bounty_claims SET status='in_progress',revisions=revisions+1,decline_reason=?,submitted_at=NULL WHERE id=?")
          .run(reason, c.id);
        event(store, t.id, c.id, id, "revise", reason);
        notify(store, actor, c.user_id, "Changes requested", `“${t.title}”: ${reason}`);
      } else {
        store.db.prepare("UPDATE bounty_claims SET status='declined',decline_reason=?,decided_at=? WHERE id=?").run(reason, now(), c.id);
        event(store, t.id, c.id, id, "decline", reason);
        if (t.status !== "open") refund(store, actor, t, t.reward_per_seat, `Bounty refund: ${t.title}`);
        notify(store, actor, c.user_id, "Work declined", `“${t.title}”: ${reason}`);
      }
      return c.id;
    }
    case "bounty-appeal": {
      const { c, t } = claim(store, a.claimId);
      if (![c.user_id, t.owner_id].includes(id)) fail(403, "forbidden", "Only the two people involved can appeal.");
      if (!["completed", "declined"].includes(c.status)) fail(409, "claim_open", "Appeals are for decided work.");
      if (store.db.prepare("SELECT 1 FROM bounty_events WHERE claim_id=? AND actor_id=? AND type='appeal'").get(c.id, id))
        fail(409, "already_appealed", "You have already appealed this decision.");
      const reason = text(a.reason, "Reason", 1000),
        other = id === c.user_id ? t.owner_id : c.user_id;
      store.db
        .prepare("INSERT INTO reports VALUES(?,?,?,?,?,?)")
        .run(randomUUID(), id, other, null, `Bounty appeal (${c.id}): ${reason}`, now());
      event(store, t.id, c.id, id, "appeal", reason);
      store.notice(s, "Appeal recorded", `Your appeal about “${t.title}” was saved for the host to review. Credits are not changed by an appeal.`, "bounty");
      return c.id;
    }
  }
}

// Expires overdue bounties and accepts work left unreviewed for 7 days.
// Returns true when anything changed.
export function settleBounties(store, at = Date.now()) {
  let changed = false;
  for (const t of store.db.prepare("SELECT * FROM bounty_tasks WHERE status='open' AND deadline<=?").all(new Date(at).toISOString())) {
    finish(store, null, t, "expired");
    changed = true;
  }
  const due = store.db
    .prepare("SELECT * FROM bounty_claims WHERE status='submitted' AND submitted_at<=?")
    .all(new Date(at - autoConfirmDays * day).toISOString());
  for (const c of due) {
    const t = store.db.prepare("SELECT * FROM bounty_tasks WHERE id=?").get(c.task_id);
    pay(store, null, t, c, true);
    notify(store, null, t.owner_id, "Work accepted automatically", `A submission for “${t.title}” was not reviewed within ${autoConfirmDays} days, so its reward was released.`);
    changed = true;
  }
  return changed;
}

export function bountyState(store, id, names) {
  const name = (uid) => names.get(uid) || "iLander";
  const tasks = store.db
    .prepare(`SELECT t.*,(SELECT COUNT(*) FROM bounty_claims c WHERE c.task_id=t.id AND c.status IN ${active}) AS taken,(SELECT COUNT(*) FROM bounty_claims c WHERE c.task_id=t.id) AS signups FROM bounty_tasks t WHERE t.status<>'draft' OR t.owner_id=? ORDER BY COALESCE(t.published_at,t.created_at) DESC LIMIT 500`)
    .all(id);
  const claims = store.db
    .prepare("SELECT c.*,t.owner_id FROM bounty_claims c JOIN bounty_tasks t ON t.id=c.task_id WHERE c.user_id=? OR t.owner_id=? ORDER BY c.created_at DESC")
    .all(id, id);
  return {
    bountyTasks: tasks.map((t) => ({
      id: t.id,
      title: t.title,
      brief: t.brief,
      category: t.category,
      rewardPerSeat: t.reward_per_seat,
      seats: t.seats,
      taken: t.taken,
      signups: t.signups,
      durationDays: t.duration_days,
      deadline: t.deadline,
      status: t.status,
      ownerId: t.owner_id,
      ownerName: name(t.owner_id),
      mine: t.owner_id === id,
      escrow: t.owner_id === id ? t.escrow : undefined,
      closeReason: t.close_reason,
      createdAt: t.created_at,
      publishedAt: t.published_at,
    })),
    bountyClaims: claims.map((c) => ({
      id: c.id,
      taskId: c.task_id,
      userId: c.user_id,
      userName: name(c.user_id),
      mine: c.user_id === id,
      status: c.status,
      submission: c.submission,
      evidence: JSON.parse(c.evidence_json),
      revisions: c.revisions,
      revisionsLeft: maxRevisions - c.revisions,
      declineReason: c.decline_reason,
      autoConfirmed: !!c.auto_confirmed,
      autoConfirmAt: c.status === "submitted" ? new Date(Date.parse(c.submitted_at) + autoConfirmDays * day).toISOString() : null,
      createdAt: c.created_at,
      submittedAt: c.submitted_at,
      decidedAt: c.decided_at,
    })),
  };
}
