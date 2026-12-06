// Group chats (reconstruction/GROUPS-DESIGN.md, evidence/phase13 §6).
import { randomUUID } from "node:crypto";
import { fail, now, text } from "./store.mjs";
import { visibility as seenBy, blockedBetween, isDeleted, deletedName } from "./safety.mjs";

export const groupsSchema = `
  CREATE TABLE IF NOT EXISTS groups(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, rules TEXT NOT NULL DEFAULT '', announcement TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK(status IN ('open','closed')), created_at TEXT NOT NULL, closed_at TEXT);
  CREATE TABLE IF NOT EXISTS group_members(group_id TEXT NOT NULL REFERENCES groups(id), user_id TEXT NOT NULL REFERENCES users(id), role TEXT NOT NULL CHECK(role IN ('owner','member')), joined_at TEXT NOT NULL, last_read_at TEXT, muted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(group_id,user_id));
  CREATE TABLE IF NOT EXISTS group_invites(id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id), inviter_id TEXT NOT NULL REFERENCES users(id), invitee_id TEXT NOT NULL REFERENCES users(id), status TEXT NOT NULL CHECK(status IN ('pending','accepted','declined','expired','revoked')), created_at TEXT NOT NULL, expires_at TEXT NOT NULL, responded_at TEXT);
  CREATE TABLE IF NOT EXISTS group_messages(id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id), sender_id TEXT NOT NULL REFERENCES users(id), text TEXT NOT NULL, reply_to TEXT, mentions_json TEXT NOT NULL DEFAULT '[]', media_json TEXT NOT NULL DEFAULT '[]', client_request_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(group_id,sender_id,client_request_id));
  CREATE TABLE IF NOT EXISTS group_media(media_id TEXT PRIMARY KEY REFERENCES media(id), message_id TEXT NOT NULL REFERENCES group_messages(id));
  CREATE TABLE IF NOT EXISTS group_reports(id TEXT PRIMARY KEY, reporter_id TEXT NOT NULL REFERENCES users(id), group_id TEXT NOT NULL REFERENCES groups(id), message_id TEXT, note TEXT, status TEXT NOT NULL CHECK(status IN ('open','hidden','dismissed')), created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS group_agents(group_id TEXT NOT NULL REFERENCES groups(id), agent_id TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id), added_at TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(group_id,agent_id));
  CREATE TABLE IF NOT EXISTS group_agent_messages(message_id TEXT PRIMARY KEY REFERENCES group_messages(id), agent_id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS group_agent_runs(run_id TEXT PRIMARY KEY REFERENCES runs(id), group_id TEXT NOT NULL REFERENCES groups(id), agent_id TEXT NOT NULL, trigger_message_id TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS group_member_user ON group_members(user_id);
  CREATE INDEX IF NOT EXISTS group_invite_invitee ON group_invites(invitee_id,status);
  CREATE INDEX IF NOT EXISTS group_message_order ON group_messages(group_id,created_at);`;

export const groupActions = ["group-agent-add", "group-agent-remove", "group-agent-pause", "group-create", "group-update", "group-invite", "group-invite-respond", "group-invite-revoke", "group-send", "group-read", "group-mute", "group-leave", "group-remove", "group-transfer", "group-close", "group-report"];
export const maxMembers = 50,
  maxGroupsPerPerson = 20,
  maxCreatesPerDay = 5,
  maxMessagesPerMinute = 30,
  maxMessageImages = 4,
  inviteDays = 7,
  pageSize = 50,
  agentRepliesPerGroupDay = 20;
const day = 86400000;

const nameOf = (store, id) => (isDeleted(store, id) ? deletedName : JSON.parse(store.row(id).state_json).profile.name);
function group(store, id) {
  const g = store.db.prepare("SELECT * FROM groups WHERE id=?").get(text(id, "Group", 128));
  if (!g) fail(404, "not_found", "This group is unavailable.");
  return g;
}
const membership = (store, groupId, userId) => store.db.prepare("SELECT * FROM group_members WHERE group_id=? AND user_id=?").get(groupId, userId);
function member(store, g, userId) {
  const m = membership(store, g.id, userId);
  if (!m) fail(404, "not_found", "This group is unavailable.");
  return m;
}
const ownerOnly = (m) => m.role === "owner" || fail(403, "forbidden", "Only the group owner can do that.");
const openOnly = (g) => g.status === "open" || fail(409, "group_closed", "This group is closed.");
const memberCount = (store, groupId) => store.db.prepare("SELECT COUNT(*) AS n FROM group_members WHERE group_id=?").get(groupId).n;
const agentCount = (store, groupId) => store.db.prepare("SELECT COUNT(*) AS n FROM group_agents WHERE group_id=?").get(groupId).n;
const groupAgent = (store, groupId, agentId) => store.db.prepare("SELECT * FROM group_agents WHERE group_id=? AND agent_id=?").get(groupId, agentId);
const agentNameOf = (store, ownerId) => JSON.parse(store.row(ownerId).state_json).profile.agent;
// Agents leave with their owner.
function removeOwnersAgents(store, groupId, ownerId) {
  store.db.prepare("DELETE FROM group_agents WHERE group_id=? AND owner_id=?").run(groupId, ownerId);
}
const groupsOf = (store, userId) => store.db.prepare("SELECT COUNT(*) AS n FROM group_members m JOIN groups g ON g.id=m.group_id WHERE m.user_id=? AND g.status='open'").get(userId).n;
const notify = (store, actor, to, title, body) => {
  if (actor && actor.id === to) return store.notice(actor.state, title, body, "group");
  const st = store.privateState(to);
  store.notice(st, title, body, "group");
  store.save(to, st);
};
function fields(a, partial = false) {
  const out = {};
  if (!partial || a.name !== undefined) out.name = text(a.name, "Group name", 30);
  if (!partial || a.rules !== undefined) out.rules = text(a.rules ?? "", "Group rules", 500, false);
  if (!partial || a.announcement !== undefined) out.announcement = text(a.announcement ?? "", "Announcement", 500, false);
  return out;
}
function join(store, g, userId, role) {
  if (memberCount(store, g.id) + agentCount(store, g.id) >= maxMembers) fail(409, "group_full", `A group can have up to ${maxMembers} members.`);
  if (groupsOf(store, userId) >= maxGroupsPerPerson) fail(409, "group_membership_limit", `You can be in up to ${maxGroupsPerPerson} groups.`);
  const at = now();
  store.db.prepare("INSERT INTO group_members VALUES(?,?,?,?,?,0)").run(g.id, userId, role, at, at);
}
// The owner leaves or is deleted: the earliest member takes over, or the group closes.
function handOver(store, g, leavingId) {
  const next = store.db.prepare("SELECT user_id FROM group_members WHERE group_id=? AND user_id<>? ORDER BY joined_at LIMIT 1").get(g.id, leavingId);
  if (next) {
    store.db.prepare("UPDATE group_members SET role='owner' WHERE group_id=? AND user_id=?").run(g.id, next.user_id);
    store.db.prepare("UPDATE groups SET owner_id=? WHERE id=?").run(next.user_id, g.id);
  } else store.db.prepare("UPDATE groups SET status='closed',closed_at=? WHERE id=?").run(now(), g.id);
  return next?.user_id;
}
function leave(store, g, userId) {
  store.db.prepare("DELETE FROM group_members WHERE group_id=? AND user_id=?").run(g.id, userId);
  removeOwnersAgents(store, g.id, userId);
}
// Mentions of group members whose "@name" appears in the text.
function mentionsIn(store, g, senderId, body, mentions) {
  if (mentions === undefined) return [];
  if (!Array.isArray(mentions) || mentions.length > 10) fail(400, "invalid_input", "Mention up to 10 people.");
  const out = new Map();
  for (const raw of mentions) {
    const id = text(raw, "Mention", 128);
    const agent = groupAgent(store, g.id, id);
    if (agent) {
      const name = agentNameOf(store, agent.owner_id);
      if (body.includes("@" + name)) out.set(id, { id, name, agent: true, ownerId: agent.owner_id, paused: !!agent.paused });
      continue;
    }
    if (id === senderId || !membership(store, g.id, id)) continue;
    const name = nameOf(store, id);
    if (body.includes("@" + name)) out.set(id, { id, name });
  }
  return [...out.values()];
}

export function groupAction(store, id, s, a) {
  const actor = { id, state: s };
  switch (a.type) {
    case "group-agent-add": {
      const g = group(store, a.id);
      member(store, g, id);
      openOnly(g);
      const agentId = store.row(id).agent_id;
      if (groupAgent(store, g.id, agentId)) fail(409, "group_already_member", "Your iLander is already in this group.");
      const c = store.config(id);
      if (!(c.baseURL && c.model)) fail(409, "model_not_configured", "Connect a model so your iLander can reply in groups.");
      if (memberCount(store, g.id) + agentCount(store, g.id) >= maxMembers) fail(409, "group_full", `A group can have up to ${maxMembers} members.`);
      store.db.prepare("INSERT INTO group_agents VALUES(?,?,?,?,0)").run(g.id, agentId, id, now());
      return g.id;
    }
    case "group-agent-remove": {
      const g = group(store, a.id),
        m = member(store, g, id),
        agent = groupAgent(store, g.id, text(a.agent, "iLander", 128));
      if (!agent) fail(404, "not_found", "This iLander is not in the group.");
      if (agent.owner_id !== id && m.role !== "owner") fail(403, "forbidden", "Only its companion or the group owner can remove an iLander.");
      store.db.prepare("DELETE FROM group_agents WHERE group_id=? AND agent_id=?").run(g.id, agent.agent_id);
      if (agent.owner_id !== id) notify(store, actor, agent.owner_id, "iLander removed from a group", `${agentNameOf(store, agent.owner_id)} was removed from “${g.name}”.`);
      return g.id;
    }
    case "group-agent-pause": {
      const g = group(store, a.id);
      member(store, g, id);
      const agent = groupAgent(store, g.id, store.row(id).agent_id);
      if (!agent) fail(404, "not_found", "Your iLander is not in this group.");
      if (typeof a.paused !== "boolean") fail(400, "invalid_input", "Choose on or off.");
      store.db.prepare("UPDATE group_agents SET paused=? WHERE group_id=? AND agent_id=?").run(a.paused ? 1 : 0, g.id, agent.agent_id);
      return g.id;
    }
    case "group-create": {
      const f = fields(a);
      const created = store.db.prepare("SELECT COUNT(*) AS n FROM groups WHERE owner_id=? AND created_at>=?").get(id, new Date(Date.now() - day).toISOString()).n;
      if (created >= maxCreatesPerDay) fail(429, "group_rate_limited", `You can create up to ${maxCreatesPerDay} groups a day.`);
      const g = { id: randomUUID() };
      store.db.prepare("INSERT INTO groups(id,owner_id,name,rules,announcement,status,created_at) VALUES(?,?,?,?,?,'open',?)").run(g.id, id, f.name, f.rules, f.announcement, now());
      join(store, g, id, "owner");
      if (a.invitees !== undefined) groupAction(store, id, s, { type: "group-invite", id: g.id, invitees: a.invitees });
      return g.id;
    }
    case "group-update": {
      const g = group(store, a.id);
      ownerOnly(member(store, g, id));
      openOnly(g);
      const f = fields(a, true);
      for (const [k, v] of Object.entries(f)) store.db.prepare(`UPDATE groups SET ${k}=? WHERE id=?`).run(v, g.id);
      return g.id;
    }
    case "group-invite": {
      const g = group(store, a.id);
      member(store, g, id);
      openOnly(g);
      if (!Array.isArray(a.invitees) || !a.invitees.length || a.invitees.length > 20) fail(400, "invalid_input", "Invite 1 to 20 people at a time.");
      const inviter = nameOf(store, id);
      for (const raw of new Set(a.invitees)) {
        const row = store.db.prepare("SELECT id FROM users WHERE id=? OR agent_id=?").get(text(raw, "Person", 128), raw);
        if (!row || isDeleted(store, row.id) || blockedBetween(store, id, row.id)) fail(404, "not_found", "One of these people is unavailable.");
        if (row.id === id || membership(store, g.id, row.id)) fail(409, "group_already_member", "Someone you chose is already in this group.");
        if (store.db.prepare("SELECT 1 FROM group_invites WHERE group_id=? AND invitee_id=? AND status='pending' AND expires_at>?").get(g.id, row.id, now())) continue;
        if (store.db.prepare("SELECT 1 FROM group_invites WHERE group_id=? AND invitee_id=? AND status='declined' AND responded_at>?").get(g.id, row.id, new Date(Date.now() - day).toISOString()))
          fail(409, "group_invite_cooldown", "Someone you chose declined recently. Try again tomorrow.");
        store.db
          .prepare("INSERT INTO group_invites VALUES(?,?,?,?,'pending',?,?,NULL)")
          .run(randomUUID(), g.id, id, row.id, now(), new Date(Date.now() + inviteDays * day).toISOString());
        notify(store, actor, row.id, "Group invitation", `${inviter} invited you to “${g.name}”. Find it in your Inbox.`);
      }
      return g.id;
    }
    case "group-invite-respond": {
      const inv = store.db.prepare("SELECT * FROM group_invites WHERE id=?").get(text(a.id, "Invitation", 128));
      if (!inv || inv.invitee_id !== id) fail(404, "not_found", "This invitation is unavailable.");
      if (inv.status !== "pending") fail(409, "group_invite_already_responded", "You already answered this invitation.");
      if (inv.expires_at <= now()) {
        store.db.prepare("UPDATE group_invites SET status='expired' WHERE id=?").run(inv.id);
        fail(409, "group_invite_expired", "This invitation has expired.");
      }
      if (!["accept", "decline"].includes(a.decision)) fail(400, "invalid_input", "Choose accept or decline.");
      const g = group(store, inv.group_id);
      if (a.decision === "accept") {
        openOnly(g);
        if (blockedBetween(store, id, inv.inviter_id)) fail(403, "blocked", "You can't interact with this person right now.");
        join(store, g, id, "member");
      }
      store.db.prepare("UPDATE group_invites SET status=?,responded_at=? WHERE id=?").run(a.decision === "accept" ? "accepted" : "declined", now(), inv.id);
      return g.id;
    }
    case "group-invite-revoke": {
      const inv = store.db.prepare("SELECT * FROM group_invites WHERE id=?").get(text(a.id, "Invitation", 128));
      if (!inv || inv.status !== "pending") fail(404, "not_found", "This invitation is unavailable.");
      const g = group(store, inv.group_id),
        m = member(store, g, id);
      if (inv.inviter_id !== id && m.role !== "owner") fail(403, "forbidden", "Only the inviter or the owner can withdraw this invitation.");
      store.db.prepare("UPDATE group_invites SET status='revoked',responded_at=? WHERE id=?").run(now(), inv.id);
      return g.id;
    }
    case "group-send": {
      const g = group(store, a.id);
      member(store, g, id);
      openOnly(g);
      const key = text(a.clientRequestId, "Client request ID", 128);
      if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(key)) fail(400, "invalid_request_id", "Use an 8–128 character client request ID.");
      const body = text(a.text ?? "", "Message", 2000, false);
      const previous = store.db.prepare("SELECT * FROM group_messages WHERE group_id=? AND sender_id=? AND client_request_id=?").get(g.id, id, key);
      if (previous) {
        if (previous.text !== body) fail(409, "idempotency_conflict", "This request ID was already used for different content.");
        return previous.id;
      }
      const media = a.media ?? [];
      if (!Array.isArray(media) || media.length > maxMessageImages || new Set(media).size !== media.length) fail(400, "invalid_input", `Add up to ${maxMessageImages} images.`);
      if (!body && !media.length) fail(400, "invalid_input", "Write a message or add an image.");
      for (const mid of media) {
        const m = store.db.prepare("SELECT * FROM media WHERE id=?").get(text(mid, "Image", 128));
        if (!m || m.owner_id !== id || m.post_id || !m.mime.startsWith("image/") || store.db.prepare("SELECT 1 FROM group_media WHERE media_id=?").get(m.id) || store.db.prepare("SELECT 1 FROM chat_attachments WHERE media_id=?").get(m.id) || store.db.prepare("SELECT 1 FROM visitor_media WHERE media_id=?").get(m.id))
          fail(400, "invalid_input", "One of the images is unavailable. Upload it again.");
      }
      const recent = store.db.prepare("SELECT COUNT(*) AS n FROM group_messages WHERE sender_id=? AND created_at>=?").get(id, new Date(Date.now() - 60000).toISOString()).n;
      if (recent >= maxMessagesPerMinute) fail(429, "group_rate_limited", "You're sending messages very quickly. Take a breath and try again.");
      let replyTo = null;
      if (a.replyTo) {
        const r = store.db.prepare("SELECT id FROM group_messages WHERE id=? AND group_id=?").get(text(a.replyTo, "Reply", 128), g.id);
        if (!r) fail(404, "not_found", "The message you replied to is unavailable.");
        replyTo = r.id;
      }
      const mentions = mentionsIn(store, g, id, body, a.mentions),
        messageId = randomUUID(),
        at = now();
      store.db
        .prepare("INSERT INTO group_messages VALUES(?,?,?,?,?,?,?,?,?)")
        .run(messageId, g.id, id, body, replyTo, JSON.stringify(mentions.map(({ id: mid, name }) => ({ id: mid, name }))), JSON.stringify(media), key, at);
      for (const mid of media) store.db.prepare("INSERT INTO group_media VALUES(?,?)").run(mid, messageId);
      store.db.prepare("UPDATE group_members SET last_read_at=? WHERE group_id=? AND user_id=?").run(at, g.id, id);
      const sender = nameOf(store, id);
      for (const m of mentions.filter((x) => x.agent && !x.paused)) queueAgentReply(store, g, m, messageId, body);
      for (const m of mentions.filter((x) => !x.agent))
        if (!blockedBetween(store, id, m.id)) {
          const st = store.privateState(m.id);
          store.notice(st, "You were mentioned", `${sender} mentioned you in “${g.name}”.`, "mention");
          store.save(m.id, st);
        }
      return messageId;
    }
    case "group-read": {
      const g = group(store, a.id);
      member(store, g, id);
      store.db.prepare("UPDATE group_members SET last_read_at=? WHERE group_id=? AND user_id=?").run(now(), g.id, id);
      return g.id;
    }
    case "group-mute": {
      const g = group(store, a.id);
      member(store, g, id);
      if (typeof a.muted !== "boolean") fail(400, "invalid_input", "Choose on or off.");
      store.db.prepare("UPDATE group_members SET muted=? WHERE group_id=? AND user_id=?").run(a.muted ? 1 : 0, g.id, id);
      return g.id;
    }
    case "group-leave": {
      const g = group(store, a.id),
        m = member(store, g, id);
      if (m.role === "owner" && g.status === "open" && memberCount(store, g.id) > 1)
        fail(409, "group_owner_must_transfer", "Hand the group to another member before you leave.");
      if (m.role === "owner" && g.status === "open") store.db.prepare("UPDATE groups SET status='closed',closed_at=? WHERE id=?").run(now(), g.id);
      leave(store, g, id);
      return g.id;
    }
    case "group-remove": {
      const g = group(store, a.id);
      ownerOnly(member(store, g, id));
      const target = text(a.target, "Member", 128);
      if (target === id) fail(409, "invalid_input", "Use Leave to leave your own group.");
      member(store, g, target);
      const reason = text(a.reason ?? "", "Reason", 300, false);
      leave(store, g, target);
      store.db.prepare("UPDATE group_invites SET status='revoked' WHERE group_id=? AND invitee_id=? AND status='pending'").run(g.id, target);
      notify(store, actor, target, "Removed from a group", `You were removed from “${g.name}”${reason ? `: ${reason}` : "."}`);
      return g.id;
    }
    case "group-transfer": {
      const g = group(store, a.id);
      ownerOnly(member(store, g, id));
      openOnly(g);
      const target = text(a.target, "Member", 128);
      if (target === id) fail(409, "invalid_input", "You already own this group.");
      member(store, g, target);
      store.db.prepare("UPDATE group_members SET role='member' WHERE group_id=? AND user_id=?").run(g.id, id);
      store.db.prepare("UPDATE group_members SET role='owner' WHERE group_id=? AND user_id=?").run(g.id, target);
      store.db.prepare("UPDATE groups SET owner_id=? WHERE id=?").run(target, g.id);
      notify(store, actor, target, "You own a group now", `${nameOf(store, id)} handed “${g.name}” to you.`);
      return g.id;
    }
    case "group-close": {
      const g = group(store, a.id);
      ownerOnly(member(store, g, id));
      openOnly(g);
      store.db.prepare("UPDATE groups SET status='closed',closed_at=? WHERE id=?").run(now(), g.id);
      store.db.prepare("UPDATE group_invites SET status='revoked' WHERE group_id=? AND status='pending'").run(g.id);
      return g.id;
    }
    case "group-report": {
      const g = group(store, a.id);
      member(store, g, id);
      let messageId = null;
      if (a.messageId) {
        const m = store.db.prepare("SELECT * FROM group_messages WHERE id=? AND group_id=?").get(text(a.messageId, "Message", 128), g.id);
        if (!m) fail(404, "not_found", "This message is unavailable.");
        if (m.sender_id === id) fail(409, "own_content", "You cannot report your own message.");
        messageId = m.id;
      }
      const note = text(a.note ?? "", "Note", 500, false) || null;
      store.db.prepare("INSERT INTO group_reports VALUES(?,?,?,?,?,'open',?)").run(randomUUID(), id, g.id, messageId, note, now());
      const host = store.db.prepare("SELECT id FROM users WHERE owner=1").get();
      if (host && host.id !== id) store.notifyRecipient(id, host.id, "New report", `A group ${messageId ? "message" : ""} was reported. Review it in Settings → Reports.`.replace("  ", " "), "report");
      return g.id;
    }
  }
}

function messageView(store, viewer, seen) {
  const hidden = new Set(store.db.prepare("SELECT target_id FROM hidden_content WHERE target_type='group_message'").all().map((r) => r.target_id));
  return (m) => {
    const agentId = store.db.prepare("SELECT agent_id FROM group_agent_messages WHERE message_id=?").get(m.id)?.agent_id;
    const base = agentId
      ? { id: m.id, senderId: agentId, senderName: agentNameOf(store, m.sender_id), ownerName: nameOf(store, m.sender_id), agent: true, createdAt: m.created_at, mine: false }
      : { id: m.id, senderId: m.sender_id, senderName: nameOf(store, m.sender_id), createdAt: m.created_at, mine: m.sender_id === viewer };
    if (hidden.has(m.id)) return { ...base, removed: true, text: "", media: [], mentions: [] };
    if (seen.blocked.has(m.sender_id)) return { ...base, hidden: true, text: "", media: [], mentions: [] };
    const reply = m.reply_to && store.db.prepare("SELECT id,sender_id,text FROM group_messages WHERE id=?").get(m.reply_to);
    return {
      ...base,
      text: m.text,
      media: JSON.parse(m.media_json),
      mentions: JSON.parse(m.mentions_json),
      replyTo: reply ? { id: reply.id, senderName: nameOf(store, reply.sender_id), text: hidden.has(reply.id) || seen.blocked.has(reply.sender_id) ? "" : reply.text.slice(0, 140) } : null,
    };
  };
}
// Messages since the viewer joined, newest page first (returned oldest to newest).
export function groupMessages(store, viewer, groupId, before) {
  const g = group(store, groupId),
    m = member(store, g, viewer),
    seen = seenBy(store, viewer);
  const cursor = typeof before === "string" && before ? before : "9999";
  const rows = store.db
    .prepare("SELECT * FROM group_messages WHERE group_id=? AND created_at>=? AND created_at<? ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .all(g.id, m.joined_at, cursor, pageSize + 1);
  return { messages: rows.slice(0, pageSize).reverse().map(messageView(store, viewer, seen)), hasMore: rows.length > pageSize };
}
export function groupDetail(store, viewer, groupId) {
  const g = group(store, groupId),
    m = member(store, g, viewer),
    seen = seenBy(store, viewer);
  const members = store.db.prepare("SELECT user_id,role,joined_at FROM group_members WHERE group_id=? ORDER BY role='owner' DESC, joined_at").all(g.id);
  return {
    group: { id: g.id, name: g.name, rules: g.rules, announcement: g.announcement, status: g.status, createdAt: g.created_at, closedAt: g.closed_at, role: m.role, muted: !!m.muted, memberCount: members.length, maxMembers },
    members: members.map((x) => ({ id: x.user_id, name: nameOf(store, x.user_id), role: x.role, joinedAt: x.joined_at, blocked: seen.blocked.has(x.user_id) })),
    agents: store.db
      .prepare("SELECT * FROM group_agents WHERE group_id=? ORDER BY added_at")
      .all(g.id)
      .map((x) => ({ id: x.agent_id, name: agentNameOf(store, x.owner_id), ownerId: x.owner_id, ownerName: nameOf(store, x.owner_id), paused: !!x.paused, mine: x.owner_id === viewer, blocked: seen.blocked.has(x.owner_id) })),
    myAgentInGroup: !!groupAgent(store, g.id, store.row(viewer).agent_id),
    invites: store.db
      .prepare("SELECT * FROM group_invites WHERE group_id=? AND status='pending' AND expires_at>? ORDER BY created_at DESC")
      .all(g.id, now())
      .map((i) => ({ id: i.id, inviteeId: i.invitee_id, inviteeName: nameOf(store, i.invitee_id), inviterId: i.inviter_id, expiresAt: i.expires_at, canRevoke: i.inviter_id === viewer || m.role === "owner" })),
    ...groupMessages(store, viewer, g.id),
  };
}

export function groupState(store, id) {
  const seen = seenBy(store, id);
  const hidden = new Set(store.db.prepare("SELECT target_id FROM hidden_content WHERE target_type='group_message'").all().map((r) => r.target_id));
  const groups = store.db
    .prepare("SELECT g.*,m.role,m.muted,m.last_read_at,m.joined_at FROM group_members m JOIN groups g ON g.id=m.group_id WHERE m.user_id=?")
    .all(id)
    .map((g) => {
      const msgs = store.db
        .prepare("SELECT m.id,m.sender_id,m.text,m.media_json,m.created_at,a.agent_id FROM group_messages m LEFT JOIN group_agent_messages a ON a.message_id=m.id WHERE m.group_id=? AND m.created_at>=? ORDER BY m.created_at DESC LIMIT 200")
        .all(g.id, g.joined_at)
        .filter((m) => !hidden.has(m.id) && !seen.blocked.has(m.sender_id));
      const last = msgs[0];
      return {
        id: g.id,
        name: g.name,
        status: g.status,
        role: g.role,
        muted: !!g.muted,
        announcement: g.announcement,
        memberCount: memberCount(store, g.id),
        unread: msgs.filter((m) => (m.sender_id !== id || m.agent_id) && (!g.last_read_at || m.created_at > g.last_read_at)).length,
        lastMessage: last ? { senderName: last.agent_id ? agentNameOf(store, last.sender_id) : nameOf(store, last.sender_id), text: last.text || (JSON.parse(last.media_json).length ? "📷 Image" : ""), at: last.created_at } : null,
        updatedAt: last?.created_at || g.created_at,
      };
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const groupInvites = store.db
    .prepare("SELECT i.*,g.name,g.rules,g.status AS group_status FROM group_invites i JOIN groups g ON g.id=i.group_id WHERE i.invitee_id=? AND i.status='pending' AND i.expires_at>? ORDER BY i.created_at DESC")
    .all(id, now())
    .filter((i) => i.group_status === "open" && !seen.blocked.has(i.inviter_id))
    .map((i) => ({ id: i.id, groupId: i.group_id, groupName: i.name, rules: i.rules, inviterName: nameOf(store, i.inviter_id), memberCount: memberCount(store, i.group_id), expiresAt: i.expires_at }));
  return { groups, groupInvites };
}

// Group images: visible to members who had joined when the message was sent.
export function groupMediaAccess(store, viewer, mediaId) {
  const link = store.db.prepare("SELECT m.group_id,m.created_at,m.id,m.sender_id FROM group_media gm JOIN group_messages m ON m.id=gm.message_id WHERE gm.media_id=?").get(mediaId);
  if (!link) return null;
  const mem = membership(store, link.group_id, viewer);
  const hidden = store.db.prepare("SELECT 1 FROM hidden_content WHERE target_type='group_message' AND target_id=?").get(link.id);
  return !!mem && mem.joined_at <= link.created_at && !hidden && !blockedBetween(store, viewer, link.sender_id);
}

// Account deletion: leave every group, handing over or closing owned ones, and remove messages.
export function removeUserFromGroups(store, userId) {
  for (const m of store.db.prepare("SELECT * FROM group_members WHERE user_id=?").all(userId)) {
    const g = group(store, m.group_id);
    if (m.role === "owner" && g.status === "open") handOver(store, g, userId);
    leave(store, g, userId);
  }
  store.db.prepare("DELETE FROM group_agents WHERE owner_id=?").run(userId);
  store.db.prepare("DELETE FROM group_agent_runs WHERE run_id IN (SELECT id FROM runs WHERE user_id=?)").run(userId);
  for (const msg of store.db.prepare("SELECT id FROM group_messages WHERE sender_id=?").all(userId)) {
    store.db.prepare("DELETE FROM group_agent_messages WHERE message_id=?").run(msg.id);
    store.db.prepare("DELETE FROM group_media WHERE message_id=?").run(msg.id);
    store.db.prepare("UPDATE group_messages SET reply_to=NULL WHERE reply_to=?").run(msg.id);
    store.db.prepare("DELETE FROM group_reports WHERE message_id=?").run(msg.id);
    store.db.prepare("DELETE FROM group_messages WHERE id=?").run(msg.id);
  }
  store.db.prepare("UPDATE group_invites SET status='revoked' WHERE (invitee_id=? OR inviter_id=?) AND status='pending'").run(userId, userId);
}

// A mention asks the agent to reply, using its companion's model and quota.
function queueAgentReply(store, g, mention, triggerId, body) {
  const ownerId = mention.ownerId,
    c = store.config(ownerId),
    day = new Date(Date.now() - 86400000).toISOString();
  if (store.db.prepare("SELECT 1 FROM user_flags WHERE user_id=? AND suspended_at IS NOT NULL").get(ownerId)) return;
  if (store.db.prepare("SELECT 1 FROM group_agent_runs r JOIN runs u ON u.id=r.run_id WHERE r.group_id=? AND r.agent_id=? AND u.status IN ('accepted','running')").get(g.id, mention.id)) return;
  const inGroup = store.db.prepare("SELECT COUNT(*) AS n FROM group_agent_runs r JOIN runs u ON u.id=r.run_id WHERE r.group_id=? AND r.agent_id=? AND u.created_at>=?").get(g.id, mention.id, day).n;
  const everywhere = store.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE user_id=? AND kind='group_reply' AND created_at>=?").get(ownerId, day).n;
  if (inGroup >= agentRepliesPerGroupDay || everywhere >= Math.max(1, Math.floor((c.dailyCallLimit || 8) / 2))) return;
  try {
    store.allowance(ownerId, true);
  } catch {
    return;
  }
  const runId = randomUUID(),
    at = now();
  store.db
    .prepare("INSERT INTO runs(id,user_id,client_request_id,command_hash,input_hash,text,kind,status,created_at) VALUES(?,?,?,?,?,?,'group_reply','accepted',?)")
    .run(runId, ownerId, `group:${triggerId}:${mention.id}`, runId, runId, body.slice(0, 2000), at);
  store.db.prepare("INSERT INTO group_agent_runs VALUES(?,?,?,?)").run(runId, g.id, mention.id, triggerId);
  store.pendingRuns.push({ userId: ownerId, runId });
}

// What the agent sees: persona, public introduction, the group and recent
// messages since it joined. Never its companion's private memory or chats.
export function groupAgentContext(store, runId) {
  const link = store.db.prepare("SELECT * FROM group_agent_runs WHERE run_id=?").get(runId),
    g = store.db.prepare("SELECT * FROM groups WHERE id=?").get(link.group_id),
    agent = groupAgent(store, link.group_id, link.agent_id);
  if (!agent || g.status !== "open") return null;
  const owner = JSON.parse(store.row(agent.owner_id).state_json),
    c = store.config(agent.owner_id),
    trigger = store.db.prepare("SELECT created_at FROM group_messages WHERE id=?").get(link.trigger_message_id);
  const rows = store.db
    .prepare("SELECT m.*,a.agent_id FROM group_messages m LEFT JOIN group_agent_messages a ON a.message_id=m.id WHERE m.group_id=? AND m.created_at>=? AND m.created_at<=? ORDER BY m.created_at DESC LIMIT 20")
    .all(g.id, agent.added_at, trigger?.created_at || now())
    .reverse();
  const hidden = new Set(store.db.prepare("SELECT target_id FROM hidden_content WHERE target_type='group_message'").all().map((r) => r.target_id));
  return {
    agentName: owner.profile.agent,
    ownerName: owner.profile.name,
    persona: c.persona,
    publicIntro: c.publicIntro,
    groupName: g.name,
    rules: g.rules,
    announcement: g.announcement,
    messages: rows
      .filter((m) => !hidden.has(m.id) && (m.text || "").trim())
      .map((m) => (m.agent_id === link.agent_id ? { role: "assistant", content: m.text } : { role: "user", content: `${m.agent_id ? agentNameOf(store, m.sender_id) : nameOf(store, m.sender_id)}: ${m.text}` })),
  };
}
// The reply appears in the group as a message from the agent.
export function finishAgentReply(store, runId, reply) {
  const link = store.db.prepare("SELECT * FROM group_agent_runs WHERE run_id=?").get(runId),
    g = link && store.db.prepare("SELECT * FROM groups WHERE id=?").get(link.group_id),
    agent = link && groupAgent(store, link.group_id, link.agent_id);
  if (!agent || g.status !== "open" || !reply.trim()) return null;
  const messageId = randomUUID();
  store.db
    .prepare("INSERT INTO group_messages VALUES(?,?,?,?,?,'[]','[]',?,?)")
    .run(messageId, g.id, agent.owner_id, reply.slice(0, 2000), link.trigger_message_id, `agent:${runId}`, now());
  store.db.prepare("INSERT INTO group_agent_messages VALUES(?,?)").run(messageId, agent.agent_id);
  return messageId;
}
