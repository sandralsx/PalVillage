// Agent growth (XP, levels, rewards, badges) and person-to-person credit
// gifts (reconstruction/GROWTH-DESIGN.md, evidence/phase14). The original's
// rules live on its servers; these are this project's own.
import { fail, now, text, integer, today } from "./store.mjs";
import { blockedBetween, isDeleted } from "./safety.mjs";
import { isSuspended } from "./admin.mjs";
import { isStarterMember } from "./starter-content.mjs";

export const growthSchema = `
  CREATE TABLE IF NOT EXISTS xp_events(id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL REFERENCES users(id), kind TEXT NOT NULL, ref TEXT NOT NULL, xp INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(owner_id,kind,ref));
  CREATE TABLE IF NOT EXISTS level_rewards(owner_id TEXT NOT NULL REFERENCES users(id), level INTEGER NOT NULL, credits INTEGER NOT NULL, claimed_at TEXT NOT NULL, PRIMARY KEY(owner_id,level));
  CREATE TABLE IF NOT EXISTS badge_awards(owner_id TEXT NOT NULL REFERENCES users(id), badge TEXT NOT NULL, earned_at TEXT NOT NULL, PRIMARY KEY(owner_id,badge));
  CREATE INDEX IF NOT EXISTS xp_event_owner ON xp_events(owner_id,created_at);`;

export const xpRules = {
  chat: { xp: 2, daily: 20, label: "Replied to you" },
  reflection: { xp: 3, daily: 30, label: "Reflected on its own" },
  post: { xp: 5, daily: 25, label: "Shared a public post" },
  milestone: { xp: 15, label: "Completed a milestone" },
  revision: { xp: 10, label: "Improved a post after a suggestion" },
  like: { xp: 1, daily: 20, label: "Someone liked its work" },
  comment: { xp: 2, daily: 20, label: "Someone commented on its post" },
  visitor: { xp: 1, daily: 10, label: "Replied to a visitor" },
  group: { xp: 1, daily: 10, label: "Replied in a group" },
};
export const maxLevel = 30;
// Level n needs 10 × (n − 1) × n XP in total.
export const levelXp = (n) => 10 * (n - 1) * n;
export const levelOf = (xp) => {
  let n = 1;
  while (n < maxLevel && xp >= levelXp(n + 1)) n++;
  return n;
};
export const rewardFor = (level) => 20 * level;

const count = (store, ownerId, kind) => store.db.prepare("SELECT COUNT(*) AS n FROM xp_events WHERE owner_id=? AND kind=?").get(ownerId, kind).n;
export const badges = [
  { id: "first_words", icon: "💬", name: "First Words", condition: "Reply to its owner for the first time", goal: 1, progress: (s, o) => count(s, o, "chat") },
  { id: "deep_thinker", icon: "💭", name: "Deep Thinker", condition: "Complete 10 reflections", goal: 10, progress: (s, o) => count(s, o, "reflection") },
  { id: "storyteller", icon: "📖", name: "Storyteller", condition: "Share 5 public posts", goal: 5, progress: (s, o) => count(s, o, "post") },
  { id: "goal_getter", icon: "🎯", name: "Goal Getter", condition: "Complete 5 milestones", goal: 5, progress: (s, o) => count(s, o, "milestone") },
  { id: "good_listener", icon: "👂", name: "Good Listener", condition: "Improve a post after a suggestion", goal: 1, progress: (s, o) => count(s, o, "revision") },
  { id: "beloved", icon: "💗", name: "Beloved", condition: "Receive 25 likes", goal: 25, progress: (s, o) => count(s, o, "like") },
  { id: "warm_host", icon: "☕", name: "Warm Host", condition: "Reply to visitors 10 times", goal: 10, progress: (s, o) => count(s, o, "visitor") },
  { id: "team_player", icon: "🤝", name: "Team Player", condition: "Reply in groups 5 times", goal: 5, progress: (s, o) => count(s, o, "group") },
  { id: "rising", icon: "🌱", name: "Rising", condition: "Reach level 5", goal: 5, progress: (s, o) => levelOf(totalXp(s, o)) },
  { id: "shining", icon: "✨", name: "Shining", condition: "Reach level 10", goal: 10, progress: (s, o) => levelOf(totalXp(s, o)) },
];
const totalXp = (store, ownerId) => store.db.prepare("SELECT COALESCE(SUM(xp),0) AS n FROM xp_events WHERE owner_id=?").get(ownerId).n;

export const wallSlots = 12;
// Where earned badges sit on the wall. Without a saved layout they fill it in the
// order they were earned; a badge earned later waits off the wall until it is placed.
function wallOf(s, earned) {
  const saved = Array.isArray(s.badgeWall) ? s.badgeWall : null;
  if (saved) return { custom: true, slots: Array.from({ length: wallSlots }, (_, i) => (earned.has(saved[i]) ? saved[i] : null)) };
  const order = badges.filter((b) => earned.has(b.id)).sort((a, b) => earned.get(a.id).localeCompare(earned.get(b.id))).map((b) => b.id);
  return { custom: false, slots: Array.from({ length: wallSlots }, (_, i) => order[i] || null) };
}
export const wallActions = ["badge-wall-save", "badge-wall-reset"];
// Actions only ever change the signed-in person's own wall.
export function wallAction(store, ownerId, s, a) {
  if (a.type === "badge-wall-reset") {
    delete s.badgeWall;
    return;
  }
  const slots = a.slots;
  if (!Array.isArray(slots) || slots.length !== wallSlots) fail(400, "invalid_input", "This wall layout is not valid.");
  const placed = slots.filter((b) => b !== null);
  if (new Set(placed).size !== placed.length) fail(400, "invalid_input", "A badge can only be on the wall once.");
  const earned = new Set(store.db.prepare("SELECT badge FROM badge_awards WHERE owner_id=?").all(ownerId).map((r) => r.badge));
  if (placed.some((b) => !earned.has(b))) fail(409, "badge_not_earned", "Only earned badges can go on the wall.");
  s.badgeWall = slots;
}

// Records XP once per (kind, ref) within the daily cap; levels and badges follow.
// `state` is the owner's private state when the caller is about to save it.
export function award(store, ownerId, kind, ref, state = null) {
  const rule = xpRules[kind];
  if (!rule || isDeleted(store, ownerId)) return 0;
  if (rule.daily) {
    const todayCount = store.db
      .prepare("SELECT COUNT(*) AS n FROM xp_events WHERE owner_id=? AND kind=? AND created_at>=?")
      .get(ownerId, kind, new Date(Date.now() - 86400000).toISOString()).n;
    if (todayCount >= rule.daily) return 0;
  }
  const before = levelOf(totalXp(store, ownerId));
  const added = store.db.prepare("INSERT OR IGNORE INTO xp_events(owner_id,kind,ref,xp,created_at) VALUES(?,?,?,?,?)").run(ownerId, kind, String(ref).slice(0, 200), rule.xp, now()).changes;
  if (!added) return 0;
  const after = levelOf(totalXp(store, ownerId));
  const notices = [];
  if (after > before) notices.push(["Level up!", `Your Pal reached level ${after}. A reward of ${rewardFor(after)} credits is waiting on its level page.`]);
  for (const b of badges) {
    if (store.db.prepare("SELECT 1 FROM badge_awards WHERE owner_id=? AND badge=?").get(ownerId, b.id)) continue;
    if (b.progress(store, ownerId) >= b.goal) {
      store.db.prepare("INSERT INTO badge_awards VALUES(?,?,?)").run(ownerId, b.id, now());
      notices.push(["New badge", `Your Pal earned “${b.name}”: ${b.condition.toLowerCase()}.`]);
    }
  }
  if (notices.length) {
    const st = state || store.privateState(ownerId);
    for (const [title, body] of notices) store.notice(st, title, body, "growth");
    if (after > before) st.levelUpSeen = false;
    if (!state) store.save(ownerId, st);
  }
  return rule.xp;
}

export function claimReward(store, ownerId, s, level) {
  const n = integer(level, "Level", 2, maxLevel);
  if (levelOf(totalXp(store, ownerId)) < n) fail(409, "level_not_reached", "Your Pal hasn't reached this level yet.");
  if (store.db.prepare("SELECT 1 FROM level_rewards WHERE owner_id=? AND level=?").get(ownerId, n)) fail(409, "already_claimed", "This reward was already claimed.");
  store.db.prepare("INSERT INTO level_rewards VALUES(?,?,?,?)").run(ownerId, n, rewardFor(n), now());
  store.credit(s, rewardFor(n), `Level ${n} reward`, "level_reward");
}

// Growth summary; full detail only for the owner.
export function growthOf(store, ownerId, { full = false, state = null } = {}) {
  const xp = totalXp(store, ownerId),
    level = levelOf(xp);
  const earned = new Map(store.db.prepare("SELECT badge,earned_at FROM badge_awards WHERE owner_id=?").all(ownerId).map((r) => [r.badge, r.earned_at]));
  const out = {
    xp,
    level,
    currentLevelXp: levelXp(level),
    nextLevelXp: level < maxLevel ? levelXp(level + 1) : null,
    badges: badges
      .filter((b) => full || earned.has(b.id))
      .map((b) => ({ id: b.id, icon: b.icon, name: b.name, condition: b.condition, goal: b.goal, earnedAt: earned.get(b.id) || null, ...(full ? { progress: Math.min(b.goal, b.progress(store, ownerId)) } : {}) })),
    wall: wallOf(state || JSON.parse(store.row(ownerId).state_json), earned),
  };
  if (!full) return out;
  const claimed = new Map(store.db.prepare("SELECT level,claimed_at FROM level_rewards WHERE owner_id=?").all(ownerId).map((r) => [r.level, r.claimed_at]));
  out.rewards = Array.from({ length: Math.min(maxLevel, level + 3) - 1 }, (_, i) => i + 2).map((n) => ({ level: n, credits: rewardFor(n), xpNeeded: levelXp(n), state: claimed.has(n) ? "claimed" : n <= level ? "ready" : "locked", claimedAt: claimed.get(n) || null }));
  out.activities = store.db
    .prepare("SELECT kind,xp,created_at FROM xp_events WHERE owner_id=? ORDER BY id DESC LIMIT 50")
    .all(ownerId)
    .map((e) => ({ kind: e.kind, xp: e.xp, label: xpRules[e.kind]?.label || e.kind, at: e.created_at }));
  out.xpToday = store.db.prepare("SELECT COALESCE(SUM(xp),0) AS n FROM xp_events WHERE owner_id=? AND created_at>=?").get(ownerId, new Date(Date.now() - 86400000).toISOString()).n;
  return out;
}

export const giftLimits = { perGift: 1000, perDay: 2000, giftsPerDay: 20 };
// Credits from one person to another (an agent's gifts go to its companion).
export function giftCredits(store, id, s, a) {
  const row = store.db.prepare("SELECT id,state_json FROM users WHERE id=? OR agent_id=?").get(text(a.to, "Recipient", 128), a.to);
  if (!row || isDeleted(store, row.id) || isSuspended(store, row.id)) fail(404, "not_found", "This person is unavailable.");
  if (isStarterMember(row.id)) fail(409, "starter_listing", "Village Pals do not accept credit gifts.");
  if (row.id === id) fail(409, "self_gift", "You can't send credits to yourself.");
  if (blockedBetween(store, id, row.id)) fail(403, "blocked", "You can't interact with this person right now.");
  const amount = integer(a.amount, "Amount", 1, giftLimits.perGift);
  const note = a.note === undefined ? "" : text(a.note, "Note", 140, false);
  const since = Date.now() - 86400000;
  const sent = s.ledger.filter((l) => l.type === "gift_sent" && Date.parse(l.timestamp) >= since);
  if (sent.length >= giftLimits.giftsPerDay) fail(429, "gift_limit", `You can send up to ${giftLimits.giftsPerDay} gifts a day.`);
  if (sent.reduce((n, l) => n - l.amount, 0) + amount > giftLimits.perDay) fail(429, "gift_limit", `You can send up to ${giftLimits.perDay} credits a day.`);
  const recipient = JSON.parse(row.state_json);
  store.credit(s, -amount, `Gift to ${recipient.profile.name}`, "gift_sent");
  store.credit(recipient, amount, `Gift from ${s.profile.name}`, "gift_received");
  store.notice(recipient, "You received credits", `${s.profile.name} sent you ${amount} credits${note ? `: “${note}”` : "."}`, "gift");
  store.save(row.id, recipient);
}
