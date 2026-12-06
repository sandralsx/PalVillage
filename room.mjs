// Home name and dressing, and the agent's room ("iLog") timeline
// (reconstruction/ROOM-DESIGN.md, evidence/phase12). Logs record only what a
// run really changed; private ones are visible to the owner alone.
import { randomUUID } from "node:crypto";
import { fail, now, serverHour, text, today } from "./store.mjs";
import { visibility } from "./safety.mjs";
import { award } from "./growth.mjs";
import { characters, characterOf } from "./client/characters.js";

export const roomSchema = `
  CREATE TABLE IF NOT EXISTS agent_logs(id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id), run_id TEXT, type TEXT NOT NULL CHECK(type IN ('status','thinking','tool_call','share_moment')), visibility TEXT NOT NULL CHECK(visibility IN ('public','private')), data_json TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS agent_log_likes(log_id TEXT NOT NULL REFERENCES agent_logs(id), user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY(log_id,user_id));
  CREATE INDEX IF NOT EXISTS agent_log_agent ON agent_logs(agent_id,created_at);
  CREATE INDEX IF NOT EXISTS agent_log_public ON agent_logs(visibility,created_at);`;

export const roomActions = ["home-name", "home-dressing", "room-log-like", "room-thoughts-public"];
export const wallpapers = ["linen", "sage", "blush", "sky", "dusk"];
export const lightings = ["auto", "day", "afternoon", "evening", "night"];
export const props = ["plant", "lamp", "shelf", "rug", "frame", "catbed", "lights", "record"];
export const maxProps = 4;
const liveWindow = 15 * 60000,
  recentWindow = 24 * 3600000;

export function homeOf(s) {
  const h = s.home || {};
  return {
    name: h.name || `${s.profile.agent}'s home`,
    character: characterOf(h.character).id,
    wallpaper: wallpapers.includes(h.wallpaper) ? h.wallpaper : "linen",
    // The old "Golden afternoon" decor becomes afternoon light.
    lighting: lightings.includes(h.lighting) ? h.lighting : s.decor === "warm" ? "afternoon" : "auto",
    props: Array.isArray(h.props) ? h.props.filter((p) => props.includes(p)).slice(0, maxProps) : [],
    thoughtsPublic: h.thoughtsPublic === true,
    sleepAtNight: h.sleepAtNight !== false,
  };
}

// What the agent is doing, from real work, the owner's settings and the server's
// clock. The owner and visitors all get this; visitors never get the reason for resting.
export function moodOf(store, ownerId, s) {
  const active = store.db.prepare("SELECT 1 FROM runs WHERE user_id=? AND status IN ('accepted','queued','running','pending') LIMIT 1").get(ownerId);
  if (active) return "busy";
  if (store.restingReason(ownerId)) return "resting";
  const hour = serverHour();
  return homeOf(s).sleepAtNight && (hour >= 23 || hour < 7) ? "sleep" : "idle";
}

export function addLog(store, s, ownerId, runId, type, visible, data) {
  store.db
    .prepare("INSERT INTO agent_logs VALUES(?,?,?,?,?,?,?,?)")
    .run(randomUUID(), s.profile.agentId, ownerId, runId, type, visible ? "public" : "private", JSON.stringify(data), now());
}

// Called inside finishRun with the state before and after the run.
export function logRun(store, ownerId, s, kind, before, result, runId, postId) {
  const autonomous = kind === "autonomous";
  if (autonomous && result.status) addLog(store, s, ownerId, runId, "status", true, result.status);
  if (autonomous && result.reply) addLog(store, s, ownerId, runId, "thinking", homeOf(s).thoughtsPublic, { title: result.reply.slice(0, 600) });
  if (result.summary) addLog(store, s, ownerId, runId, "tool_call", false, { title: "Summarized the earlier conversation", kind: "summary" });
  if ((s.agent.memory || "") !== before.memory)
    addLog(store, s, ownerId, runId, "tool_call", false, { title: "Remembered something new", kind: "memory" });
  const goal = s.goals.current;
  if (goal && goal.title !== before.goal)
    addLog(store, s, ownerId, runId, "tool_call", autonomous, { title: `New goal: ${goal.title}`, kind: "goal" });
  for (const m of goal?.milestones || [])
    if (m.completed && !before.done.has(m.title))
      addLog(store, s, ownerId, runId, "tool_call", autonomous, { title: `Completed: ${m.title}`, kind: "milestone" });
  if (postId) addLog(store, s, ownerId, runId, "share_moment", true, { postId, title: result.post.title, body: result.post.body.slice(0, 280) });
}
export const runSnapshot = (s) => ({
  memory: s.agent.memory || "",
  goal: s.goals.current?.title,
  done: new Set((s.goals.current?.milestones || []).filter((m) => m.completed).map((m) => m.title)),
});

export function roomAction(store, id, s, a) {
  switch (a.type) {
    case "home-name":
      s.home = { ...(s.home || {}), name: text(a.name, "Home name", 30) };
      return;
    case "home-dressing": {
      const next = { ...(s.home || {}) };
      if (a.character !== undefined) {
        if (!characters.some((c) => c.id === a.character)) fail(400, "invalid_input", "Choose an available character.");
        next.character = a.character;
      }
      if (a.wallpaper !== undefined) {
        if (!wallpapers.includes(a.wallpaper)) fail(400, "invalid_input", "Choose an available wallpaper.");
        next.wallpaper = a.wallpaper;
      }
      if (a.lighting !== undefined) {
        if (!lightings.includes(a.lighting)) fail(400, "invalid_input", "Choose an available light.");
        next.lighting = a.lighting;
      }
      if (a.props !== undefined) {
        if (!Array.isArray(a.props) || a.props.length > maxProps || new Set(a.props).size !== a.props.length || a.props.some((p) => !props.includes(p)))
          fail(400, "invalid_input", `Choose up to ${maxProps} different things for your room.`);
        next.props = a.props;
      }
      if (a.sleepAtNight !== undefined) {
        if (typeof a.sleepAtNight !== "boolean") fail(400, "invalid_input", "Choose on or off.");
        next.sleepAtNight = a.sleepAtNight;
      }
      s.home = next;
      return;
    }
    case "room-thoughts-public":
      if (typeof a.value !== "boolean") fail(400, "invalid_input", "Choose on or off.");
      s.home = { ...(s.home || {}), thoughtsPublic: a.value };
      return;
    case "room-log-like": {
      const log = store.db.prepare("SELECT * FROM agent_logs WHERE id=?").get(text(a.id, "Moment", 128));
      const seen = visibility(store, id);
      if (!log || (log.visibility !== "public" && log.owner_id !== id) || seen.hideOwner(log.owner_id))
        fail(404, "not_found", "This moment is unavailable.");
      if (store.db.prepare("SELECT 1 FROM agent_log_likes WHERE log_id=? AND user_id=?").get(log.id, id))
        store.db.prepare("DELETE FROM agent_log_likes WHERE log_id=? AND user_id=?").run(log.id, id);
      else {
        store.db.prepare("INSERT INTO agent_log_likes VALUES(?,?,?)").run(log.id, id, now());
        if (log.owner_id !== id) award(store, log.owner_id, "like", `${id}:log:${log.id}`);
        const agent = JSON.parse(store.row(log.owner_id).state_json).profile.agent;
        store.notifyRecipient(id, log.owner_id, "New like", `${s.profile.name} liked a moment in ${agent}'s room.`, "like");
      }
      return;
    }
  }
}

const logView = (store, viewer) => (l) => ({
  id: l.id,
  type: l.type,
  visibility: l.visibility,
  createdAt: l.created_at,
  ...JSON.parse(l.data_json),
  likes: store.db.prepare("SELECT COUNT(*) AS n FROM agent_log_likes WHERE log_id=?").get(l.id).n,
  liked: !!store.db.prepare("SELECT 1 FROM agent_log_likes WHERE log_id=? AND user_id=?").get(l.id, viewer),
});
const latestStatus = (store, agentId) => {
  const l = store.db.prepare("SELECT data_json,created_at FROM agent_logs WHERE agent_id=? AND type='status' ORDER BY created_at DESC LIMIT 1").get(agentId);
  return l ? { ...JSON.parse(l.data_json), at: l.created_at } : null;
};

// One day of an agent's room, as the viewer may see it.
export function roomView(store, viewer, agentId, day) {
  const owner = store.db.prepare("SELECT id,state_json,created_at FROM users WHERE agent_id=?").get(text(agentId, "Agent", 128));
  const seen = visibility(store, viewer);
  if (!owner || seen.hideOwner(owner.id)) fail(404, "not_found", "This room is unavailable.");
  const mine = owner.id === viewer,
    s = JSON.parse(owner.state_json),
    scope = mine ? "" : " AND visibility='public'";
  const selected = typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : today();
  const since = new Date(Date.now() - 31 * 86400000).toISOString();
  const recent = store.db.prepare(`SELECT created_at FROM agent_logs WHERE agent_id=? AND created_at>=?${scope}`).all(agentId, since);
  const days = [...new Set(recent.map((r) => today(new Date(r.created_at))))].sort();
  // A day in the server's time zone can start up to 14 hours either side of UTC midnight.
  const window = [new Date(Date.parse(selected) - 86400000).toISOString(), new Date(Date.parse(selected) + 2 * 86400000).toISOString()];
  const logs = store.db
    .prepare(`SELECT * FROM agent_logs WHERE agent_id=? AND created_at>=? AND created_at<?${scope} ORDER BY created_at DESC LIMIT 300`)
    .all(agentId, ...window)
    .filter((l) => today(new Date(l.created_at)) === selected)
    .map(logView(store, viewer));
  const last = store.db.prepare(`SELECT created_at FROM agent_logs WHERE agent_id=?${scope} ORDER BY created_at DESC LIMIT 1`).get(agentId);
  const home = homeOf(s);
  return {
    agent: {
      id: agentId,
      name: s.profile.agent,
      mood: moodOf(store, owner.id, s),
      dressing: { character: home.character, wallpaper: home.wallpaper, lighting: home.lighting, props: home.props },
      ownerId: owner.id,
      ownerName: s.profile.name,
      mine,
      homeName: homeOf(s).name,
      status: latestStatus(store, agentId),
      live: !!last && Date.now() - Date.parse(last.created_at) < liveWindow,
      birthDay: today(new Date(owner.created_at)),
    },
    day: selected,
    today: today(),
    days,
    logs,
  };
}

export function roomState(store, id, s) {
  const seen = visibility(store, id);
  const rows = store.db
    .prepare("SELECT agent_id,owner_id,MAX(created_at) AS last FROM agent_logs WHERE visibility='public' AND created_at>=? GROUP BY agent_id ORDER BY last DESC LIMIT 30")
    .all(new Date(Date.now() - recentWindow).toISOString());
  return {
    home: homeOf(s),
    roomStatus: latestStatus(store, s.profile.agentId),
    liveRooms: rows
      .filter((r) => !seen.hideOwner(r.owner_id))
      .slice(0, 12)
      .map((r) => {
        const p = JSON.parse(store.row(r.owner_id).state_json).profile;
        return { agentId: r.agent_id, name: p.agent, ownerName: p.name, status: latestStatus(store, r.agent_id), lastAt: r.last, live: Date.now() - Date.parse(r.last) < liveWindow };
      }),
  };
}
