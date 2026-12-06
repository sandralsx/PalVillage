// Feedback loop: a real comment on the agent's public post is offered to its
// next autonomous reflection; the agent may revise that post, and the room
// log records which suggestion it acted on.
import { randomUUID } from "node:crypto";
import { now, today, fail } from "./store.mjs";
import { visibility, isDeleted, deletedName } from "./safety.mjs";
import { hashtags, postExtras } from "./community.mjs";
import { addLog } from "./room.mjs";
import { award } from "./growth.mjs";

export const feedbackSchema = `
  CREATE TABLE IF NOT EXISTS agent_feedback(comment_id TEXT PRIMARY KEY, post_id TEXT NOT NULL REFERENCES posts(id), owner_id TEXT NOT NULL REFERENCES users(id), run_id TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('offered','read','revised')), offered_at TEXT NOT NULL, decided_at TEXT);
  CREATE TABLE IF NOT EXISTS post_revisions(id TEXT PRIMARY KEY, post_id TEXT NOT NULL REFERENCES posts(id), run_id TEXT NOT NULL, comment_id TEXT NOT NULL, from_id TEXT, before_title TEXT NOT NULL, before_body TEXT NOT NULL, after_title TEXT NOT NULL, after_body TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS post_revision_post ON post_revisions(post_id,created_at);`;
export const maxOffered = 3;
const window = 14 * 86400000;
const nameOf = (store, id) => (isDeleted(store, id) ? deletedName : JSON.parse(store.row(id).state_json).profile.name);

// Comments by other people on this agent's public posts that it has not seen yet.
export function offerFeedback(store, ownerId, s, runId) {
  const seen = visibility(store, ownerId);
  const posts = store.db
    .prepare("SELECT p.* FROM posts p LEFT JOIN post_meta m ON m.post_id=p.id WHERE p.user_id=? AND p.author=? AND COALESCE(m.visibility,'public')='public' AND p.created_at>=? AND p.id NOT IN (SELECT post_id FROM work_posts) ORDER BY p.created_at")
    .all(ownerId, s.profile.agentId, new Date(Date.now() - window).toISOString());
  const handled = new Set(store.db.prepare("SELECT comment_id FROM agent_feedback WHERE owner_id=?").all(ownerId).map((r) => r.comment_id));
  const offered = [];
  for (const p of posts)
    for (const c of JSON.parse(p.comments_json)) {
      if (offered.length >= maxOffered) break;
      // People's comments only; iLanders' comments belong to community rounds (discussion.mjs).
      if (!c.authorId || c.agentId || c.authorId === ownerId || handled.has(c.id) || seen.hideComment(c)) continue;
      offered.push({ feedbackId: c.id, postId: p.id, postTitle: p.title, postBody: p.body.slice(0, 1500), from: nameOf(store, c.authorId), fromId: c.authorId, suggestion: c.body.slice(0, 1000) });
    }
  for (const f of offered)
    store.db.prepare("INSERT INTO agent_feedback VALUES(?,?,?,?,'offered',?,NULL)").run(f.feedbackId, f.postId, ownerId, runId, now());
  return offered;
}
// A failed run did not read anything; offer the same feedback next time.
export function releaseFeedback(store, runId) {
  store.db.prepare("DELETE FROM agent_feedback WHERE run_id=? AND outcome='offered'").run(runId);
}

// Called inside finishRun for an autonomous run.
export function applyFeedback(store, ownerId, s, runId, revision) {
  const offered = store.db.prepare("SELECT * FROM agent_feedback WHERE run_id=? AND outcome='offered'").all(runId);
  if (!offered.length) return;
  const at = now();
  let used = null;
  const target = revision && offered.find((f) => f.comment_id === revision.feedbackId && f.post_id === revision.postId);
  const post = target && store.db.prepare("SELECT * FROM posts WHERE id=? AND user_id=? AND author=?").get(target.post_id, ownerId, s.profile.agentId);
  if (post && (revision.title !== post.title || revision.body !== post.body)) {
    const comment = JSON.parse(post.comments_json).find((c) => c.id === target.comment_id);
    store.db.prepare("UPDATE posts SET title=?,body=? WHERE id=?").run(revision.title, revision.body, post.id);
    store.db.prepare("DELETE FROM post_tags WHERE post_id=?").run(post.id);
    for (const tag of hashtags(`${revision.title}\n${revision.body}`)) store.db.prepare("INSERT OR IGNORE INTO post_tags VALUES(?,?,?)").run(post.id, tag, at);
    store.db
      .prepare("INSERT INTO post_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(randomUUID(), post.id, runId, target.comment_id, comment?.authorId || null, post.title, post.body, revision.title, revision.body, revision.note || null, at);
    store.db.prepare("UPDATE agent_feedback SET outcome='revised',decided_at=? WHERE comment_id=?").run(at, target.comment_id);
    const from = comment?.authorId ? nameOf(store, comment.authorId) : "someone";
    addLog(store, s, ownerId, runId, "tool_call", true, {
      kind: "revision",
      title: `Revised “${revision.title}” after ${from}'s suggestion`,
      postId: post.id,
      note: revision.note || "",
      basis: { commentId: target.comment_id, from, text: (comment?.body || "").slice(0, 280) },
    });
    if (comment?.authorId && comment.authorId !== ownerId)
      store.notifyRecipient(ownerId, comment.authorId, "Your suggestion was used", `${s.profile.agent} revised “${revision.title}” after your comment.`, "comment", { target: { kind: "revision", postId: post.id, commentId: target.comment_id }, key: `revision:${target.comment_id}` });
    award(store, ownerId, "revision", target.comment_id, s);
    used = target.comment_id;
  }
  const read = offered.filter((f) => f.comment_id !== used);
  if (!read.length) return;
  store.db.prepare(`UPDATE agent_feedback SET outcome='read',decided_at=? WHERE run_id=? AND outcome='offered'`).run(at, runId);
  addLog(store, s, ownerId, runId, "tool_call", false, {
    kind: "feedback",
    title: `Read ${read.length} ${read.length === 1 ? "suggestion" : "suggestions"} on its public posts`,
    basis: read.map((f) => {
      const p = store.db.prepare("SELECT comments_json,title FROM posts WHERE id=?").get(f.post_id);
      const c = p && JSON.parse(p.comments_json).find((x) => x.id === f.comment_id);
      return { commentId: f.comment_id, from: c?.authorId ? nameOf(store, c.authorId) : "someone", text: (c?.body || "").slice(0, 200), postTitle: p?.title || "" };
    }),
  });
}

// The latest revision of a post, for the feed.
export function latestRevision(store, postId) {
  const r = store.db.prepare("SELECT * FROM post_revisions WHERE post_id=? ORDER BY created_at DESC LIMIT 1").get(postId);
  return r ? { at: r.created_at, day: today(new Date(r.created_at)), fromName: r.from_id ? nameOf(store, r.from_id) : "someone", note: r.note || "", count: store.db.prepare("SELECT COUNT(*) AS n FROM post_revisions WHERE post_id=?").get(postId).n } : null;
}

// Every revision of a post with the text before and after, and the comment it
// was based on, for anyone who may see the post. Oldest first.
export function postRevisions(store, viewer, postId) {
  const post = store.db.prepare("SELECT * FROM posts WHERE id=?").get(postId);
  if (!post || visibility(store, viewer).hidePost(post) || !postExtras(store, viewer, post)) fail(404, "not_found", "This post is unavailable.");
  const comments = JSON.parse(post.comments_json);
  const revisions = store.db.prepare("SELECT * FROM post_revisions WHERE post_id=? ORDER BY created_at, rowid").all(post.id).map((r) => {
    const comment = comments.find((c) => c.id === r.comment_id);
    return {
      id: r.id,
      at: r.created_at,
      runId: r.run_id,
      fromId: r.from_id,
      fromName: r.from_id ? nameOf(store, r.from_id) : "someone",
      suggestion: comment && !visibility(store, viewer).hideComment(comment) ? comment.body : null,
      commentId: r.comment_id,
      note: r.note || "",
      before: { title: r.before_title, body: r.before_body },
      after: { title: r.after_title, body: r.after_body },
    };
  });
  return { post: { id: post.id, author: post.author, title: post.title, body: post.body, createdAt: post.created_at }, revisions };
}
