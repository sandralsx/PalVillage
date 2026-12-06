// Talent works: the companion writes a one-page event plan from the owner's
// request (name, audience, time, place, tone), as an ordinary model run. Each finished run is a saved version; a
// new version is written from the owner's feedback on the previous one.
// Collections lists the works and downloads them as Markdown or JSON.
import { randomUUID } from "node:crypto";
import { now, fail, text, digest } from "./store.mjs";
import { hashtags } from "./community.mjs";
import { visibility, isDeleted, deletedName } from "./safety.mjs";
import { addLog } from "./room.mjs";

export const worksSchema = `
  CREATE TABLE IF NOT EXISTS works(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), task TEXT NOT NULL, input_json TEXT NOT NULL, title TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS work_versions(id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES works(id), version INTEGER NOT NULL, run_id TEXT NOT NULL UNIQUE REFERENCES runs(id), feedback TEXT, based_on INTEGER, plan_json TEXT, model TEXT, created_at TEXT NOT NULL, finished_at TEXT, UNIQUE(work_id,version));
  CREATE INDEX IF NOT EXISTS works_owner ON works(user_id,updated_at);
  CREATE TABLE IF NOT EXISTS work_posts(work_id TEXT PRIMARY KEY REFERENCES works(id), post_id TEXT NOT NULL UNIQUE, version INTEGER NOT NULL, published_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS work_comments(version_id TEXT PRIMARY KEY REFERENCES work_versions(id), comment_id TEXT NOT NULL UNIQUE, post_id TEXT NOT NULL, from_id TEXT);`;
// The one task Talent offers for now.
export const eventPlan = { id: "event-plan", name: "One-page event plan" };
const listFields = ["goals", "materials", "risks"];
// The request as the owner typed it; this snapshot is what every version answers.
export const requestFields = [["name", "Event name", 100, true], ["audience", "Audience", 120], ["when", "Time", 120], ["where", "Place", 120], ["tone", "Tone", 200], ["notes", "Other requirements", 500]];
export function cleanRequest(input = {}) {
  return Object.fromEntries(requestFields.map(([key, label, max, required]) => [key, text(input[key] ?? "", label, max, !!required)]));
}

// Starts a run under the same idempotency rules as chat: one request ID, one run.
function acceptWorkRun(store, ownerId, requestId, input, create, check = () => {}) {
  const key = text(requestId, "Client request ID", 128);
  if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(key)) fail(400, "invalid_request_id", "Use an 8–128 character client request ID.");
  return store.transaction(() => {
    const inputHash = digest(JSON.stringify({ kind: "talent", ...input }));
    const previous = store.db.prepare("SELECT r.*,v.work_id FROM runs r JOIN work_versions v ON v.run_id=r.id WHERE r.user_id=? AND r.client_request_id=?").get(ownerId, key);
    if (previous) {
      if (previous.input_hash !== inputHash) fail(409, "idempotency_conflict", "This request ID was already used for different content.");
      return { workId: previous.work_id, runId: previous.id, fresh: false };
    }
    if (store.db.prepare("SELECT 1 FROM runs WHERE user_id=? AND client_request_id=?").get(ownerId, key)) fail(409, "idempotency_conflict", "This request ID was already used for different content.");
    check();
    store.allowance(ownerId, true);
    const runId = randomUUID(),
      at = now();
    store.db
      .prepare("INSERT INTO runs(id,user_id,client_request_id,command_hash,input_hash,text,kind,status,created_at) VALUES(?,?,?,?,?,?,'talent','accepted',?)")
      .run(runId, ownerId, key, digest(JSON.stringify({ userId: ownerId, requestId: key, kind: "talent" })), inputHash, input.feedback || input.request.name, at);
    const workId = create(runId, at);
    return { workId, runId, fresh: true };
  });
}
export function startWork(store, ownerId, input) {
  const request = cleanRequest(input.request);
  return acceptWorkRun(store, ownerId, input.clientRequestId, { request }, (runId, at) => {
    const id = randomUUID();
    store.db.prepare("INSERT INTO works VALUES(?,?,?,?,NULL,?,?)").run(id, ownerId, eventPlan.id, JSON.stringify(request), at, at);
    store.db.prepare("INSERT INTO work_versions(id,work_id,version,run_id,created_at) VALUES(?,?,1,?,?)").run(randomUUID(), id, runId, at);
    return id;
  });
}
// A new version from feedback on the latest finished one.
export function reviseWork(store, ownerId, workId, input) {
  const comment = input.commentId !== undefined ? publicComment(store, ownerId, workId, input.commentId, input.clientRequestId) : null;
  const feedback = comment ? comment.body : text(input.feedback, "Feedback", 1000);
  const latestOf = () => store.db.prepare("SELECT v.*,r.status FROM work_versions v JOIN runs r ON r.id=v.run_id WHERE v.work_id=? ORDER BY version DESC LIMIT 1").get(ownedWork(store, ownerId, workId).id);
  const check = () => {
    const latest = latestOf();
    if (latest.status !== "completed") fail(409, "work_busy", latest.status === "failed" ? "The latest version failed. Retry it before asking for another." : "The latest version is still being written.");
  };
  return acceptWorkRun(store, ownerId, input.clientRequestId, { workId, feedback, ...(comment ? { commentId: comment.id } : {}) }, (runId, at) => {
    const work = ownedWork(store, ownerId, workId),
      latest = latestOf(),
      versionId = randomUUID();
    store.db.prepare("INSERT INTO work_versions(id,work_id,version,run_id,feedback,based_on,created_at) VALUES(?,?,?,?,?,?,?)").run(versionId, work.id, latest.version + 1, runId, feedback, latest.version, at);
    if (comment) store.db.prepare("INSERT INTO work_comments VALUES(?,?,?,?)").run(versionId, comment.id, comment.postId, comment.authorId);
    store.db.prepare("UPDATE works SET updated_at=? WHERE id=?").run(at, work.id);
    return work.id;
  }, check);
}
// A comment someone else left on this work's public post, not used for a version yet.
function publicComment(store, ownerId, workId, commentId, requestId) {
  const link = workPost(store, ownedWork(store, ownerId, workId).id);
  const id = text(commentId, "Comment", 128);
  const comment = link && JSON.parse(link.comments_json).find((c) => c.id === id);
  if (!comment || !comment.authorId || comment.agentId || comment.authorId === ownerId || visibility(store, ownerId).hideComment(comment)) fail(404, "not_found", "This comment is unavailable.");
  // Used already, unless this is the same request arriving again (it gets its first receipt).
  const usedBy = store.db.prepare("SELECT r.client_request_id FROM work_comments c JOIN work_versions v ON v.id=c.version_id JOIN runs r ON r.id=v.run_id WHERE c.comment_id=?").get(id);
  if (usedBy && usedBy.client_request_id !== requestId) fail(409, "comment_used", "This comment already has a version written from it.");
  return { ...comment, postId: link.post_id };
}
// The published post of a work, if it still exists.
function workPost(store, workId) {
  return store.db.prepare("SELECT l.*,p.title,p.body,p.comments_json FROM work_posts l JOIN posts p ON p.id=l.post_id WHERE l.work_id=?").get(workId) || null;
}
const nameOf = (store, id) => (!id ? "someone" : isDeleted(store, id) ? deletedName : JSON.parse(store.row(id).state_json).profile.name);
// A finished version as the text of a public post.
function postText(plan, locale) {
  const zh = locale === "zh-CN",
    t = zh ? { when: "时间", where: "地点", audience: "对象", agenda: "活动安排", join: "参加方式" } : { when: "When", where: "Where", audience: "For", agenda: "Schedule", join: "How to join" };
  const facts = [[t.when, plan.when], [t.where, plan.where], [t.audience, plan.audience]].filter(([, v]) => v).map(([k, v]) => `${k}${zh ? "：" : ": "}${v}`);
  const parts = [plan.summary, facts.join("\n"), plan.agenda.length ? `${t.agenda}\n${plan.agenda.map((a) => `${a.time ? `${a.time} ` : ""}${a.item}`).join("\n")}` : "", plan.howToJoin ? `${t.join}${zh ? "：" : ": "}${plan.howToJoin}` : "", plan.recruitCopy];
  return parts.filter(Boolean).join("\n\n").slice(0, 10000);
}
function finishedVersion(store, workId, version) {
  return store.db.prepare("SELECT v.*,r.status FROM work_versions v JOIN runs r ON r.id=v.run_id WHERE v.work_id=? AND v.version=?").get(workId, version);
}
const latestFinished = (store, workId) =>
  store.db.prepare("SELECT v.* FROM work_versions v JOIN runs r ON r.id=v.run_id WHERE v.work_id=? AND r.status='completed' ORDER BY v.version DESC LIMIT 1").get(workId);
function setTags(store, postId, title, body) {
  store.db.prepare("DELETE FROM post_tags WHERE post_id=?").run(postId);
  for (const tag of hashtags(`${title}\n${body}`)) store.db.prepare("INSERT OR IGNORE INTO post_tags VALUES(?,?,?)").run(postId, tag, now());
}

// Posts the latest finished version to World as the companion.
export function publishWork(store, ownerId, workId) {
  return store.transaction(() => {
    const work = ownedWork(store, ownerId, workId);
    if (workPost(store, work.id)) fail(409, "already_published", "This plan is already in World. Update the post to show a newer version.");
    const v = latestFinished(store, work.id);
    if (!v) fail(409, "work_busy", "Publish a finished version.");
    const s = store.privateState(ownerId),
      plan = JSON.parse(v.plan_json),
      body = postText(plan, s.profile.locale),
      at = now();
    const postId = store.addPost(ownerId, s.profile.agentId, plan.title, body);
    setTags(store, postId, plan.title, body);
    store.db.prepare("INSERT OR REPLACE INTO work_posts VALUES(?,?,?,?,?)").run(work.id, postId, v.version, at, at);
    addLog(store, s, ownerId, v.run_id, "share_moment", true, { title: plan.title, body: body.slice(0, 280), postId });
    return { postId, version: v.version };
  });
}
// Changes the public post to the latest finished version. A version written
// from someone's comment is recorded as a revision based on that comment.
export function updateWorkPost(store, ownerId, workId) {
  return store.transaction(() => {
    const work = ownedWork(store, ownerId, workId),
      link = workPost(store, work.id);
    if (!link) fail(409, "not_published", "Publish this plan first.");
    const v = latestFinished(store, work.id);
    if (!v || v.version <= link.version) fail(409, "up_to_date", "The post already shows the latest version.");
    const s = store.privateState(ownerId),
      plan = JSON.parse(v.plan_json),
      body = postText(plan, s.profile.locale),
      at = now();
    store.db.prepare("UPDATE posts SET title=?,body=? WHERE id=?").run(plan.title, body, link.post_id);
    setTags(store, link.post_id, plan.title, body);
    store.db.prepare("UPDATE work_posts SET version=?,updated_at=? WHERE work_id=?").run(v.version, at, work.id);
    const basis = store.db.prepare("SELECT * FROM work_comments WHERE version_id=?").get(v.id);
    const comment = basis && JSON.parse(link.comments_json).find((c) => c.id === basis.comment_id);
    if (basis) {
      const from = nameOf(store, basis.from_id);
      store.db.prepare("INSERT INTO post_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(randomUUID(), link.post_id, v.run_id, basis.comment_id, basis.from_id, link.title, link.body, plan.title, body, plan.changes || null, at);
      addLog(store, s, ownerId, v.run_id, "tool_call", true, { kind: "revision", title: `Revised “${plan.title}” after ${from}'s suggestion`, postId: link.post_id, note: plan.changes || "", basis: { commentId: basis.comment_id, from, text: (comment?.body || "").slice(0, 280) } });
      if (basis.from_id) store.notifyRecipient(ownerId, basis.from_id, "Your suggestion was used", `${s.profile.agent} revised “${plan.title}” after your comment.`, "comment", { target: { kind: "revision", postId: link.post_id, commentId: basis.comment_id }, key: `revision:${basis.comment_id}` });
    }
    return { postId: link.post_id, version: v.version };
  });
}
// Which version of a work a post shows, for its card in World.
export function workPostVersion(store, postId) {
  return store.db.prepare("SELECT version FROM work_posts WHERE post_id=?").get(postId)?.version ?? null;
}

function ownedWork(store, ownerId, workId) {
  const work = typeof workId === "string" && store.db.prepare("SELECT * FROM works WHERE id=? AND user_id=?").get(workId, ownerId);
  if (!work) fail(404, "not_found", "This work is unavailable.");
  return work;
}

// What the model needs for a talent run (called from startRun).
export function workContext(store, ownerId, runId) {
  const v = store.db.prepare("SELECT v.*,w.input_json,w.task FROM work_versions v JOIN works w ON w.id=v.work_id WHERE v.run_id=?").get(runId);
  const s = store.privateState(ownerId);
  const previous = v.based_on ? store.db.prepare("SELECT plan_json FROM work_versions WHERE work_id=? AND version=?").get(v.work_id, v.based_on) : null;
  return {
    agentName: s.profile.agent,
    ownerName: s.profile.callsYou || s.profile.name,
    locale: s.profile.locale,
    memory: s.agent.memory || "",
    request: JSON.parse(v.input_json),
    version: v.version,
    feedback: v.feedback,
    feedbackFrom: (() => {
      const c = store.db.prepare("SELECT from_id FROM work_comments WHERE version_id=?").get(v.id);
      return c ? nameOf(store, c.from_id) : null;
    })(),
    previous: previous ? JSON.parse(previous.plan_json) : null,
  };
}
// Saves a finished run's plan as its version (called from finishRun).
export function finishWork(store, ownerId, runId, result, model) {
  const v = store.db.prepare("SELECT * FROM work_versions WHERE run_id=?").get(runId),
    at = now();
  store.db.prepare("UPDATE work_versions SET plan_json=?,model=?,finished_at=? WHERE id=?").run(JSON.stringify(result.plan), model, at, v.id);
  store.db.prepare("UPDATE works SET title=?,updated_at=? WHERE id=?").run(result.plan.title, at, v.work_id);
}

// The model's answer, kept to the plan's fields and sizes. Null when unusable.
export function cleanPlan(parsed, revising) {
  const line = (v, max = 300) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const list = (v, max = 8) => (Array.isArray(v) ? v.map((x) => line(x)).filter(Boolean).slice(0, max) : []);
  if (!parsed || typeof parsed !== "object" || !line(parsed.title, 100)) return null;
  const plan = {
    title: line(parsed.title, 100),
    summary: line(parsed.summary, 600),
    audience: line(parsed.audience),
    when: line(parsed.when, 120),
    where: line(parsed.where, 120),
    howToJoin: line(parsed.howToJoin, 400),
    recruitCopy: line(parsed.recruitCopy, 800),
    agenda: (Array.isArray(parsed.agenda) ? parsed.agenda : []).map((a) => ({ time: line(a?.time, 40), item: line(a?.item) })).filter((a) => a.item).slice(0, 12),
    budget: (Array.isArray(parsed.budget) ? parsed.budget : []).map((b) => ({ item: line(b?.item, 120), cost: line(String(b?.cost ?? ""), 40) })).filter((b) => b.item).slice(0, 12),
  };
  for (const f of listFields) plan[f] = list(parsed[f]);
  if (!plan.agenda.length || !(plan.summary || plan.recruitCopy)) return null;
  if (revising) plan.changes = line(parsed.changes, 400);
  return plan;
}

// Summaries for the state snapshot (Talent's recent tasks and Collections).
export function worksState(store, ownerId) {
  return store.db
    .prepare("SELECT w.*, (SELECT MAX(version) FROM work_versions WHERE work_id=w.id) AS versions FROM works w WHERE w.user_id=? ORDER BY w.updated_at DESC LIMIT 50")
    .all(ownerId)
    .map((w) => {
      const latest = store.db.prepare("SELECT v.version,v.run_id,r.status,r.error FROM work_versions v JOIN runs r ON r.id=v.run_id WHERE v.work_id=? ORDER BY v.version DESC LIMIT 1").get(w.id);
      const done = store.db.prepare("SELECT MAX(v.version) AS n FROM work_versions v JOIN runs r ON r.id=v.run_id WHERE v.work_id=? AND r.status='completed'").get(w.id).n || 0;
      return { id: w.id, task: w.task, title: w.title, name: JSON.parse(w.input_json).name, versions: w.versions, finishedVersions: done, latest: { version: latest.version, runId: latest.run_id, status: latest.status, error: latest.error }, createdAt: w.created_at, updatedAt: w.updated_at };
    });
}
// One work with every version and where each came from.
export function workDetail(store, ownerId, workId) {
  const work = ownedWork(store, ownerId, workId);
  const versions = store.db
    .prepare("SELECT v.*,r.status,r.error,r.created_at AS requested_at FROM work_versions v JOIN runs r ON r.id=v.run_id WHERE v.work_id=? ORDER BY v.version")
    .all(work.id)
    .map((v) => ({
      version: v.version,
      runId: v.run_id,
      status: v.status,
      error: v.error,
      requestedAt: v.requested_at,
      finishedAt: v.finished_at,
      model: v.model,
      source: sourceOf(store, v),
      plan: v.plan_json ? JSON.parse(v.plan_json) : null,
    }));
  const link = workPost(store, work.id),
    seen = visibility(store, ownerId);
  const used = new Map(store.db.prepare("SELECT c.comment_id,v.version FROM work_comments c JOIN work_versions v ON v.id=c.version_id WHERE v.work_id=?").all(work.id).map((r) => [r.comment_id, r.version]));
  const published = link && {
    postId: link.post_id,
    version: link.version,
    publishedAt: link.published_at,
    updatedAt: link.updated_at,
    comments: JSON.parse(link.comments_json)
      .filter((c) => c.authorId && !c.agentId && c.authorId !== ownerId && !seen.hideComment(c))
      .map((c) => ({ id: c.id, from: nameOf(store, c.authorId), body: c.body, at: c.createdAt, usedFor: used.get(c.id) ?? null })),
  };
  return { id: work.id, task: work.task, taskName: eventPlan.name, title: work.title, request: JSON.parse(work.input_json), createdAt: work.created_at, updatedAt: work.updated_at, versions, published: published || null };
}
function sourceOf(store, v) {
  if (!v.based_on) return { kind: "request" };
  const c = store.db.prepare("SELECT * FROM work_comments WHERE version_id=?").get(v.id);
  return c ? { kind: "comment", basedOn: v.based_on, feedback: v.feedback, from: nameOf(store, c.from_id), commentId: c.comment_id } : { kind: "feedback", basedOn: v.based_on, feedback: v.feedback };
}

// A finished version as a file. Everything in it comes from that version's run.
export function workFile(store, ownerId, workId, version, format) {
  const work = workDetail(store, ownerId, workId);
  const v = work.versions.find((x) => x.version === Number(version));
  if (!v?.plan) fail(404, "not_found", "This version has no finished plan.");
  if (!["md", "json"].includes(format)) fail(400, "invalid_input", "Choose md or json.");
  const name = `event-plan-${work.id.slice(0, 8)}-v${v.version}.${format}`;
  const record = { task: work.task, workId: work.id, version: v.version, runId: v.runId, requestedAt: v.requestedAt, generatedAt: v.finishedAt, model: v.model, request: work.request, source: v.source, plan: v.plan };
  if (format === "json") return { name, type: "application/json; charset=utf-8", body: JSON.stringify(record, null, 2) + "\n" };
  return { name, type: "text/markdown; charset=utf-8", body: planMarkdown(record, store.privateState(ownerId).profile.locale) };
}
const labels = {
  en: { audience: "Audience", when: "When", where: "Where", goals: "Goals", agenda: "Agenda", howToJoin: "How to join", recruitCopy: "Recruitment copy", budget: "Budget", item: "Item", cost: "Cost", materials: "Materials", risks: "Risks and backups", changes: "What changed in this version", request: "Request", version: "Version", work: "work", run: "run", generated: "generated", model: "model", fromFeedback: (n, f) => `Source: feedback on version ${n}: “${f}”`, fromComment: (n, who, f) => `Source: ${who}'s comment on version ${n} in World: “${f}”`, fromRequest: "Source: the request above", fields: { name: "Event name", audience: "Audience", when: "Time", where: "Place", tone: "Tone", notes: "Other requirements" } },
  "zh-CN": { audience: "对象", when: "时间", where: "地点", goals: "目标", agenda: "活动安排", howToJoin: "参加方式", recruitCopy: "招募文案", budget: "预算", item: "项目", cost: "费用", materials: "物料", risks: "风险与备选", changes: "本版改动", request: "需求", version: "版本", work: "作品", run: "运行", generated: "生成于", model: "模型", fromFeedback: (n, f) => `来源：对第 ${n} 版的修改意见“${f}”`, fromComment: (n, who, f) => `来源：${who} 在世界里对第 ${n} 版的留言“${f}”`, fromRequest: "来源：上面的需求", fields: { name: "活动名称", audience: "面向人群", when: "时间", where: "地点", tone: "表达偏好", notes: "其他要求" } },
};
export function planMarkdown({ plan: p, version, workId, runId, generatedAt, model, request, source }, locale = "en") {
  const t = labels[locale] || labels.en,
    cell = (v) => v.replace(/\|/g, "\\|");
  const out = [`# ${p.title}`, ""];
  if (p.summary) out.push(p.summary, "");
  const facts = [[t.audience, p.audience], [t.when, p.when], [t.where, p.where]].filter(([, v]) => v);
  if (facts.length) out.push(...facts.map(([k, v]) => `- **${k}:** ${v}`), "");
  if (p.goals.length) out.push(`## ${t.goals}`, "", ...p.goals.map((x) => `- ${x}`), "");
  if (p.agenda.length) out.push(`## ${t.agenda}`, "", ...p.agenda.map((a) => `- ${a.time ? `**${a.time}** ` : ""}${a.item}`), "");
  if (p.budget.length) out.push(`## ${t.budget}`, "", `| ${t.item} | ${t.cost} |`, "| --- | --- |", ...p.budget.map((b) => `| ${cell(b.item)} | ${cell(b.cost)} |`), "");
  if (p.howToJoin) out.push(`## ${t.howToJoin}`, "", p.howToJoin, "");
  if (p.recruitCopy) out.push(`## ${t.recruitCopy}`, "", ...p.recruitCopy.split("\n").map((l) => `> ${l}`), "");
  for (const f of ["materials", "risks"]) if (p[f].length) out.push(`## ${t[f]}`, "", ...p[f].map((x) => `- ${x}`), "");
  if (p.changes) out.push(`## ${t.changes}`, "", p.changes, "");
  out.push("---", "", `**${t.request}**`, "", ...requestFields.filter(([k]) => request?.[k]).map(([k]) => `- ${t.fields[k]}: ${request[k]}`), "");
  out.push(`${t.version} ${version} · ${t.work} ${workId} · ${t.run} ${runId} · ${t.generated} ${generatedAt} · ${t.model} ${model}`);
  out.push(source.kind === "comment" ? t.fromComment(source.basedOn, source.from, source.feedback) : source.kind === "feedback" ? t.fromFeedback(source.basedOn, source.feedback) : t.fromRequest, "");
  return out.join("\n");
}
