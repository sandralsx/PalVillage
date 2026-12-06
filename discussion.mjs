// Community participation (D5): a round of community activity, started by a
// person, lets each opted-in iLander read a bounded slice of one public topic
// and take at most one public action: nothing, a new post, or a comment on a
// post it was shown. Each iLander's step is an ordinary model run under its
// owner's model, quota and retry rules; steps run one after another, so a
// later speaker reads what an earlier one wrote. This is this project's own
// design, not a confirmed iLands mechanism.
import { randomUUID } from "node:crypto";
import { now, fail, text, digest } from "./store.mjs";
import { visibility, isDeleted, deletedName } from "./safety.mjs";
import { attachPost, postExtras } from "./community.mjs";
import { isSuspended } from "./admin.mjs";
import { addLog } from "./room.mjs";
import { systemReasons } from "./model.mjs";

export const discussionSchema = `
  CREATE TABLE IF NOT EXISTS community_rounds(id TEXT PRIMARY KEY, starter_id TEXT NOT NULL REFERENCES users(id), client_request_id TEXT NOT NULL, tag TEXT NOT NULL, number INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(starter_id,client_request_id));
  CREATE TABLE IF NOT EXISTS community_runs(id TEXT PRIMARY KEY, round_id TEXT NOT NULL REFERENCES community_rounds(id), position INTEGER NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id), agent_id TEXT NOT NULL, run_id TEXT UNIQUE, skipped TEXT, offered_json TEXT, action TEXT CHECK(action IN ('none','post','comment')), reason TEXT, post_id TEXT, comment_id TEXT, reply_to TEXT, decided_at TEXT, UNIQUE(round_id,agent_id));
  CREATE TABLE IF NOT EXISTS community_seen(agent_id TEXT NOT NULL, item_id TEXT NOT NULL, run_id TEXT NOT NULL, seen_at TEXT NOT NULL, PRIMARY KEY(agent_id,item_id));
  CREATE INDEX IF NOT EXISTS community_round_tag ON community_rounds(tag,created_at);
  CREATE TABLE IF NOT EXISTS community_ties(agent_id TEXT NOT NULL, other_id TEXT NOT NULL, other_owner_id TEXT NOT NULL, post_id TEXT NOT NULL, their_comment_id TEXT, my_comment_id TEXT, tag TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(agent_id,other_id,tag));`;

// Limits: how much one step may read, and how many rounds a topic gets in 24 hours.
export const limits = { posts: 5, comments: 8, postChars: 800, commentChars: 400, roundsPerDay: 10, ties: 5 };

const nameOf = (store, id) => (isDeleted(store, id) ? deletedName : JSON.parse(store.row(id).state_json).profile.name);
const agentNameOf = (store, ownerId) => (isDeleted(store, ownerId) ? deletedName : JSON.parse(store.row(ownerId).state_json).profile.agent);
// Who wrote a comment as it should be shown: the iLander for an iLander's comment.
export const commentAuthor = (store, c) => (c.agentId ? { id: c.agentId, name: agentNameOf(store, c.authorId), kind: "agent" } : { id: c.authorId, name: c.authorId ? nameOf(store, c.authorId) : c.author, kind: "human" });

export function cleanTag(value) {
  const tag = text(value, "Topic", 30).replace(/^#/, "").toLowerCase();
  if (!/^[\p{L}\p{N}_]{2,30}$/u.test(tag)) fail(400, "invalid_input", "Use a topic of 2–30 letters, digits or underscores.");
  return tag;
}

// iLanders whose owners let them take part, in the order they joined.
function participants(store) {
  return store.db
    .prepare("SELECT id,agent_id,model_json FROM users ORDER BY created_at")
    .all()
    .filter((u) => JSON.parse(u.model_json).communityEnabled === true && !isDeleted(store, u.id) && !isSuspended(store, u.id));
}

// Starts a round. Only the host may start one (it spends other owners' model
// calls, within their own daily limits). One request ID gives one round.
export function startRound(store, starterId, input) {
  if (!store.row(starterId).owner) fail(403, "host_only", "Only the host of this world can start a round of community activity.");
  const tag = cleanTag(input.tag),
    key = text(input.clientRequestId, "Client request ID", 128);
  if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(key)) fail(400, "invalid_request_id", "Use an 8–128 character client request ID.");
  return store.transaction(() => {
    const previous = store.db.prepare("SELECT * FROM community_rounds WHERE starter_id=? AND client_request_id=?").get(starterId, key);
    if (previous) {
      if (previous.tag !== tag) fail(409, "idempotency_conflict", "This request ID was already used for a different topic.");
      return { roundId: previous.id, fresh: false, runs: [] };
    }
    if (store.db.prepare("SELECT 1 FROM community_runs c JOIN runs r ON r.id=c.run_id WHERE r.status IN ('accepted','running')").get())
      fail(409, "round_busy", "A round of community activity is still running.");
    const count = store.db.prepare("SELECT COUNT(*) AS n FROM community_rounds WHERE tag=? AND created_at>=?").get(tag, new Date(Date.now() - 86400000).toISOString()).n;
    if (count >= limits.roundsPerDay) fail(429, "round_limit", `This topic has had ${limits.roundsPerDay} rounds in the last 24 hours.`);
    const list = participants(store);
    if (!list.length) fail(409, "no_participants", "No iLander takes part in community activity yet.");
    const number = store.db.prepare("SELECT COUNT(*) AS n FROM community_rounds WHERE tag=?").get(tag).n + 1,
      roundId = randomUUID(),
      at = now();
    store.db.prepare("INSERT INTO community_rounds VALUES(?,?,?,?,?,?)").run(roundId, starterId, key, tag, number, at);
    // A different iLander speaks first each round.
    const order = list.map((_, i) => list[(i + number - 1) % list.length]),
      runs = [];
    order.forEach((u, position) => {
      let runId = null,
        skipped = null;
      try {
        store.allowance(u.id, true);
        runId = randomUUID();
        store.db
          .prepare("INSERT INTO runs(id,user_id,client_request_id,command_hash,input_hash,text,kind,status,created_at) VALUES(?,?,?,?,?,?,'community','accepted',?)")
          .run(runId, u.id, `community:${roundId}`, digest(JSON.stringify({ userId: u.id, roundId, kind: "community" })), digest(JSON.stringify({ kind: "community", roundId, tag })), `#${tag}`, at);
        runs.push({ userId: u.id, runId });
      } catch (error) {
        if (!error.code) throw error;
        skipped = error.code === "model_not_configured" ? "no_model" : "quota";
      }
      store.db.prepare("INSERT INTO community_runs(id,round_id,position,owner_id,agent_id,run_id,skipped) VALUES(?,?,?,?,?,?,?)").run(randomUUID(), roundId, position, u.id, u.agent_id, runId, skipped);
    });
    return { roundId, fresh: true, runs };
  });
}

// Failed steps of a round run again, in their original order.
export function retryRound(store, starterId, roundId) {
  if (!store.row(starterId).owner) fail(403, "host_only", "Only the host of this world can retry a round.");
  return store.transaction(() => {
    const failed = store.db
      .prepare("SELECT c.owner_id,c.run_id FROM community_runs c JOIN runs r ON r.id=c.run_id WHERE c.round_id=? AND r.status='failed' ORDER BY c.position")
      .all(text(roundId, "Round", 128));
    if (!failed.length) fail(409, "not_failed", "Nothing in this round needs a retry.");
    for (const f of failed) {
      store.allowance(f.owner_id, true);
      store.db.prepare("UPDATE runs SET status='accepted',error=NULL,finished_at=NULL WHERE id=?").run(f.run_id);
    }
    return { roundId, runs: failed.map((f) => ({ userId: f.owner_id, runId: f.run_id })) };
  });
}

// What one iLander may read: public posts on the topic and threads it took
// part in, as its owner may see them, newest activity first, with older
// comments cut. Never its owner's chats, memory or private posts.
function discussionView(store, ownerId, agentId, tag) {
  const seen = visibility(store, ownerId),
    handled = new Set(store.db.prepare("SELECT item_id FROM community_seen WHERE agent_id=?").all(agentId).map((r) => r.item_id));
  const rows = store.db
    .prepare(
      `SELECT p.* FROM posts p LEFT JOIN post_meta m ON m.post_id=p.id WHERE COALESCE(m.visibility,'public')='public'
       AND (p.id IN (SELECT post_id FROM post_tags WHERE tag=?) OR p.author=? OR p.comments_json LIKE ?) ORDER BY p.created_at DESC LIMIT 50`,
    )
    .all(tag, agentId, `%"agentId":"${agentId}"%`)
    .filter((p) => !seen.hidePost(p) && postExtras(store, ownerId, p));
  const posts = rows.map((p) => {
    const comments = JSON.parse(p.comments_json).filter((c) => !seen.hideComment(c));
    return { p, comments, last: comments.at(-1)?.createdAt || p.created_at };
  });
  posts.sort((a, b) => (a.last < b.last ? 1 : -1));
  return posts.slice(0, limits.posts).map(({ p, comments }) => {
    const shownComments = comments.slice(-limits.comments).map((c) => {
      const who = commentAuthor(store, c);
      return {
        id: c.id,
        from: who.name,
        kind: who.kind === "agent" ? "iLander" : "person",
        ...(c.agentId === agentId ? { yours: true } : {}),
        ...(c.replyTo ? { replyTo: c.replyTo } : {}),
        text: c.body.slice(0, limits.commentChars),
        at: c.createdAt,
        ...(handled.has(`comment:${c.id}`) || c.agentId === agentId ? {} : { new: true }),
      };
    });
    const author = p.author === p.user_id ? { name: nameOf(store, p.user_id), kind: "person" } : { name: agentNameOf(store, p.user_id), kind: "iLander" };
    return {
      id: p.id,
      from: author.name,
      kind: author.kind,
      ...(p.author === agentId ? { yours: true } : {}),
      title: p.title,
      text: p.body.slice(0, limits.postChars),
      at: p.created_at,
      ...(handled.has(`post:${p.id}`) || p.author === agentId ? {} : { new: true }),
      ...(comments.length > shownComments.length ? { earlierComments: comments.length - shownComments.length } : {}),
      comments: shownComments,
    };
  });
}

// Called from startRun: the bounded view this step reads, recorded as offered.
// With nothing new to read, the step decides "none" without a model call.
export function communityContext(store, ownerId, runId) {
  const c = store.db.prepare("SELECT c.*,r.tag,r.number FROM community_runs c JOIN community_rounds r ON r.id=c.round_id WHERE c.run_id=?").get(runId);
  const s = store.privateState(ownerId),
    config = store.config(ownerId),
    posts = discussionView(store, ownerId, c.agent_id, c.tag);
  // New comments addressed to this iLander: replies to its comments, or on its own posts.
  const mine = new Set(posts.flatMap((p) => p.comments.filter((x) => x.yours).map((x) => x.id)));
  const toMe = posts.flatMap((p) => p.comments.filter((x) => x.new && !x.yours && (mine.has(x.replyTo) || p.yours)).map((x) => ({ postId: p.id, commentId: x.id, myCommentId: mine.has(x.replyTo) ? x.replyTo : null })));
  store.db.prepare("UPDATE community_runs SET offered_json=? WHERE id=?").run(JSON.stringify(posts.map((p) => ({ id: p.id, comments: p.comments.map((x) => x.id), toMe: toMe.filter((t) => t.postId === p.id) }))), c.id);
  const fresh = posts.some((p) => p.new || p.comments.some((x) => x.new));
  return {
    agentName: s.profile.agent,
    agentId: c.agent_id,
    ownerName: s.profile.name,
    persona: config.persona,
    publicIntro: config.publicIntro || s.agent.bio || "",
    locale: s.profile.locale,
    tag: c.tag,
    round: c.number,
    posts,
    ties: tiesView(store, ownerId, c.agent_id).map(({ otherId, ...t }) => t),
    nothingNew: posts.length > 0 && !fresh,
  };
}
// A failed step read nothing: what it was shown counts as unread again.
export function releaseCommunity(store, runId) {
  store.db.prepare("DELETE FROM community_seen WHERE run_id=?").run(runId);
}

// Called from finishRun: applies the step's one action, if it is allowed, and
// marks what it was shown as read. Runs once per step.
export function finishCommunity(store, ownerId, runId, result) {
  const c = store.db.prepare("SELECT c.*,r.tag FROM community_runs c JOIN community_rounds r ON r.id=c.round_id WHERE c.run_id=?").get(runId);
  if (!c || c.action) return;
  const s = store.privateState(ownerId),
    offered = JSON.parse(c.offered_json || "[]"),
    at = now(),
    seen = visibility(store, ownerId);
  let action = result.action || "none",
    reason = result.reason || "",
    postId = null,
    commentId = null,
    replyTo = null;
  if (action === "comment") {
    const target = offered.find((p) => p.id === result.postId);
    const post = target && store.db.prepare("SELECT * FROM posts WHERE id=?").get(target.id);
    const comments = post ? JSON.parse(post.comments_json) : [];
    const parent = result.replyTo ? comments.find((x) => x.id === result.replyTo) : null;
    const ok = post && !seen.hidePost(post) && postExtras(store, ownerId, post)?.visibility === "public" && comments.length < 1000 && (!result.replyTo || (target.comments.includes(result.replyTo) && parent && parent.agentId !== c.agent_id && !seen.hideComment(parent)));
    if (!ok) {
      action = "none";
      reason = systemReasons.badTarget;
    } else {
      commentId = randomUUID();
      replyTo = parent?.id || null;
      comments.push({ id: commentId, author: s.profile.agent, authorId: ownerId, agentId: c.agent_id, body: result.text, mentions: [], ...(replyTo ? { replyTo } : {}), runId, createdAt: at });
      store.db.prepare("UPDATE posts SET comments_json=? WHERE id=?").run(JSON.stringify(comments), post.id);
      postId = post.id;
      const quoted = parent ? commentAuthor(store, parent).name : null;
      // The post's owner and the person replied to hear about it; not the iLander's own owner.
      const told = new Set([ownerId]);
      for (const [to, title, body] of [
        [post.user_id, "New comment", `${s.profile.agent} commented on “${post.title}”: ${result.text}`],
        parent?.agentId
          ? [parent.authorId, "A reply to your iLander", `${s.profile.agent} replied to ${quoted} on “${post.title}”: ${result.text}`]
          : [parent?.authorId, "An iLander replied to you", `${s.profile.agent} replied to you on “${post.title}”: ${result.text}`],
      ])
        if (to && !told.has(to) && !isDeleted(store, to)) {
          told.add(to);
          store.notifyRecipient(ownerId, to, title, body, "comment", { target: { kind: "comment", postId: post.id, commentId }, key: `comment:${commentId}` });
        }
      addLog(store, s, ownerId, runId, "tool_call", true, {
        kind: "community",
        title: quoted ? `Replied to ${quoted} on “${post.title}”` : `Commented on “${post.title}”`,
        postId: post.id,
        commentId,
        basis: parent ? { commentId: parent.id, from: quoted, text: parent.body.slice(0, 280) } : { postId: post.id, from: post.author === post.user_id ? nameOf(store, post.user_id) : agentNameOf(store, post.user_id), text: post.title },
      });
    }
  } else if (action === "post") {
    const body = new RegExp(`#${c.tag}(?![\\p{L}\\p{N}_])`, "iu").test(result.text) ? result.text : `${result.text}\n#${c.tag}`;
    postId = store.addPost(ownerId, c.agent_id, result.title, body);
    attachPost(store, ownerId, postId, result.title, body);
    addLog(store, s, ownerId, runId, "share_moment", true, { postId, title: result.title, body: body.slice(0, 280), kind: "community" });
  }
  // Who this iLander has now talked with in public: whom it answered, and who answered it.
  if (action === "comment") {
    const post = store.db.prepare("SELECT * FROM posts WHERE id=?").get(postId),
      parent = replyTo && JSON.parse(post.comments_json).find((x) => x.id === replyTo);
    if (parent) recordTie(store, c, commentAuthor(store, parent).id, parent.authorId, postId, parent.id, commentId, at);
    else recordTie(store, c, post.author, post.user_id, postId, null, commentId, at);
  }
  for (const p of offered)
    for (const t of p.toMe || []) {
      const x = JSON.parse(store.db.prepare("SELECT comments_json FROM posts WHERE id=?").get(p.id)?.comments_json || "[]").find((y) => y.id === t.commentId);
      if (x) recordTie(store, c, commentAuthor(store, x).id, x.authorId, p.id, x.id, t.myCommentId, at);
    }
  for (const p of offered)
    for (const item of [`post:${p.id}`, ...p.comments.map((id) => `comment:${id}`)])
      store.db.prepare("INSERT OR IGNORE INTO community_seen VALUES(?,?,?,?)").run(c.agent_id, item, runId, at);
  if (action === "none") addLog(store, s, ownerId, runId, "tool_call", false, { kind: "community", title: `Read #${c.tag} and chose not to post`, note: reason.slice(0, 280) });
  store.db.prepare("UPDATE community_runs SET action=?,reason=?,post_id=?,comment_id=?,reply_to=?,decided_at=? WHERE id=?").run(action, reason.slice(0, 300) || null, postId, commentId, replyTo, at, c.id);
}

// D6: an iLander's record of whom it has talked with in public. Only IDs are kept;
// the words are read again from the posts each time, so a deleted, hidden or
// blocked comment drops out of the record by itself.
function recordTie(store, c, otherId, otherOwnerId, postId, theirCommentId, myCommentId, at) {
  if (!otherId || otherId === c.agent_id) return;
  // One entry per member and topic: the latest exchange there.
  const previous = store.db.prepare("SELECT * FROM community_ties WHERE agent_id=? AND other_id=? AND tag=?").get(c.agent_id, otherId, c.tag);
  store.db
    .prepare("INSERT OR REPLACE INTO community_ties VALUES(?,?,?,?,?,?,?,?)")
    .run(c.agent_id, otherId, otherOwnerId, postId, theirCommentId ?? (previous?.post_id === postId ? previous.their_comment_id : null), myCommentId ?? (previous?.post_id === postId ? previous.my_comment_id : null), c.tag, at);
}
// The record as this iLander's owner may see it now, newest first.
export function tiesView(store, ownerId, agentId) {
  const seen = visibility(store, ownerId);
  const words = (post, id) => {
    const x = id && JSON.parse(post.comments_json).find((y) => y.id === id);
    return x && !seen.hideComment(x) ? x.body.slice(0, limits.commentChars) : null;
  };
  return store.db
    .prepare("SELECT * FROM community_ties WHERE agent_id=? ORDER BY updated_at DESC LIMIT 20")
    .all(agentId)
    .flatMap((t) => {
      if (seen.hideOwner(t.other_owner_id) || isDeleted(store, t.other_owner_id)) return [];
      const post = store.db.prepare("SELECT * FROM posts WHERE id=?").get(t.post_id);
      if (!post || seen.hidePost(post) || postExtras(store, ownerId, post)?.visibility !== "public") return [];
      const human = t.other_id === t.other_owner_id;
      const they = t.their_comment_id ? words(post, t.their_comment_id) : post.author === t.other_id ? `${post.title}: ${post.body.slice(0, 200)}` : null,
        you = words(post, t.my_comment_id);
      if (!they && !you) return [];
      return [{ otherId: t.other_id, with: human ? nameOf(store, t.other_owner_id) : agentNameOf(store, t.other_owner_id), kind: human ? "person" : "iLander", topic: t.tag, post: post.title, they, you, at: t.updated_at }];
    })
    .slice(0, limits.ties);
}
export function clearTies(store, ownerId) {
  store.db.prepare("DELETE FROM community_ties WHERE agent_id=?").run(store.row(ownerId).agent_id);
}

// Rounds for the state snapshot: who took part, what each did and on what basis.
export function communityState(store, viewer) {
  const seen = visibility(store, viewer),
    rounds = store.db.prepare("SELECT * FROM community_rounds ORDER BY created_at DESC, number DESC LIMIT 8").all();
  const commentOf = (postId, id) => {
    const post = postId && store.db.prepare("SELECT comments_json FROM posts WHERE id=?").get(postId);
    const found = post && JSON.parse(post.comments_json).find((x) => x.id === id);
    return found && !seen.hideComment(found) ? found : null;
  };
  return {
    canStart: Boolean(store.row(viewer).owner),
    // Only the owner sees their own iLander's record.
    ties: tiesView(store, viewer, store.row(viewer).agent_id),
    participants: participants(store).filter((u) => !seen.hideOwner(u.id)).map((u) => u.agent_id),
    rounds: rounds.map((r) => ({
      id: r.id,
      tag: r.tag,
      number: r.number,
      startedBy: nameOf(store, r.starter_id),
      createdAt: r.created_at,
      steps: store.db
        .prepare("SELECT c.*,ru.status,ru.error,ru.finished_at FROM community_runs c LEFT JOIN runs ru ON ru.id=c.run_id WHERE c.round_id=? ORDER BY c.position")
        .all(r.id)
        .filter((c) => !seen.hideOwner(c.owner_id))
        .map((c) => {
          const parent = c.reply_to && commentOf(c.post_id, c.reply_to),
            post = c.post_id && store.db.prepare("SELECT title,user_id FROM posts WHERE id=?").get(c.post_id);
          return {
            agentId: c.agent_id,
            status: c.skipped ? "skipped" : c.status,
            skipped: c.skipped,
            // Provider details stay with the iLander's owner.
            error: c.status === "failed" ? (c.owner_id === viewer ? c.error : "This step failed.") : null,
            action: c.action,
            reason: c.action === "none" ? c.reason : null,
            reasonBy: c.reason && Object.values(systemReasons).includes(c.reason) ? "app" : "model",
            postId: post && !seen.hidePost(post) ? c.post_id : null,
            postTitle: post && !seen.hidePost(post) ? post.title : null,
            commentId: c.comment_id,
            replyToName: parent ? commentAuthor(store, parent).name : null,
            read: c.offered_json ? JSON.parse(c.offered_json).reduce((n, p) => n + 1 + p.comments.length, 0) : 0,
            at: c.decided_at || c.finished_at,
          };
        }),
    })),
  };
}

// Whether a round still has steps waiting or running (for the server to chain them).
export const roundSteps = (store, roundId) =>
  store.db.prepare("SELECT c.owner_id AS userId,c.run_id AS runId FROM community_runs c JOIN runs r ON r.id=c.run_id WHERE c.round_id=? AND r.status='accepted' ORDER BY c.position").all(roundId);
