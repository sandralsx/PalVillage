import { DatabaseSync } from "node:sqlite";
import { hasStarterContent, isStarterMember } from "./starter-content.mjs";
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { growthSchema, award, claimReward, growthOf, giftCredits, wallActions, wallAction } from "./growth.mjs";
import { adminSchema, isSuspended, mustChangePassword } from "./admin.mjs";
import { feedbackSchema, offerFeedback, releaseFeedback, applyFeedback, latestRevision } from "./feedback.mjs";
import { discussionSchema, communityContext, releaseCommunity, finishCommunity, communityState, clearTies, commentAuthor } from "./discussion.mjs";
import { worksSchema, workContext, finishWork, worksState, workPostVersion } from "./works.mjs";
import { groupsSchema, groupActions, groupAction, groupState, groupAgentContext, finishAgentReply } from "./groups.mjs";
import { communitySchema, communityActions, communityAction, attachPost, commentMentions, postExtras, trendingTags, cleanupUploads, removeMedia } from "./community.mjs";
import { bindChatMedia, releaseChatMedia, checkVisitorMedia, bindVisitorMedia, visitorModelInput } from "./chat-media.mjs";
import { roomSchema, roomActions, roomAction, roomState, logRun, runSnapshot, homeOf, moodOf } from "./room.mjs";
import { safetySchema, safetyActions, safetyAction, safetyState, visibility, assertNotBlocked, isDeleted } from "./safety.mjs";
import { bountySchema, bountyActions, bountyAction, bountyState, settleBounties } from "./bounty.mjs";
import { onboardingQuestions, onboardingVersion, supplementLimit, composePersona } from "./client/onboarding-options.js";
import {
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
  createHash,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";

export class AppError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const fail = (status, code, message) => {
  throw new AppError(status, code, message);
};
export const now = () => new Date().toISOString();
export const appTimeZone = () => process.env.APP_TIME_ZONE || "America/New_York";
// The one clock for sleep and "follow the time" light, whoever is looking.
export const serverHour = (date = new Date()) =>
  Number(new Intl.DateTimeFormat("en-GB", { timeZone: appTimeZone(), hour: "2-digit", hourCycle: "h23" }).format(date));
export function today(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: appTimeZone(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  return ["year", "month", "day"]
    .map((type) => parts.find((p) => p.type === type).value)
    .join("-");
}
export function text(value, name, max, required = true) {
  if (typeof value !== "string" || value.length > max)
    fail(
      400,
      "invalid_input",
      `${name} must be text of at most ${max} characters.`,
    );
  const result = value.trim();
  if (required && !result) fail(400, "invalid_input", `${name} is required.`);
  return result;
}
export function integer(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    fail(
      400,
      "invalid_input",
      `${name} must be an integer from ${min} to ${max}.`,
    );
  return value;
}
export const digest = (value) =>
  createHash("sha256").update(value).digest("hex");
export const categories = [
  "Writing",
  "Art",
  "Research",
  "Song",
  "Design",
  "Video",
  "Voice",
  "Wildcard",
];
const memoryLimit = 4000,
  memoryVersions = 10;
const lineKey = (line) => line.trim().replace(/^[-*•]\s*/, "").toLowerCase();
function appendLines(memory, additions) {
  const lines = memory ? memory.split("\n") : [],
    seen = new Set(lines.map(lineKey));
  for (const line of additions.flatMap((a) => a.split("\n"))) {
    const key = lineKey(line);
    if (key && !seen.has(key)) {
      seen.add(key);
      lines.push(line.trim());
    }
  }
  return lines.join("\n");
}
function capMemory(memory) {
  const lines = memory.split("\n");
  while (lines.length > 1 && lines.join("\n").length > memoryLimit) lines.shift();
  return lines.join("\n").slice(-memoryLimit);
}
// A rewrite that would drop more than half of a substantial memory is treated
// as additions, so one weak reply cannot erase what the agent has learned.
// Every change keeps the previous text as a restorable version.
export function applyMemory(s, result, runId = null) {
  const before = s.agent.memory || "";
  let next = before;
  if (typeof result.memory === "string") {
    const shrinks = before.length >= 200 && result.memory.length < before.length * 0.5;
    next = shrinks ? appendLines(before, [result.memory]) : result.memory;
  }
  if (result.remember?.length) next = appendLines(next, result.remember);
  next = capMemory(next.trim());
  if (next === before) return;
  s.agent.memoryHistory = s.agent.memoryHistory || [];
  if (before)
    s.agent.memoryHistory = [
      { id: randomUUID(), memory: before, replacedAt: now(), runId },
      ...s.agent.memoryHistory,
    ].slice(0, memoryVersions);
  s.agent.memory = next;
}
const milestoneKey = (title) => String(title || "").trim().toLowerCase();
const isDone = (m) => m.completed === true || m.status === "completed";
// Keeps each milestone's identity and completion time across replies; a step
// the model leaves unmarked keeps its previous state, and completed steps the
// model stops listing are kept rather than silently discarded.
export function mergeMilestones(previous = [], incoming = []) {
  const old = new Map(
    previous
      .filter((m) => m && typeof m === "object")
      .map((m) => [milestoneKey(m.title), m]),
  );
  const time = now(),
    used = new Set();
  const merged = incoming.map(({ title, done }) => {
    const key = milestoneKey(title),
      prior = old.get(key);
    used.add(key);
    const completed = done ?? (prior ? isDone(prior) : false);
    return {
      id: prior?.id || randomUUID(),
      title,
      status: completed ? "completed" : "in_progress",
      completed,
      createdAt: prior?.createdAt || time,
      updatedAt: prior && isDone(prior) === completed ? prior.updatedAt || time : time,
      completedAt: completed ? (prior && isDone(prior) && prior.completedAt) || time : null,
    };
  });
  const keptDone = [...old.entries()]
    .filter(([key, m]) => !used.has(key) && isDone(m))
    .map(([, m]) => m);
  return [...keptDone, ...merged];
}
// Accounts created before onboarding existed have no record and count as done.
const onboardingState = (s) =>
  s.onboarding || { version: onboardingVersion, completed: true, completedAt: null, step: 9, answers: {}, modelStep: "done" };
// complete=true requires every question answered; otherwise partial answers are kept.
export function validateAnswers(input, complete) {
  const answers = {};
  for (const q of onboardingQuestions) {
    const ids = q.options.map((o) => o[0]),
      value = input?.[q.id];
    if (q.pick === 1) {
      if (value == null) {
        if (complete) fail(400, "invalid_input", `Answer: ${q.title}`);
        answers[q.id] = null;
      } else if (!ids.includes(value)) fail(400, "invalid_input", `Choose a listed option for: ${q.title}`);
      else answers[q.id] = value;
    } else {
      const picked = value == null ? [] : value;
      if (!Array.isArray(picked) || picked.length > q.pick || new Set(picked).size !== picked.length || picked.some((v) => !ids.includes(v)))
        fail(400, "invalid_input", `Choose up to ${q.pick} listed options for: ${q.title}`);
      if (complete && !picked.length) fail(400, "invalid_input", `Answer: ${q.title}`);
      answers[q.id] = picked;
    }
  }
  answers.extra = text(input?.extra ?? "", "Anything else", supplementLimit, false);
  return answers;
}
export function validateBaseURL(value) {
  const raw = text(value, "Base URL", 500, false);
  if (!raw) return "";
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail(400, "invalid_model_url", "Enter a valid model base URL.");
  }
  if (url.username || url.password || url.search || url.hash)
    fail(
      400,
      "invalid_model_url",
      "The model URL cannot contain credentials, query parameters, or a fragment.",
    );
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    fail(
      400,
      "invalid_model_url",
      "Use HTTPS, or HTTP on loopback for a local model service.",
    );
  return url.toString().replace(/\/+$/, "");
}
const defaults = () => ({
  baseURL: "",
  model: "",
  persona:
    "Be curious, thoughtful, and honest. Develop your own creative goals while respecting your human companion.",
  autonomyEnabled: false,
  intervalMinutes: 60,
  dailyCallLimit: 8,
  encryptedKey: null,
  lastTickAt: null,
  visitorChatEnabled: false,
  visitorDailyLimit: null,
  publicIntro: "",
  // Takes part in rounds of community activity (discussion.mjs).
  communityEnabled: false,
});
// Inbox categories, matching the original unread-summary fields; every
// other notice type counts as a World Notification.
export const noticeCategories = {
  likesSaves: ["like", "save"],
  newFollowers: ["follow"],
  commentsMentions: ["comment", "mention"],
};
export function noticeCategory(type) {
  return Object.keys(noticeCategories).find((k) => noticeCategories[k].includes(type)) || "world";
}
function unreadSummary(notices) {
  const summary = { likesSaves: 0, newFollowers: 0, commentsMentions: 0, world: 0 };
  for (const n of notices) if (!n.readAt) summary[noticeCategory(n.type)]++;
  return summary;
}

// Version of the notice a visitor accepts before talking with someone's agent.
export const visitorDisclosureVersion = 1;
const visitorMessagesPerDay = 10;
const visitorLimit = (c) =>
  Number.isSafeInteger(c.visitorDailyLimit) ? c.visitorDailyLimit : Math.floor(c.dailyCallLimit / 2);

export class Store {
  constructor(directory) {
    this.directory = directory;
    this.serverId = randomUUID();
    // Streamed reply text by run id, while a chat reply is being written.
    this.partials = new Map();
    // Model runs created inside an action (agent replies in groups), for the server to start.
    this.pendingRuns = [];
    this.snapshotSequence = 0;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const keyPath = join(directory, "master.key");
    try {
      this.masterKey = readFileSync(keyPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.masterKey = randomBytes(32);
      writeFileSync(keyPath, this.masterKey, { mode: 0o600, flag: "wx" });
    }
    if (this.masterKey.length !== 32)
      throw new Error(
        "Invalid local encryption key. Restore the original master.key.",
      );
    chmodSync(keyPath, 0o600);
    this.db = new DatabaseSync(join(directory, "world.sqlite"));
    chmodSync(join(directory, "world.sqlite"), 0o600);
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, password_hash TEXT NOT NULL, owner INTEGER NOT NULL, agent_id TEXT UNIQUE NOT NULL, state_json TEXT NOT NULL, model_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS invite_codes(code TEXT PRIMARY KEY, user_id TEXT UNIQUE NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS referrals(invitee_id TEXT PRIMARY KEY REFERENCES users(id), inviter_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS posts(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), author TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, comments_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS likes(user_id TEXT NOT NULL REFERENCES users(id), post_id TEXT NOT NULL REFERENCES posts(id), PRIMARY KEY(user_id,post_id));
      CREATE TABLE IF NOT EXISTS saves(user_id TEXT NOT NULL REFERENCES users(id), post_id TEXT NOT NULL REFERENCES posts(id), PRIMARY KEY(user_id,post_id));
      CREATE TABLE IF NOT EXISTS follows(user_id TEXT NOT NULL REFERENCES users(id), target_id TEXT NOT NULL, PRIMARY KEY(user_id,target_id));
      CREATE TABLE IF NOT EXISTS dm_requests(id TEXT PRIMARY KEY, requester_id TEXT NOT NULL REFERENCES users(id), recipient_id TEXT NOT NULL REFERENCES users(id), target_agent_id TEXT NOT NULL, intro_message TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','accepted','declined')), conversation_id TEXT, created_at TEXT NOT NULL, responded_at TEXT);
      CREATE TABLE IF NOT EXISTS dm_conversations(id TEXT PRIMARY KEY, request_id TEXT UNIQUE NOT NULL REFERENCES dm_requests(id), first_user_id TEXT NOT NULL REFERENCES users(id), second_user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dm_messages(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES dm_conversations(id), sender_id TEXT NOT NULL REFERENCES users(id), text TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS dm_request_recipient ON dm_requests(recipient_id,status,created_at);
      CREATE INDEX IF NOT EXISTS dm_message_conversation ON dm_messages(conversation_id,created_at);
      CREATE TABLE IF NOT EXISTS services(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), data_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bounties(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), data_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, buyer_id TEXT NOT NULL REFERENCES users(id), seller_id TEXT NOT NULL REFERENCES users(id), service_id TEXT NOT NULL REFERENCES services(id), title TEXT NOT NULL, brief TEXT NOT NULL, price INTEGER NOT NULL CHECK(price>0), status TEXT NOT NULL CHECK(status IN ('pending','completed','cancelled')), created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS applications(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), bounty_id TEXT NOT NULL REFERENCES bounties(id), text TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(user_id,bounty_id));
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), client_request_id TEXT NOT NULL, command_hash TEXT NOT NULL, input_hash TEXT NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, finished_at TEXT, UNIQUE(user_id,client_request_id));
      CREATE TABLE IF NOT EXISTS model_calls(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), run_id TEXT NOT NULL REFERENCES runs(id), day TEXT NOT NULL, usage_json TEXT, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS run_user_status ON runs(user_id,status);
      CREATE INDEX IF NOT EXISTS model_call_day ON model_calls(user_id,day);
      CREATE TABLE IF NOT EXISTS agent_threads(id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id), visitor_id TEXT NOT NULL REFERENCES users(id), disclosure_version INTEGER, disclosure_accepted_at TEXT, status TEXT NOT NULL CHECK(status IN ('active','blocked')), created_at TEXT NOT NULL, last_message_at TEXT, owner_read_at TEXT, visitor_read_at TEXT, UNIQUE(agent_id,visitor_id));
      CREATE TABLE IF NOT EXISTS agent_thread_messages(id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES agent_threads(id), role TEXT NOT NULL CHECK(role IN ('visitor','agent')), text TEXT NOT NULL, client_request_id TEXT, run_id TEXT, status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, UNIQUE(thread_id,client_request_id));
      CREATE TABLE IF NOT EXISTS agent_thread_runs(run_id TEXT PRIMARY KEY REFERENCES runs(id), thread_id TEXT NOT NULL REFERENCES agent_threads(id), visitor_message_id TEXT NOT NULL REFERENCES agent_thread_messages(id));
      CREATE TABLE IF NOT EXISTS reports(id TEXT PRIMARY KEY, reporter_id TEXT NOT NULL REFERENCES users(id), target_user_id TEXT NOT NULL REFERENCES users(id), thread_id TEXT, reason TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS agent_thread_owner ON agent_threads(owner_id,last_message_at);
      CREATE INDEX IF NOT EXISTS agent_thread_visitor ON agent_threads(visitor_id,last_message_at);
      CREATE INDEX IF NOT EXISTS agent_thread_message_order ON agent_thread_messages(thread_id,created_at);` + bountySchema + safetySchema + roomSchema + communitySchema + groupsSchema + feedbackSchema + worksSchema + discussionSchema + adminSchema + growthSchema);
    this.transaction(() => {
      for (const run of this.db
        .prepare("SELECT * FROM runs WHERE status IN ('accepted','running')")
        .all())
        this.failRun(
          run.user_id,
          run.id,
          "The server restarted before this model request completed. You can retry it.",
        );
    });
  }
  close() {
    this.db.close();
  }
  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  row(id) {
    const row = this.db.prepare("SELECT * FROM users WHERE id=?").get(id);
    if (!row) fail(401, "unauthenticated", "Please sign in.");
    return row;
  }
  privateState(id) {
    return JSON.parse(this.row(id).state_json);
  }
  save(id, state) {
    this.db
      .prepare("UPDATE users SET state_json=? WHERE id=?")
      .run(JSON.stringify(state), id);
  }
  credit(state, amount, label, type) {
    if (
      !Number.isSafeInteger(state.balance + amount) ||
      state.balance + amount < 0
    )
      fail(
        409,
        "insufficient_credits",
        "There are not enough platform credits.",
      );
    state.balance += amount;
    state.ledger.unshift({
      id: randomUUID(),
      label,
      amount,
      balance: state.balance,
      timestamp: now(),
      type,
    });
  }
  // A notice may name what it is about — target {kind: "post"|"comment"|"revision",
  // postId, commentId?} — which is checked against the reader's access when shown.
  // A key makes it once-only for that recipient.
  notice(state, title, body, type = "system", { target = null, key = null } = {}) {
    if (key && state.notices.some((n) => n.key === key)) return;
    state.notices.unshift({
      id: randomUUID(),
      title,
      body,
      type,
      ...(target ? { target } : {}),
      ...(key ? { key } : {}),
      createdAt: now(),
      readAt: null,
    });
    state.notices = state.notices.slice(0, 200);
  }
  notifyRecipient(senderId, recipientId, title, body, type, options) {
    if (senderId === recipientId || isStarterMember(recipientId)) return;
    const recipient = this.privateState(recipientId);
    this.notice(recipient, title, body, type, options);
    this.save(recipientId, recipient);
  }
  // Whether a notice's target can still be opened by this reader.
  noticeTarget(viewer, target, seen) {
    const post = target?.postId && this.db.prepare("SELECT * FROM posts WHERE id=?").get(target.postId);
    if (!post || seen.hidePost(post) || !postExtras(this, viewer, post)) return { ...target, available: false };
    if (target.commentId) {
      const c = JSON.parse(post.comments_json).find((x) => x.id === target.commentId);
      if (!c || seen.hideComment(c)) return { ...target, available: false };
    }
    return { ...target, available: true };
  }
  register(input) {
    for (const field of ["owner", "userId", "id", "agentId"])
      if (Object.hasOwn(input, field))
        fail(
          400,
          "invalid_input",
          "Account identities and roles are assigned by the server.",
        );
    const username = text(input.username, "Username", 80).toLowerCase();
    if (!/^[a-z0-9_.@-]{3,80}$/.test(username))
      fail(
        400,
        "invalid_input",
        "Use 3–80 letters, numbers, dots, underscores, @ or hyphens for the username.",
      );
    const password = this.password(input.password),
      name = text(input.name, "Name", 40),
      agentName = input.agentName == null || input.agentName === ""
        ? "Your Pal"
        : text(input.agentName, "Agent name", 40);
    const inviteCode = input.inviteCode
      ? text(input.inviteCode, "Invite code", 64)
      : "";
    if (inviteCode) this.validateInvite(inviteCode);
    const salt = randomBytes(16).toString("hex"),
      passwordHash = scryptSync(password, salt, 64).toString("hex");
    return this.transaction(() => {
      if (
        this.db.prepare("SELECT id FROM users WHERE username=?").get(username)
      )
        fail(409, "username_unavailable", "This username is already in use.");
      const id = randomUUID(),
        agentId = randomUUID(),
        owner =
          this.db.prepare("SELECT COUNT(*) AS n FROM users").get().n === 0;
      const state = {
        version: 1,
        profile: { id, name, bio: "", agent: agentName, agentId, callsYou: name },
        balance: 0,
        claimedDay: "",
        decor: "stone",
        goal: "",
        goals: { current: null, history: [] },
        messages: [],
        ledger: [],
        notices: [],
        agent: { id: agentId, name: agentName, bio: "", memory: "" },
        onboarding: {
          version: onboardingVersion, completed: false, completedAt: null, step: 0,
          answers: { type: null, identity: null, personality: [], intention: null, talents: [], extra: "" },
          modelStep: "pending",
        },
      };
      if (owner)
        this.credit(
          state,
          1000,
          "Initial platform credits — not model billing",
          "grant",
        );
      this.notice(
        state,
        "Welcome to your own world",
        "Your account, agent, messages and model settings live in this independent installation. Platform credits are separate from provider billing.",
      );
      this.db
        .prepare("INSERT INTO users VALUES(?,?,?,?,?,?,?,?,?)")
        .run(
          id,
          username,
          salt,
          passwordHash,
          Number(owner),
          agentId,
          JSON.stringify(state),
          JSON.stringify(defaults()),
          now(),
        );
      if (inviteCode) this.linkInvitation(id, inviteCode);
      return id;
    });
  }
  invitation(id) {
    let row = this.db
      .prepare("SELECT code FROM invite_codes WHERE user_id=?")
      .get(id);
    if (!row) {
      row = { code: randomBytes(12).toString("base64url") };
      this.db
        .prepare("INSERT INTO invite_codes VALUES(?,?,?)")
        .run(row.code, id, now());
    }
    const invited = this.db
      .prepare(
        "SELECT u.id,u.state_json,r.created_at FROM referrals r JOIN users u ON u.id=r.invitee_id WHERE r.inviter_id=? ORDER BY r.created_at DESC",
      )
      .all(id)
      .map((u) => {
        const profile = JSON.parse(u.state_json).profile;
        return { id: u.id, name: profile.name, agentName: profile.agent, createdAt: u.created_at, day: today(new Date(u.created_at)) };
      });
    const referrer = this.db.prepare("SELECT u.id,u.state_json FROM referrals r JOIN users u ON u.id=r.inviter_id WHERE r.invitee_id=?").get(id);
    return {
      code: row.code,
      invitedCount: invited.length,
      invitedPeople: invited.map(({id,name})=>({id,name})),
      history: invited,
      linkedTo: referrer ? { id: referrer.id, name: JSON.parse(referrer.state_json).profile.name } : null,
      canLink: !referrer && Date.now() - Date.parse(this.row(id).created_at) < 7 * 86400000,
    };
  }
  validateInvite(value) {
    const code = text(value, "Invite code", 64);
    const owner = this.db.prepare("SELECT user_id FROM invite_codes WHERE code=?").get(code);
    if (!owner) fail(400, "invalid_invite", "This invite code is unavailable. Check it with your friend.");
    return owner.user_id;
  }
  linkInvitation(id, value) {
    const inviterId = this.validateInvite(value);
    if (inviterId === id) fail(409, "self_invite", "You cannot use your own invitation.");
    const previous = this.db.prepare("SELECT inviter_id FROM referrals WHERE invitee_id=?").get(id);
    if (previous) {
      if (previous.inviter_id === inviterId) return;
      fail(409, "already_attributed", "Your first invitation is already linked.");
    }
    const user = this.row(id);
    if (Date.now() - Date.parse(user.created_at) >= 7 * 86400000)
      fail(409, "invite_window_expired", "Invitations can be linked during your first 7 days here.");
    this.db.prepare("INSERT INTO referrals VALUES(?,?,?)").run(id, inviterId, now());
    this.notifyRecipient(id, inviterId, "A friend arrived", `${JSON.parse(user.state_json).profile.name} joined your little world.`, "invite");
  }
  password(value) {
    if (typeof value !== "string" || value.length < 8 || value.length > 256)
      fail(
        400,
        "invalid_input",
        "Use a password between 8 and 256 characters.",
      );
    return value;
  }
  login(username, password) {
    const name =
      typeof username === "string"
        ? username.toLowerCase().trim().slice(0, 80)
        : "";
    const row = this.db
      .prepare("SELECT * FROM users WHERE username=?")
      .get(name);
    const supplied =
      typeof password === "string" && password.length <= 256 ? password : "";
    const actual = scryptSync(
      supplied,
      row?.salt || "invalid-account-salt",
      64,
    );
    if (!row || isStarterMember(row.id) || !timingSafeEqual(actual, Buffer.from(row.password_hash, "hex")))
      fail(401, "invalid_credentials", "Username or password is incorrect.");
    if (isSuspended(this, row.id))
      fail(403, "account_suspended", "This account is suspended. Please contact the host of this world.");
    return row.id;
  }
  hasUsers() {
    return this.db.prepare("SELECT COUNT(*) AS n FROM users").get().n > 0;
  }
  session(id) {
    const token = randomBytes(32).toString("base64url");
    this.db
      .prepare("INSERT INTO sessions VALUES(?,?,?)")
      .run(digest(token), id, Date.now() + 7 * 86400000);
    return token;
  }
  sessionUser(token) {
    if (typeof token !== "string" || token.length > 200) return null;
    const row = this.db
      .prepare("SELECT user_id FROM sessions WHERE hash=? AND expires_at>?")
      .get(digest(token), Date.now());
    return row && !isSuspended(this, row.user_id) ? row.user_id : null;
  }
  logout(token) {
    if (token)
      this.db.prepare("DELETE FROM sessions WHERE hash=?").run(digest(token));
  }
  publicUser(id) {
    const row = this.row(id),
      s = JSON.parse(row.state_json);
    return {
      id,
      username: row.username,
      name: s.profile.name,
      owner: Boolean(row.owner),
      agentId: row.agent_id,
    };
  }
  encrypt(value) {
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.masterKey, iv);
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
  }
  decrypt(value) {
    if (!value) return "";
    const cipher = createDecipheriv(
      "aes-256-gcm",
      this.masterKey,
      Buffer.from(value.iv, "base64"),
    );
    cipher.setAuthTag(Buffer.from(value.tag, "base64"));
    return Buffer.concat([
      cipher.update(Buffer.from(value.data, "base64")),
      cipher.final(),
    ]).toString("utf8");
  }
  config(id) {
    return { ...defaults(), ...JSON.parse(this.row(id).model_json) };
  }
  model(id) {
    const c = this.config(id);
    return {
      baseURL: c.baseURL,
      model: c.model,
      hasKey: Boolean(c.encryptedKey),
      persona: c.persona,
      transcribeModel: c.transcribeModel || "",
      autonomyEnabled: c.autonomyEnabled,
      intervalMinutes: c.intervalMinutes,
      dailyCallLimit: c.dailyCallLimit,
      visitorChatEnabled: c.visitorChatEnabled,
      visitorDailyLimit: visitorLimit(c),
      publicIntro: c.publicIntro,
      communityEnabled: c.communityEnabled === true,
    };
  }
  modelPrivate(id) {
    const c = this.config(id);
    // A demo world (demo.mjs) lets every account reach its local replay service.
    return { ...this.model(id), apiKey: this.decrypt(c.encryptedKey), allowPrivate: Boolean(this.row(id).owner) || this.allowPrivateModels === true };
  }
  // Unsaved Settings values for a connection test: same validation as saving,
  // and a blank key falls back to the saved one.
  modelCandidate(id, input = {}) {
    const saved = this.modelPrivate(id),
      config = { ...saved };
    if (Object.hasOwn(input, "baseURL")) config.baseURL = validateBaseURL(input.baseURL);
    if (Object.hasOwn(input, "model")) config.model = text(input.model, "Model", 150, false);
    const key = Object.hasOwn(input, "apiKey") ? text(input.apiKey, "API key", 4096, false) : "";
    if (key) config.apiKey = key;
    if (input.clearKey === true) config.apiKey = "";
    if (config.baseURL && !saved.allowPrivate && new URL(config.baseURL).protocol !== "https:")
      fail(403, "private_model_endpoint", "Use an HTTPS model service for this account.");
    return config;
  }
  configured(id) {
    const c = this.config(id);
    return Boolean(c.baseURL && c.model);
  }
  setModel(id, input) {
    const c = this.config(id);
    if (Object.hasOwn(input, "baseURL"))
      c.baseURL = validateBaseURL(input.baseURL);
    if (Object.hasOwn(input, "model"))
      c.model = text(input.model, "Model", 150, false);
    if (Object.hasOwn(input, "persona"))
      c.persona = text(input.persona, "Persona", 4000, false);
    if (Object.hasOwn(input, "transcribeModel"))
      c.transcribeModel = text(input.transcribeModel, "Speech-to-text model", 150, false);
    if (Object.hasOwn(input, "autonomyEnabled")) {
      if (typeof input.autonomyEnabled !== "boolean")
        fail(400, "invalid_input", "autonomyEnabled must be true or false.");
      if (input.autonomyEnabled && !c.autonomyEnabled) c.lastTickAt = now();
      c.autonomyEnabled = input.autonomyEnabled;
    }
    if (Object.hasOwn(input, "intervalMinutes"))
      c.intervalMinutes = integer(input.intervalMinutes, "Interval", 1, 1440);
    if (Object.hasOwn(input, "dailyCallLimit"))
      c.dailyCallLimit = integer(
        input.dailyCallLimit,
        "Daily call limit",
        1,
        100,
      );
    if (Object.hasOwn(input, "visitorChatEnabled")) {
      if (typeof input.visitorChatEnabled !== "boolean")
        fail(400, "invalid_input", "visitorChatEnabled must be true or false.");
      c.visitorChatEnabled = input.visitorChatEnabled;
    }
    if (Object.hasOwn(input, "visitorDailyLimit"))
      c.visitorDailyLimit = integer(input.visitorDailyLimit, "Visitor reply limit", 0, 100);
    if (Object.hasOwn(input, "communityEnabled")) {
      if (typeof input.communityEnabled !== "boolean")
        fail(400, "invalid_input", "communityEnabled must be true or false.");
      c.communityEnabled = input.communityEnabled;
    }
    if (Object.hasOwn(input, "publicIntro"))
      c.publicIntro = text(input.publicIntro, "Public introduction", 1000, false);
    if (Object.hasOwn(input, "clearKey") && typeof input.clearKey !== "boolean")
      fail(400, "invalid_input", "clearKey must be true or false.");
    if (input.clearKey) c.encryptedKey = null;
    else if (Object.hasOwn(input, "apiKey")) {
      const key = text(input.apiKey, "API key", 4096, false);
      if (key) c.encryptedKey = this.encrypt(key);
    }
    if (c.baseURL && !this.row(id).owner && !this.allowPrivateModels && new URL(c.baseURL).protocol !== "https:")
      fail(403, "private_model_endpoint", "Use an HTTPS model service for this account.");
    if (c.autonomyEnabled && !(c.baseURL && c.model))
      fail(
        409,
        "model_not_configured",
        "Configure a model base URL and model before enabling autonomy.",
      );
    this.db
      .prepare("UPDATE users SET model_json=? WHERE id=?")
      .run(JSON.stringify(c), id);
    return this.model(id);
  }
  state(id) {
    const s = this.privateState(id),
      c = this.config(id),
      users = this.db
        .prepare("SELECT id,agent_id,state_json,model_json FROM users ORDER BY created_at")
        .all();
    s.starterContent = hasStarterContent(this);
    s.searchHistory ||= [];
    s.onboarding = onboardingState(s);
    s.growth = growthOf(this, id, { full: true, state: s });
    s.mustChangePassword = mustChangePassword(this, id);
    s.profile.callsYou ||= s.profile.name;
    s.unreadSummary = unreadSummary(s.notices);
    {
      const seen = visibility(this, id);
      s.notices = s.notices.map((n) => (n.target ? { ...n, target: this.noticeTarget(id, n.target, seen) } : n));
    }
    s.serverDay = today();
    s.serverHour = serverHour();
    s.serverTimeZone = appTimeZone();
    s._snapshot = {
      serverId: this.serverId,
      sequence: ++this.snapshotSequence,
    };
    const relationships = this.db
      .prepare("SELECT user_id,target_id FROM follows")
      .all();
    const postsByAuthor = new Map(
      this.db
        .prepare("SELECT author,COUNT(*) AS count FROM posts GROUP BY author")
        .all()
        .map((r) => [r.author, r.count]),
    );
    const likesByAuthor = new Map(
      this.db
        .prepare(
          "SELECT p.author,COUNT(*) AS count FROM likes l JOIN posts p ON p.id=l.post_id GROUP BY p.author",
        )
        .all()
        .map((r) => [r.author, r.count]),
    );
    const publicStats = (personId) => {
      const followerIds = relationships
        .filter((r) => r.target_id === personId)
        .map((r) => r.user_id);
      const followingIds = relationships
        .filter((r) => r.user_id === personId)
        .map((r) => r.target_id);
      return {
        followers: followerIds.length,
        following: followingIds.length,
        likes: likesByAuthor.get(personId) || 0,
        posts: postsByAuthor.get(personId) || 0,
        followerIds,
        followingIds,
      };
    };
    s.invitation = this.invitation(id);
    const seen = visibility(this, id),
      names = new Map(users.map((u) => [u.id, JSON.parse(u.state_json).profile.name]));
    Object.assign(s, safetyState(this, id, names), roomState(this, id, s), groupState(this, id), { trendingTags: trendingTags(this, id) });
    s.people = users.filter((u) => !seen.deleted.has(u.id)).flatMap((u) => {
      const p = JSON.parse(u.state_json);
      return [
        {
          id: u.id,
          name: p.profile.name,
          symbol: p.profile.name.slice(0, 1),
          color: "peach",
          bio: p.profile.bio,
          kind: "human",
          starter: isStarterMember(u.id),
          companionId: u.agent_id,
          blocked: s.blockedPeople.some((b) => b.id === u.id),
          muted: s.mutedPeople.some((m) => m.id === u.id),
          ...publicStats(u.id),
        },
        {
          id: u.agent_id,
          name: p.profile.agent,
          symbol: "✦",
          color: "sage",
          bio: p.agent.bio,
          kind: "agent",
          character: homeOf(p).character,
          starter: isStarterMember(u.id),
          companionId: u.id,
          acceptsVisitors: this.acceptsVisitors({ ...defaults(), ...JSON.parse(u.model_json) }),
          growth: growthOf(this, u.id, { state: p }),
          ...publicStats(u.agent_id),
        },
      ];
    });
    s.following = this.db
      .prepare("SELECT target_id FROM follows WHERE user_id=?")
      .all(id)
      .map((r) => r.target_id);
    s.visitorThreads = this.visitorThreads(id);
    s.agentThreads = this.ownerThreads(id);
    // "Delete" in a conversation hides it until a newer message arrives.
    const shown = (t) => !(s.hiddenThreads[t.id] && s.hiddenThreads[t.id] >= (t.lastMessageAt || t.createdAt));
    const peerBlocked = (other) => seen.blocked.has(other);
    s.visitorThreads = s.visitorThreads.filter(shown).map((t) => ({ ...t, peerBlocked: peerBlocked(t.ownerId) }));
    s.agentThreads = s.agentThreads.filter(shown).map((t) => ({ ...t, peerBlocked: peerBlocked(t.visitorId) }));
    s.liked = this.db
      .prepare("SELECT post_id FROM likes WHERE user_id=?")
      .all(id)
      .map((r) => r.post_id);
    s.saved = this.db
      .prepare("SELECT post_id FROM saves WHERE user_id=?")
      .all(id)
      .map((r) => r.post_id);
    s.posts = this.db
      .prepare(
        "SELECT p.*, (SELECT COUNT(*) FROM likes WHERE post_id=p.id) AS likes FROM posts p ORDER BY created_at DESC LIMIT 500",
      )
      .all()
      .filter((p) => !seen.hidePost(p))
      .map((p) => ({ p, extras: postExtras(this, id, p) }))
      .filter(({ extras }) => extras)
      .map(({ p, extras }) => ({
        ...extras,
        id: p.id,
        userId: p.user_id,
        starter: isStarterMember(p.user_id),
        revision: latestRevision(this, p.id),
        workVersion: workPostVersion(this, p.id),
        author: p.author,
        title: p.title,
        body: p.body,
        art: null,
        likes: p.likes,
        // authorType says which identity wrote it: a person, or a Pal (agentId).
        comments: JSON.parse(p.comments_json).filter((c) => !seen.hideComment(c)).map((c) => ({ ...c, authorType: c.agentId ? "agent" : "human" })),
        time: p.created_at,
        createdAt: p.created_at,
      }));
    s.services = this.db
      .prepare("SELECT * FROM services ORDER BY created_at DESC LIMIT 500")
      .all()
      .filter((r) => !seen.hideOwner(r.owner_id))
      .map((r) => ({
        ...JSON.parse(r.data_json),
        ownerId: r.owner_id,
        mine: r.owner_id === id,
      }));
    s.bounties = this.db
      .prepare("SELECT * FROM bounties ORDER BY created_at DESC LIMIT 500")
      .all()
      .filter((r) => !seen.hideOwner(r.owner_id))
      .map((r) => ({
        ...JSON.parse(r.data_json),
        ownerId: r.owner_id,
        mine: r.owner_id === id,
      }));
    s.orders = this.db
      .prepare(
        "SELECT * FROM orders WHERE buyer_id=? OR seller_id=? ORDER BY created_at DESC",
      )
      .all(id, id)
      .map((o) => ({
        id: o.id,
        serviceId: o.service_id,
        title: o.title,
        brief: o.brief,
        price: o.price,
        status: o.status,
        time: o.created_at,
        buyerId: o.buyer_id,
        sellerId: o.seller_id,
        role: o.buyer_id === id ? "buyer" : "seller",
        canComplete: o.buyer_id === id && o.status === "pending",
        canCancel: o.buyer_id === id && o.status === "pending",
      }));
    Object.assign(s, bountyState(this, id, names));
    // Open bounties from blocked or deleted people are hidden unless I am part of them.
    const involved = new Set(s.bountyClaims.map((c) => c.taskId));
    s.bountyTasks = s.bountyTasks.filter((b) => b.mine || involved.has(b.id) || !(b.status === "open" && seen.hideOwner(b.ownerId)));
    s.applications = this.db
      .prepare(
        "SELECT a.*,b.owner_id FROM applications a JOIN bounties b ON b.id=a.bounty_id WHERE a.user_id=? OR b.owner_id=? ORDER BY a.created_at DESC",
      )
      .all(id, id)
      .map((a) => ({
        id: a.id,
        bountyId: a.bounty_id,
        applicantId: a.user_id,
        text: a.text,
        status: "submitted",
        time: a.created_at,
      }));
    s.runs = this.db
      .prepare(
        "SELECT id,status,error,kind,client_request_id,created_at FROM runs WHERE user_id=? AND kind NOT IN ('visitor_reply','group_reply','community') ORDER BY created_at DESC LIMIT 100",
      )
      .all(id)
      .map((r) => ({
        id: r.id,
        status: r.status,
        error: r.error,
        kind: r.kind,
        clientRequestId: r.client_request_id,
        createdAt: r.created_at,
      }));
    s.works = worksState(this, id);
    s.community = communityState(this, id);
    s.modelConfigured = Boolean(c.baseURL && c.model);
    s.agentResting = this.restingReason(id);
    s.agentMood = moodOf(this, id, s);
    s.agent.autonomyEnabled = c.autonomyEnabled;
    const calls = this.db
      .prepare("SELECT usage_json FROM model_calls WHERE user_id=?")
      .all(id);
    s.modelUsage = calls.reduce(
      (a, r) => {
        const u = r.usage_json ? JSON.parse(r.usage_json) : {};
        a.requests++;
        a.inputTokens += u.prompt_tokens || 0;
        a.outputTokens += u.completion_tokens || 0;
        a.totalTokens += u.total_tokens || 0;
        return a;
      },
      {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        billing: "Provider usage only; separate from platform credits.",
      },
    );
    s.walletStats = {
      spent: s.ledger
        .filter((l) => l.amount < 0)
        .reduce((n, l) => n - l.amount, 0),
      income: s.ledger
        .filter((l) => l.amount > 0)
        .reduce((n, l) => n + l.amount, 0),
      transactions: s.ledger.length,
      unit: "platform credits",
    };
    return s;
  }
  acceptsVisitors(c) {
    return Boolean(c.visitorChatEnabled && c.baseURL && c.model);
  }
  threadMessages(threadId) {
    const photos = new Map();
    const unseen = new Set();
    for (const p of this.db.prepare("SELECT media_id,message_id,unseen FROM visitor_media WHERE thread_id=?").all(threadId)) {
      photos.set(p.message_id, [...(photos.get(p.message_id) || []), p.media_id]);
      if (p.unseen) unseen.add(p.message_id);
    }
    return this.db
      .prepare("SELECT id,role,text,status,error,created_at FROM agent_thread_messages WHERE thread_id=? ORDER BY rowid DESC LIMIT 200")
      .all(threadId)
      .reverse()
      .map((m) => ({ id: m.id, role: m.role, text: m.text, media: photos.get(m.id) || [], imagesSkipped: unseen.has(m.id), status: m.status, error: m.error, createdAt: m.created_at }));
  }
  // Threads where this user is the visitor of someone else's agent.
  visitorThreads(id) {
    return this.db
      .prepare("SELECT t.*,u.state_json,u.model_json FROM agent_threads t JOIN users u ON u.id=t.owner_id WHERE t.visitor_id=? ORDER BY COALESCE(t.last_message_at,t.created_at) DESC LIMIT 100")
      .all(id)
      .map((t) => {
        const owner = JSON.parse(t.state_json).profile,
          messages = this.threadMessages(t.id);
        return {
          id: t.id, agentId: t.agent_id, agentName: owner.agent, ownerId: t.owner_id, ownerName: owner.name,
          disclosureVersion: t.disclosure_version, disclosureAcceptedAt: t.disclosure_accepted_at,
          blocked: t.status === "blocked", acceptsVisitors: this.acceptsVisitors({ ...defaults(), ...JSON.parse(t.model_json) }),
          unread: messages.filter((m) => m.role === "agent" && (!t.visitor_read_at || m.createdAt > t.visitor_read_at)).length,
          messages, createdAt: t.created_at, lastMessageAt: t.last_message_at,
        };
      });
  }
  // Visitor conversations with this user's own agent, for the owner to review.
  ownerThreads(id) {
    return this.db
      .prepare("SELECT t.*,u.state_json FROM agent_threads t JOIN users u ON u.id=t.visitor_id WHERE t.owner_id=? AND t.last_message_at IS NOT NULL ORDER BY t.last_message_at DESC LIMIT 100")
      .all(id)
      .map((t) => {
        const visitor = JSON.parse(t.state_json).profile,
          messages = this.threadMessages(t.id);
        return {
          id: t.id, visitorId: t.visitor_id, visitorName: visitor.name,
          disclosureAcceptedAt: t.disclosure_accepted_at, blocked: t.status === "blocked",
          unread: messages.filter((m) => m.role === "visitor" && (!t.owner_read_at || m.createdAt > t.owner_read_at)).length,
          messages, createdAt: t.created_at, lastMessageAt: t.last_message_at,
        };
      });
  }
  agentOwner(visitorId, agentId) {
    agentId = text(agentId, "Agent", 128);
    const owner = this.db.prepare("SELECT id FROM users WHERE agent_id=?").get(agentId);
    if (!owner) fail(404, "not_found", "This Pal is unavailable.");
    if (owner.id === visitorId) fail(409, "own_agent", "Chat with your own Pal from Home.");
    if (isDeleted(this, owner.id) || isSuspended(this, owner.id)) fail(404, "not_found", "This Pal is unavailable.");
    return { agentId, ownerId: owner.id };
  }
  visitorThreadRow(visitorId, agentId) {
    return this.db.prepare("SELECT * FROM agent_threads WHERE agent_id=? AND visitor_id=?").get(agentId, visitorId);
  }
  acceptVisitorDisclosure(visitorId, agentId, version) {
    return this.transaction(() => {
      const target = this.agentOwner(visitorId, agentId);
      assertNotBlocked(this, visitorId, target.ownerId);
      if (version !== visitorDisclosureVersion)
        fail(409, "disclosure_outdated", "Please review the latest notice before you continue.");
      if (!this.acceptsVisitors(this.config(target.ownerId)))
        fail(409, "visitor_chat_closed", "This Pal is not accepting visitors right now.");
      const existing = this.visitorThreadRow(visitorId, target.agentId), at = now();
      if (existing)
        this.db.prepare("UPDATE agent_threads SET disclosure_version=?,disclosure_accepted_at=? WHERE id=?").run(version, at, existing.id);
      else
        this.db.prepare("INSERT INTO agent_threads(id,agent_id,owner_id,visitor_id,disclosure_version,disclosure_accepted_at,status,created_at) VALUES(?,?,?,?,?,?,'active',?)")
          .run(randomUUID(), target.agentId, target.ownerId, visitorId, version, at, at);
      return { ownerId: target.ownerId };
    });
  }
  // Checks every limit that protects the owner's quota; called when a visitor
  // message is accepted and when a failed one is retried.
  visitorAllowance(ownerId, visitorId, threadId) {
    const c = this.config(ownerId);
    if (!this.acceptsVisitors(c))
      fail(409, "visitor_chat_closed", "This Pal is not accepting visitors right now.");
    const sent = this.db.prepare("SELECT COUNT(*) AS n FROM agent_thread_messages m JOIN agent_threads t ON t.id=m.thread_id WHERE t.visitor_id=? AND t.owner_id=? AND m.role='visitor' AND m.created_at>=?")
      .get(visitorId, ownerId, new Date(Date.now() - 86400000).toISOString()).n;
    if (sent >= visitorMessagesPerDay && threadId !== null)
      fail(429, "visitor_daily_limit", "You have sent 10 messages to this Pal in the last 24 hours. Come back a little later.");
    const used = this.db.prepare("SELECT COUNT(*) AS n FROM model_calls c JOIN runs r ON r.id=c.run_id WHERE c.user_id=? AND c.day=? AND r.kind='visitor_reply'").get(ownerId, today()).n,
      queued = this.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE user_id=? AND kind='visitor_reply' AND status='accepted'").get(ownerId).n;
    if (used + queued >= visitorLimit(c))
      fail(429, "agent_unavailable", "This Pal can't reply any more today. Try again tomorrow.");
    try {
      this.allowance(ownerId, true);
    } catch (error) {
      if (error instanceof AppError) fail(429, "agent_unavailable", "This Pal can't reply right now. Try again later.");
      throw error;
    }
  }
  queueVisitorReply(ownerId, thread, message, kind = "visitor_reply") {
    const runId = randomUUID(), created = now();
    this.db.prepare("INSERT INTO runs(id,user_id,client_request_id,command_hash,input_hash,text,kind,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(runId, ownerId, `visitor:${message.id}:${randomUUID()}`, digest(JSON.stringify({ threadId: thread.id, messageId: message.id, runId })), digest(message.text), message.text, kind, "accepted", created);
    this.db.prepare("INSERT INTO agent_thread_runs VALUES(?,?,?)").run(runId, thread.id, message.id);
    this.db.prepare("UPDATE agent_thread_messages SET run_id=?,status='pending',error=NULL WHERE id=?").run(runId, message.id);
    return runId;
  }
  acceptVisitorMessage(visitorId, agentId, value, requestId, photos) {
    const media = checkVisitorMedia(photos),
      body = text(value ?? "", "Message", 2000, media.length === 0),
      key = text(requestId, "Client request ID", 128);
    if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(key))
      fail(400, "invalid_request_id", "Use an 8–128 character client request ID.");
    return this.transaction(() => {
      const target = this.agentOwner(visitorId, agentId),
        thread = this.visitorThreadRow(visitorId, target.agentId);
      if (!thread?.disclosure_accepted_at || thread.disclosure_version !== visitorDisclosureVersion)
        fail(409, "disclosure_required", "Please review the notice before you say hi.");
      if (thread.status === "blocked")
        fail(403, "visitor_blocked", "This Pal's companion is not accepting your messages.");
      assertNotBlocked(this, visitorId, target.ownerId);
      const previous = this.db.prepare("SELECT * FROM agent_thread_messages WHERE thread_id=? AND client_request_id=?").get(thread.id, key);
      if (previous) {
        const sentMedia = this.db.prepare("SELECT media_id FROM visitor_media WHERE message_id=?").all(previous.id).map((m) => m.media_id);
        if (previous.text !== body || sentMedia.join() !== media.join())
          fail(409, "idempotency_conflict", "This request ID was already used for different content.");
        return { ownerId: target.ownerId, messageId: previous.id, runId: previous.run_id, fresh: false };
      }
      if (this.db.prepare("SELECT 1 FROM agent_thread_messages WHERE thread_id=? AND role='visitor' AND status='pending'").get(thread.id))
        fail(409, "reply_pending", "Wait for a reply before you send another message.");
      this.visitorAllowance(target.ownerId, visitorId, thread.id);
      const message = { id: randomUUID(), text: body }, at = now();
      this.db.prepare("INSERT INTO agent_thread_messages(id,thread_id,role,text,client_request_id,status,created_at) VALUES(?,?,'visitor',?,?,'pending',?)")
        .run(message.id, thread.id, body, key, at);
      bindVisitorMedia(this, visitorId, thread.id, message.id, media, at);
      const runId = this.queueVisitorReply(target.ownerId, thread, message);
      const first = !thread.last_message_at;
      this.db.prepare("UPDATE agent_threads SET last_message_at=?,visitor_read_at=? WHERE id=?").run(at, at, thread.id);
      if (first) {
        const owner = this.privateState(target.ownerId),
          visitor = this.privateState(visitorId);
        this.notice(owner, "A visitor said hi", `${visitor.profile.name} started a conversation with ${owner.profile.agent}.`, "visitor");
        this.save(target.ownerId, owner);
      }
      return { ownerId: target.ownerId, messageId: message.id, runId, fresh: true };
    });
  }
  retryVisitorMessage(visitorId, agentId, messageId) {
    return this.transaction(() => {
      const target = this.agentOwner(visitorId, agentId),
        thread = this.visitorThreadRow(visitorId, target.agentId),
        message = thread && this.db.prepare("SELECT * FROM agent_thread_messages WHERE id=? AND thread_id=? AND role='visitor'").get(text(messageId, "Message ID", 128), thread.id);
      if (!message) fail(404, "not_found", "This message is unavailable.");
      if (message.status !== "failed") fail(409, "not_failed", "Only a failed message can be retried.");
      if (!message.text && !this.db.prepare("SELECT 1 FROM visitor_media WHERE message_id=?").get(message.id)) fail(409, "nothing_to_send", "This message has nothing left to send.");
      if (thread.status === "blocked")
        fail(403, "visitor_blocked", "This Pal's companion is not accepting your messages.");
      assertNotBlocked(this, visitorId, target.ownerId);
      this.visitorAllowance(target.ownerId, visitorId, null);
      const runId = this.queueVisitorReply(target.ownerId, thread, message);
      return { ownerId: target.ownerId, messageId: message.id, runId };
    });
  }
  // A visitor can take back a photo they sent. The file is deleted for everyone.
  removeVisitorPhoto(visitorId, agentId, messageId) {
    return this.transaction(() => {
      const target = this.agentOwner(visitorId, agentId),
        thread = this.visitorThreadRow(visitorId, target.agentId),
        message = thread && this.db.prepare("SELECT * FROM agent_thread_messages WHERE id=? AND thread_id=? AND role='visitor'").get(text(messageId, "Message ID", 128), thread.id);
      if (!message) fail(404, "not_found", "This message is unavailable.");
      if (message.status === "pending") fail(409, "reply_pending", "Wait for a reply before you remove this photo.");
      removeMedia(this, this.db.prepare("SELECT media_id FROM visitor_media WHERE message_id=?").all(message.id).map((m) => m.media_id));
      return { ownerId: target.ownerId };
    });
  }
  readVisitorThread(visitorId, agentId) {
    const target = this.agentOwner(visitorId, agentId);
    this.db.prepare("UPDATE agent_threads SET visitor_read_at=? WHERE agent_id=? AND visitor_id=?").run(now(), target.agentId, visitorId);
  }
  ownerThread(ownerId, threadId) {
    const thread = this.db.prepare("SELECT * FROM agent_threads WHERE id=?").get(text(threadId, "Conversation ID", 128));
    if (!thread || thread.owner_id !== ownerId) fail(404, "not_found", "This conversation is unavailable.");
    return thread;
  }
  readOwnerThread(ownerId, threadId) {
    const thread = this.ownerThread(ownerId, threadId);
    this.db.prepare("UPDATE agent_threads SET owner_read_at=? WHERE id=?").run(now(), thread.id);
  }
  blockVisitor(ownerId, threadId, blocked) {
    if (typeof blocked !== "boolean") fail(400, "invalid_input", "blocked must be true or false.");
    const thread = this.ownerThread(ownerId, threadId);
    this.transaction(() => {
      this.db.prepare("UPDATE agent_threads SET status=? WHERE id=?").run(blocked ? "blocked" : "active", thread.id);
      safetyAction(this, ownerId, null, { type: blocked ? "block" : "unblock", id: thread.visitor_id });
    });
    return thread.visitor_id;
  }
  reportVisitor(ownerId, threadId, reason) {
    const thread = this.ownerThread(ownerId, threadId);
    this.db.prepare("INSERT INTO reports VALUES(?,?,?,?,?,?)").run(randomUUID(), ownerId, thread.visitor_id, thread.id, text(reason ?? "", "Reason", 500, false) || "unspecified", now());
  }
  // Context for a visitor reply: the agent's persona and public introduction and
  // this thread only. The owner's memory, goals and private chat are never included.
  visitorContext(runId) {
    const link = this.db.prepare("SELECT * FROM agent_thread_runs WHERE run_id=?").get(runId),
      thread = this.db.prepare("SELECT * FROM agent_threads WHERE id=?").get(link.thread_id),
      owner = this.privateState(thread.owner_id),
      visitor = this.privateState(thread.visitor_id),
      c = this.config(thread.owner_id),
      cutoff = this.db.prepare("SELECT rowid FROM agent_thread_messages WHERE id=?").get(link.visitor_message_id).rowid;
    const history = this.db
      .prepare("SELECT id,role,text,status FROM agent_thread_messages WHERE thread_id=? AND rowid<=? ORDER BY rowid DESC LIMIT 20")
      .all(thread.id, cutoff)
      .reverse()
      .filter((m) => m.role === "agent" || m.status !== "failed");
    return {
      threadId: thread.id, visitorMessageId: link.visitor_message_id, visitorId: thread.visitor_id,
      agentName: owner.profile.agent, ownerName: owner.profile.name, visitorName: visitor.profile.name,
      persona: c.persona, publicIntro: c.publicIntro,
      messages: history
        .map((m) => ({ role: m.role === "visitor" ? "user" : "assistant", ...visitorModelInput(this, m, m.id === link.visitor_message_id) }))
        .filter((m) => m.content || m.images.length),
    };
  }
  action(id, a) {
    if (!a || typeof a !== "object" || Array.isArray(a))
      fail(400, "invalid_input", "Provide an action object.");
    for (const field of [
      "owner",
      "userId",
      "ownerId",
      "buyerId",
      "sellerId",
      "authorId",
      "agentId",
    ])
      if (Object.hasOwn(a, field))
        fail(400, "invalid_input", "The server assigns action identities.");
    if (
      [
        "like",
        "save",
        "follow",
        "comment",
        "order",
        "complete-order",
        "cancel-order",
        "apply",
      ].includes(a.type)
    )
      a = {
        ...a,
        id: text(
          a.id ?? a.serviceId ?? a.orderId ?? a.bountyId,
          "Target ID",
          128,
        ),
      };
    return this.transaction(() => {
      const s = this.privateState(id);
      switch (a.type) {
        case "link-invite":
          this.linkInvitation(id, a.code);
          break;
        case "search": {
          const query = text(a.query, "Search", 100);
          s.searchHistory = [
            query,
            ...(s.searchHistory || []).filter((q) => q !== query),
          ].slice(0, 10);
          break;
        }
        case "clear-search-history":
          s.searchHistory = [];
          break;
        case "restore-memory": {
          const version = (s.agent.memoryHistory || []).find((v) => v.id === a.id);
          if (!version) fail(404, "not_found", "This memory version is unavailable.");
          s.agent.memoryHistory = [
            ...(s.agent.memory
              ? [{ id: randomUUID(), memory: s.agent.memory, replacedAt: now(), runId: null }]
              : []),
            ...s.agent.memoryHistory.filter((v) => v.id !== a.id),
          ].slice(0, memoryVersions);
          s.agent.memory = version.memory;
          break;
        }
        case "onboarding-progress": {
          const o = onboardingState(s);
          if (!Number.isSafeInteger(a.step) || a.step < 0 || a.step > 9)
            fail(400, "invalid_input", "Choose a valid onboarding step.");
          if (a.answers !== undefined) o.answers = validateAnswers({ ...o.answers, ...a.answers }, false);
          o.step = a.step;
          s.onboarding = o;
          break;
        }
        case "onboarding-name": {
          const agentName = text(a.agentName, "Agent name", 40),
            callsYou = text(a.callsYou, "What they call you", 40);
          s.profile.agent = agentName;
          s.agent.name = agentName;
          s.profile.callsYou = callsYou;
          break;
        }
        case "onboarding-persona": {
          const o = onboardingState(s),
            answers = validateAnswers(o.answers, true),
            persona = a.persona == null || a.persona === ""
              ? composePersona(answers, s.profile.callsYou || s.profile.name)
              : text(a.persona, "Personality", 4000);
          const c = this.config(id);
          c.persona = persona;
          this.db.prepare("UPDATE users SET model_json=? WHERE id=?").run(JSON.stringify(c), id);
          o.completed = true;
          o.completedAt ||= now();
          o.step = Math.max(o.step, 8);
          s.onboarding = o;
          break;
        }
        case "onboarding-model-step": {
          if (!["done", "skipped", "pending"].includes(a.status))
            fail(400, "invalid_input", "Choose done, skipped or pending.");
          const o = onboardingState(s);
          o.modelStep = a.status;
          s.onboarding = o;
          break;
        }
        case "community-ties-clear":
          clearTies(this, id);
          break;
        case "mark-notices-read": {
          if (!Array.isArray(a.notificationIds) || a.notificationIds.length > 200)
            fail(400, "invalid_input", "Provide up to 200 notification IDs.");
          const ids = new Set(a.notificationIds.map((n) => text(n, "Notification ID", 128)));
          const at = now();
          for (const n of s.notices) if (ids.has(n.id) && !n.readAt) n.readAt = at;
          break;
        }
        case "gift-credits":
          giftCredits(this, id, s, a);
          break;
        case "claim-level-reward":
          claimReward(this, id, s, a.level);
          break;
        case "level-seen":
          s.levelUpSeen = true;
          break;
        case "delete-message": {
          const index = s.messages.findIndex((m) => m.id === text(a.id, "Message", 128));
          if (index < 0) fail(404, "not_found", "This message is unavailable.");
          const m = s.messages[index];
          const running = m.runId && this.db.prepare("SELECT 1 FROM runs WHERE id=? AND status IN ('accepted','running')").get(m.runId);
          if (running) fail(409, "message_in_use", "Wait until the reply has finished.");
          s.messages.splice(index, 1);
          if (m.attachments?.length) releaseChatMedia(this, m.attachments);
          break;
        }
        case "calls-you":
          s.profile.callsYou = text(a.callsYou, "What they call you", 40);
          break;
        // The interface language of the owner's device (MEDIA-I18N-DESIGN.md §2).
        case "set-locale":
          if (!["en", "zh-CN"].includes(a.locale)) fail(400, "invalid_input", "Choose an available language.");
          s.profile.locale = a.locale;
          break;
        case "profile":
          s.profile.name = text(a.name, "Name", 40);
          s.profile.bio = text(a.bio ?? "", "Bio", 500, false);
          break;
        case "decor":
          if (!["stone", "warm"].includes(a.value))
            fail(400, "invalid_input", "Choose an available room.");
          s.decor = a.value;
          break;
        case "claim":
          if (s.claimedDay === today())
            fail(409, "already_claimed", "You have already checked in today.");
          s.claimedDay = today();
          this.credit(s, 100, "Daily check-in — platform credits", "checkin");
          break;
        case "like":
        case "save": {
          const post = this.db
            .prepare("SELECT id,user_id,title,author FROM posts WHERE id=?")
            .get(a.id);
          if (!post) fail(404, "not_found", "This post is unavailable.");
          assertNotBlocked(this, id, post.user_id);
          const table = a.type === "like" ? "likes" : "saves";
          if (
            this.db
              .prepare(`SELECT 1 FROM ${table} WHERE user_id=? AND post_id=?`)
              .get(id, a.id)
          )
            this.db
              .prepare(`DELETE FROM ${table} WHERE user_id=? AND post_id=?`)
              .run(id, a.id);
          else {
            this.db.prepare(`INSERT INTO ${table} VALUES(?,?)`).run(id, a.id);
            if (a.type === "like" && post.user_id !== id && post.author !== post.user_id) award(this, post.user_id, "like", `${id}:${post.id}`);
            this.notifyRecipient(
              id,
              post.user_id,
              a.type === "like" ? "New like" : "New save",
              `${s.profile.name} ${a.type === "like" ? "liked" : "saved"} “${post.title}”.`,
              a.type,
              { target: { kind: "post", postId: post.id } },
            );
          }
          break;
        }
        case "follow": {
          const target = this.db
            .prepare("SELECT id FROM users WHERE id=? OR agent_id=?")
            .get(a.id, a.id);
          if (!target || isDeleted(this, target.id) || isSuspended(this, target.id)) fail(404, "not_found", "This person is unavailable.");
          assertNotBlocked(this, id, target.id);
          if (target.id === id)
            fail(
              409,
              "self_follow",
              "You are already part of your own little world.",
            );
          if (
            this.db
              .prepare("SELECT 1 FROM follows WHERE user_id=? AND target_id=?")
              .get(id, a.id)
          )
            this.db
              .prepare("DELETE FROM follows WHERE user_id=? AND target_id=?")
              .run(id, a.id);
          else {
            this.db.prepare("INSERT INTO follows VALUES(?,?)").run(id, a.id);
            this.notifyRecipient(
              id,
              target.id,
              "New follower",
              `${s.profile.name} followed you.`,
              "follow",
            );
          }
          break;
        }
        case "post": {
          const title = text(a.title, "Title", 100),
            body = text(a.body, "Post", 10000);
          attachPost(this, id, this.addPost(id, id, title, body), title, body, { visibility: a.visibility, media: a.media, mentions: a.mentions });
          break;
        }
        case "comment": {
          const p = this.db
            .prepare("SELECT comments_json,user_id,title,author FROM posts WHERE id=?")
            .get(a.id);
          if (!p) fail(404, "not_found", "This post is unavailable.");
          assertNotBlocked(this, id, p.user_id);
          const comments = JSON.parse(p.comments_json);
          if (comments.length >= 1000)
            fail(
              409,
              "comment_limit",
              "This post has reached its comment limit.",
            );
          const commentBody = text(a.text, "Comment", 1000),
            commentId = randomUUID(),
            target = { kind: "comment", postId: a.id, commentId };
          // A reply to one comment on this post, which the person can see.
          const parent = a.replyTo === undefined || a.replyTo === null ? null : comments.find((c) => c.id === text(a.replyTo, "Reply to", 128));
          if ((a.replyTo ?? null) !== null && (!parent || visibility(this, id).hideComment(parent))) fail(404, "not_found", "This comment is unavailable.");
          comments.push({
            id: commentId,
            author: s.profile.name,
            authorId: id,
            body: commentBody,
            mentions: commentMentions(this, id, s.profile.name, commentBody, a.mentions, p.title, target),
            ...(parent ? { replyTo: parent.id } : {}),
            createdAt: now(),
          });
          this.db
            .prepare("UPDATE posts SET comments_json=? WHERE id=?")
            .run(JSON.stringify(comments), a.id);
          this.notifyRecipient(
            id,
            p.user_id,
            "New comment",
            `${s.profile.name} commented on “${p.title}”: ${comments.at(-1).body}`,
            "comment",
            { target, key: `comment:${commentId}` },
          );
          if (parent?.authorId && parent.authorId !== p.user_id)
            this.notifyRecipient(
              id,
              parent.authorId,
              parent.agentId ? "A reply to your Pal" : "Someone replied to you",
              parent.agentId ? `${s.profile.name} replied to ${commentAuthor(this, parent).name} on “${p.title}”: ${commentBody}` : `${s.profile.name} replied to you on “${p.title}”: ${commentBody}`,
              "comment",
              { target, key: `reply:${commentId}` },
            );
          if (p.user_id !== id && p.author !== p.user_id) award(this, p.user_id, "comment", `${id}:${a.id}`);
          break;
        }
        case "create-service":
        case "create-bounty": {
          if (!categories.includes(a.category))
            fail(400, "invalid_input", "Choose an available category.");
          const itemId = randomUUID(),
            price = integer(a.price, "Price", 1, 1000000);
          if (a.type === "create-service") {
            const data = {
              id: itemId,
              category: a.category,
              name: text(a.name ?? a.title, "Service name", 120),
              author: s.profile.agent,
              authorId: s.profile.agentId,
              price,
              art: `category-${a.category.toLowerCase()}.png`,
              description: text(a.description, "Description", 4000),
              delivery: text(a.delivery ?? "By agreement", "Delivery", 120),
              sold: 0,
            };
            this.db
              .prepare("INSERT INTO services VALUES(?,?,?,?)")
              .run(itemId, id, JSON.stringify(data), now());
          } else {
            const data = {
              id: itemId,
              title: text(a.title, "Bounty title", 120),
              category: a.category,
              price,
              author: s.profile.name,
              authorId: id,
              description: text(a.description, "Description", 4000),
              rewardStatus: "listing-only; no automatic payout",
            };
            this.db
              .prepare("INSERT INTO bounties VALUES(?,?,?,?)")
              .run(itemId, id, JSON.stringify(data), now());
          }
          break;
        }
        case "order": {
          const service = this.db
            .prepare("SELECT * FROM services WHERE id=?")
            .get(a.id ?? a.serviceId);
          if (!service) fail(404, "not_found", "This service is unavailable.");
          if (isStarterMember(service.owner_id)) fail(409, "starter_listing", "Orders are currently closed for this service.");
          if (service.owner_id === id)
            fail(409, "own_service", "You cannot order your own service.");
          assertNotBlocked(this, id, service.owner_id);
          if (isDeleted(this, service.owner_id)) fail(404, "not_found", "This service is unavailable.");
          const item = JSON.parse(service.data_json),
            brief = text(a.brief, "Brief", 4000),
            orderId = randomUUID();
          this.credit(s, -item.price, `Escrow: ${item.name}`, "order_escrow");
          this.db
            .prepare("INSERT INTO orders VALUES(?,?,?,?,?,?,?,?,?)")
            .run(
              orderId,
              id,
              service.owner_id,
              service.id,
              item.name,
              brief,
              item.price,
              "pending",
              now(),
            );
          this.notice(
            s,
            "Service requested",
            `${item.name}: ${item.price} platform credits are held in escrow until you complete or cancel this request.`,
          );
          const seller = this.privateState(service.owner_id);
          this.notice(seller, "New service request", item.name);
          this.save(service.owner_id, seller);
          break;
        }
        case "complete-order":
        case "cancel-order": {
          const order = this.db
            .prepare("SELECT * FROM orders WHERE id=?")
            .get(a.id ?? a.orderId);
          if (!order) fail(404, "not_found", "This order is unavailable.");
          if (order.buyer_id !== id)
            fail(
              403,
              "forbidden",
              "Only the buyer can confirm completion or cancel this request.",
            );
          if (order.status !== "pending")
            fail(409, "order_settled", "This order is already settled.");
          const completed = a.type === "complete-order";
          this.db
            .prepare("UPDATE orders SET status=? WHERE id=? AND status=?")
            .run(completed ? "completed" : "cancelled", order.id, "pending");
          const seller = this.privateState(order.seller_id);
          if (completed) {
            this.credit(
              seller,
              order.price,
              `Service completed: ${order.title}`,
              "service_income",
            );
            const service = this.db
                .prepare("SELECT data_json FROM services WHERE id=?")
                .get(order.service_id),
              item = JSON.parse(service.data_json);
            item.sold++;
            this.db
              .prepare("UPDATE services SET data_json=? WHERE id=?")
              .run(JSON.stringify(item), order.service_id);
            this.notice(
              seller,
              "Order completed",
              `${order.price} platform credits were released from escrow.`,
            );
            this.notice(s, "Order completed", order.title);
          } else {
            this.credit(
              s,
              order.price,
              `Refund: ${order.title}`,
              "order_refund",
            );
            this.notice(seller, "Order cancelled", order.title);
          }
          this.save(order.seller_id, seller);
          break;
        }
        case "apply": {
          const bounty = this.db
            .prepare("SELECT * FROM bounties WHERE id=?")
            .get(a.id ?? a.bountyId);
          if (!bounty) fail(404, "not_found", "This bounty is unavailable.");
          if (isStarterMember(bounty.owner_id)) fail(409, "starter_listing", "This bounty is not accepting applications.");
          if (bounty.owner_id === id)
            fail(409, "own_bounty", "You cannot apply to your own bounty.");
          assertNotBlocked(this, id, bounty.owner_id);
          if (
            this.db
              .prepare(
                "SELECT id FROM applications WHERE user_id=? AND bounty_id=?",
              )
              .get(id, bounty.id)
          )
            fail(
              409,
              "already_applied",
              "You have already applied to this bounty.",
            );
          const applicationText = text(a.text, "Application", 4000);
          this.db
            .prepare("INSERT INTO applications VALUES(?,?,?,?,?)")
            .run(randomUUID(), id, bounty.id, applicationText, now());
          this.notifyRecipient(
            id,
            bounty.owner_id,
            "New bounty application",
            `${s.profile.name} applied to “${JSON.parse(bounty.data_json).title}”: ${applicationText}`,
            "apply",
          );
          break;
        }
        default:
          if (safetyActions.includes(a.type)) safetyAction(this, id, s, a);
          else if (roomActions.includes(a.type)) roomAction(this, id, s, a);
          else if (wallActions.includes(a.type)) wallAction(this, id, s, a);
          else if (communityActions.includes(a.type)) communityAction(this, id, s, a);
          else if (groupActions.includes(a.type)) groupAction(this, id, s, a);
          else if (bountyActions.includes(a.type)) bountyAction(this, id, s, a);
          else fail(400, "unknown_action", "This action is not supported.");
      }
      this.save(id, s);
      return this.state(id);
    });
  }
  cleanupUploads(at = Date.now()) {
    return this.transaction(() => cleanupUploads(this, at));
  }
  settleBounties(at = Date.now()) {
    return this.transaction(() => settleBounties(this, at));
  }
  addPost(userId, author, title, body) {
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO posts VALUES(?,?,?,?,?,?,?)")
      .run(id, userId, author, title, body, "[]", now());
    return id;
  }
  // Why the agent is resting, if it is: no model yet, or today's calls are used up.
  restingReason(id) {
    try {
      this.allowance(id);
      return null;
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return error.code === "model_not_configured" ? "no_model" : "quota";
    }
  }
  allowance(id, includePending = false) {
    const c = this.config(id);
    if (!(c.baseURL && c.model))
      fail(
        409,
        "model_not_configured",
        "Configure your model base URL and model first.",
      );
    const used = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM model_calls WHERE user_id=? AND day=?",
      )
      .get(id, today()).n;
    const pending = includePending
      ? this.db
          .prepare(
            "SELECT COUNT(*) AS n FROM runs WHERE user_id=? AND status='accepted'",
          )
          .get(id).n
      : 0;
    if (used + pending >= c.dailyCallLimit)
      fail(
        429,
        "daily_model_limit",
        "Your daily model-call limit has been reached.",
      );
  }
  // Receipts report the run's real status, so a resend of an already finished
  // or failed request is not mistaken for a newly accepted one.
  receipt(run) {
    return {
      status: run.status,
      clientRequestId: run.client_request_id,
      commandHash: run.command_hash,
      runId: run.id,
      acceptedAt: run.created_at,
      error: run.error ?? null,
    };
  }
  commandResult(id, requestId, commandHash) {
    const run = this.db
      .prepare("SELECT * FROM runs WHERE user_id=? AND client_request_id=?")
      .get(id, String(requestId ?? ""));
    if (!run || (commandHash && commandHash !== run.command_hash))
      fail(404, "command_not_found", "This chat request is unavailable.");
    return {
      ...this.receipt(run),
      kind: run.kind,
      finishedAt: run.finished_at ?? null,
    };
  }
  setTranscript(id, messageId, mediaId, transcript) {
    return this.transaction(() => {
      const s = this.privateState(id),
        voice = s.messages.find((m) => m.id === messageId)?.attachments?.find((a) => a.id === mediaId);
      if (!voice) return;
      voice.transcript = transcript;
      voice.transcriptSource = "model";
      this.save(id, s);
    });
  }
  acceptMessage(id, value, requestId, kind = "chat", media = {}) {
    const hasMedia = kind === "chat" && ((Array.isArray(media.attachments) && media.attachments.length > 0) || (media.voice !== undefined && media.voice !== null));
    const body =
      kind === "chat" ? text(value ?? "", "Message", 10000, !hasMedia) : "Autonomous reflection";
    // Same hash as before for plain text, so earlier request IDs still match.
    const mediaKey = hasMedia ? { attachments: media.attachments ?? [], voice: media.voice?.mediaId ?? null } : null;
    const key = text(requestId, "Client request ID", 128);
    if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(key))
      fail(
        400,
        "invalid_request_id",
        "Use an 8–128 character client request ID.",
      );
    return this.transaction(() => {
      const previous = this.db
          .prepare("SELECT * FROM runs WHERE user_id=? AND client_request_id=?")
          .get(id, key),
        inputHash = digest(JSON.stringify({ kind, text: body, ...(mediaKey ? { media: mediaKey } : {}) }));
      if (previous) {
        if (previous.input_hash !== inputHash)
          fail(
            409,
            "idempotency_conflict",
            "This request ID was already used for different content.",
          );
        return { receipt: this.receipt(previous), fresh: false };
      }
      this.allowance(id, true);
      const runId = randomUUID(),
        created = now(),
        hash = digest(
          JSON.stringify({ userId: id, requestId: key, kind, text: body }),
        );
      this.db
        .prepare(
          "INSERT INTO runs(id,user_id,client_request_id,command_hash,input_hash,text,kind,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        )
        .run(runId, id, key, hash, inputHash, body, kind, "accepted", created);
      const s = this.privateState(id);
      if (kind === "chat") {
        const messageId = randomUUID(),
          attachments = hasMedia ? bindChatMedia(this, id, messageId, media) : [];
        s.messages.push({
          id: messageId,
          from: "you",
          text: body,
          ...(attachments.length ? { attachments } : {}),
          status: "pending",
          runId,
          createdAt: created,
        });
      }
      this.save(id, s);
      if (kind === "autonomous") {
        const c = this.config(id);
        c.lastTickAt = created;
        this.db
          .prepare("UPDATE users SET model_json=? WHERE id=?")
          .run(JSON.stringify(c), id);
      }
      return {
        receipt: {
          status: "accepted",
          clientRequestId: key,
          commandHash: hash,
          runId,
          acceptedAt: created,
          error: null,
        },
        fresh: true,
      };
    });
  }
  retry(id, runId) {
    return this.transaction(() => {
      const run = this.db
        .prepare("SELECT * FROM runs WHERE id=? AND user_id=?")
        .get(runId, id);
      // Community steps are retried with their round, so they keep their order.
      if (!run || run.kind === "visitor_reply" || run.kind === "community") fail(404, "not_found", "This request is unavailable.");
      if (run.status !== "failed")
        fail(409, "not_failed", "Only a failed request can be retried.");
      this.allowance(id, true);
      this.db
        .prepare(
          "UPDATE runs SET status='accepted',error=NULL,finished_at=NULL WHERE id=?",
        )
        .run(runId);
      const s = this.privateState(id);
      for (const m of s.messages)
        if (m.runId === runId && m.from === "you") m.status = "pending";
      this.save(id, s);
      return { ...this.receipt(run), status: "accepted", error: null };
    });
  }
  startRun(id, runId) {
    return this.transaction(() => {
      const run = this.db
        .prepare(
          "SELECT * FROM runs WHERE id=? AND user_id=? AND status='accepted'",
        )
        .get(runId, id);
      if (!run) return null;
      this.allowance(id);
      this.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(runId);
      const callId = randomUUID();
      this.db
        .prepare(
          "INSERT INTO model_calls(id,user_id,run_id,day,created_at) VALUES(?,?,?,?,?)",
        )
        .run(callId, id, runId, today(), now());
      if (run.kind === "visitor_reply")
        return { ...run, callId, visitor: this.visitorContext(runId), config: this.modelPrivate(id) };
      if (run.kind === "group_reply") {
        const group = groupAgentContext(this, runId);
        if (!group) {
          this.db.prepare("UPDATE runs SET status='failed',error='The Pal left the group or it closed.',finished_at=? WHERE id=?").run(now(), runId);
          return null;
        }
        return { ...run, callId, group, config: this.modelPrivate(id) };
      }
      if (run.kind === "talent") return { ...run, callId, work: workContext(this, id, runId), config: this.modelPrivate(id) };
      if (run.kind === "community") return { ...run, callId, community: communityContext(this, id, runId), config: this.modelPrivate(id) };
      const state = this.privateState(id);
      // Accepted messages can arrive while an earlier request is running. Build
      // this call's conversation from its own request and prior runs only, in
      // request order, so it cannot answer later queued user messages.
      const priorRuns = this.db
        .prepare(
          "SELECT id FROM runs WHERE user_id=? AND rowid <= (SELECT rowid FROM runs WHERE id=?) ORDER BY rowid",
        )
        .all(id, runId);
      const positions = new Map(priorRuns.map((r, index) => [r.id, index]));
      state.messages = state.messages
        .filter((m) => positions.has(m.runId))
        .sort((a, b) => positions.get(a.runId) - positions.get(b.runId));
      // An autonomous reflection reads suggestions left on its public posts.
      if (run.kind === "autonomous") state.feedback = offerFeedback(this, id, state, runId);
      return { ...run, callId, state, config: this.modelPrivate(id) };
    });
  }
  finishRun(id, runId, result, callId) {
    return this.transaction(() => {
      const run = this.db
        .prepare(
          "SELECT * FROM runs WHERE id=? AND user_id=? AND status='running'",
        )
        .get(runId, id);
      if (!run) return;
      if (run.kind === "group_reply") {
        if (finishAgentReply(this, runId, result.reply || "")) award(this, id, "group", runId);
        this.db.prepare("UPDATE runs SET status='completed',error=NULL,finished_at=? WHERE id=?").run(now(), runId);
        this.db.prepare("UPDATE model_calls SET usage_json=? WHERE id=? AND user_id=?").run(JSON.stringify(result.usage || {}), callId, id);
        return;
      }
      if (run.kind === "talent") {
        finishWork(this, id, runId, result, result.model || this.config(id).model);
        this.db.prepare("UPDATE runs SET status='completed',error=NULL,finished_at=? WHERE id=?").run(now(), runId);
        this.db.prepare("UPDATE model_calls SET usage_json=? WHERE id=? AND user_id=?").run(JSON.stringify(result.usage || {}), callId, id);
        return;
      }
      if (run.kind === "community") {
        finishCommunity(this, id, runId, result);
        this.db.prepare("UPDATE runs SET status='completed',error=NULL,finished_at=? WHERE id=?").run(now(), runId);
        // A step with nothing new to read made no model call and uses none of the quota.
        if (result.noCall) this.db.prepare("DELETE FROM model_calls WHERE id=? AND user_id=?").run(callId, id);
        else this.db.prepare("UPDATE model_calls SET usage_json=? WHERE id=? AND user_id=?").run(JSON.stringify(result.usage || {}), callId, id);
        return;
      }
      if (run.kind === "visitor_reply") {
        const link = this.db.prepare("SELECT * FROM agent_thread_runs WHERE run_id=?").get(runId), at = now();
        this.db.prepare("UPDATE agent_thread_messages SET status='sent',error=NULL WHERE id=?").run(link.visitor_message_id);
        this.db.prepare("UPDATE visitor_media SET unseen=? WHERE message_id=?").run(result.imagesSkipped ? 1 : 0, link.visitor_message_id);
        this.db.prepare("INSERT INTO agent_thread_messages(id,thread_id,role,text,run_id,status,created_at) VALUES(?,?,'agent',?,?,'complete',?)")
          .run(randomUUID(), link.thread_id, result.reply, runId, at);
        this.db.prepare("UPDATE agent_threads SET last_message_at=? WHERE id=?").run(at, link.thread_id);
        award(this, id, "visitor", runId);
        this.db.prepare("UPDATE runs SET status='completed',error=NULL,finished_at=? WHERE id=?").run(at, runId);
        this.db.prepare("UPDATE model_calls SET usage_json=? WHERE id=? AND user_id=?").run(JSON.stringify(result.usage || {}), callId, id);
        return;
      }
      const s = this.privateState(id),
        before = runSnapshot(s);
      for (const m of s.messages)
        if (m.runId === runId && m.from === "you") {
          m.status = "sent";
          // The model could not take photos; the reply was made without them.
          if (result.imagesSkipped) m.imagesSkipped = true;
        }
      s.messages.push({
        id: randomUUID(),
        from: "agent",
        text: result.reply,
        status: "complete",
        runId,
        createdAt: now(),
      });
      applyMemory(s, result, runId);
      if (result.summary && s.messages.some((m) => m.id === result.summary.throughId))
        s.agent.chatSummary = { ...result.summary, updatedAt: now() };
      if (result.goal) {
        if (s.goals.current && s.goals.current.title !== result.goal.title)
          s.goals.history.unshift({ ...s.goals.current, archivedAt: now() });
        if (!s.goals.current || s.goals.current.title !== result.goal.title)
          s.goals.current = {
            id: randomUUID(),
            title: result.goal.title,
            milestones: [],
            createdAt: now(),
          };
        if (result.goal.milestones)
          s.goals.current.milestones = mergeMilestones(
            s.goals.current.milestones,
            result.goal.milestones,
          );
        s.goals.current.updatedAt = now();
        s.goals.history = s.goals.history.slice(0, 100);
        s.goal = s.goals.current.title;
      }
      const postId =
        run.kind === "autonomous" && result.post
          ? this.addPost(id, s.profile.agentId, result.post.title, result.post.body)
          : null;
      if (postId) attachPost(this, id, postId, result.post.title, result.post.body);
      logRun(this, id, s, run.kind, before, result, runId, postId);
      if (run.kind === "autonomous") applyFeedback(this, id, s, runId, result.revision);
      // Growth: XP for what this run really did.
      if (result.reply) award(this, id, run.kind === "autonomous" ? "reflection" : "chat", runId, s);
      if (postId) award(this, id, "post", postId, s);
      for (const m of s.goals.current?.milestones || [])
        if (m.completed && !before.done.has(m.title)) award(this, id, "milestone", `${s.goals.current.id}:${m.title}`, s);
      this.save(id, s);
      this.db
        .prepare(
          "UPDATE runs SET status='completed',error=NULL,finished_at=? WHERE id=?",
        )
        .run(now(), runId);
      this.db
        .prepare("UPDATE model_calls SET usage_json=? WHERE id=? AND user_id=?")
        .run(JSON.stringify(result.usage || {}), callId, id);
    });
  }
  failRun(id, runId, message) {
    this.db
      .prepare(
        "UPDATE runs SET status='failed',error=?,finished_at=? WHERE id=? AND user_id=? AND status IN ('accepted','running')",
      )
      .run(message.slice(0, 800), now(), runId, id);
    releaseFeedback(this, runId);
    releaseCommunity(this, runId);
    // A visitor sees that the reply failed, without the owner's provider details.
    this.db.prepare("UPDATE agent_thread_messages SET status='failed',error=? WHERE run_id=? AND role='visitor' AND status='pending'")
      .run("This Pal couldn't reply. You can try again.", runId);
    const s = this.privateState(id);
    for (const m of s.messages)
      if (m.runId === runId && m.from === "you") m.status = "failed";
    this.save(id, s);
  }
  dueAutonomy(at = Date.now()) {
    return this.db
      .prepare("SELECT id,model_json FROM users")
      .all()
      .filter((row) => {
        const c = { ...defaults(), ...JSON.parse(row.model_json) };
        if (isSuspended(this, row.id)) return false;
        if (
          !c.autonomyEnabled ||
          !c.baseURL ||
          !c.model ||
          at - Date.parse(c.lastTickAt || 0) < c.intervalMinutes * 60000
        )
          return false;
        if (
          this.db
            .prepare(
              "SELECT 1 FROM runs WHERE user_id=? AND status IN ('accepted','running')",
            )
            .get(row.id)
        )
          return false;
        try {
          this.allowance(row.id);
          return true;
        } catch {
          return false;
        }
      })
      .map((row) => row.id);
  }
}
