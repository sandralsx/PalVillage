// Post images, visibility, @mentions and #topics
// (reconstruction/COMMUNITY-DESIGN.md, evidence/phase13).
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, unlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fail, now, text } from "./store.mjs";
import { visibility as seenBy, isDeleted } from "./safety.mjs";
import { groupMediaAccess } from "./groups.mjs";

export const communitySchema = `
  CREATE TABLE IF NOT EXISTS media(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), mime TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL, post_id TEXT);
  CREATE TABLE IF NOT EXISTS post_meta(post_id TEXT PRIMARY KEY REFERENCES posts(id), visibility TEXT NOT NULL CHECK(visibility IN ('public','only_me')), media_json TEXT NOT NULL DEFAULT '[]', mentions_json TEXT NOT NULL DEFAULT '[]');
  CREATE TABLE IF NOT EXISTS post_tags(post_id TEXT NOT NULL REFERENCES posts(id), tag TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(post_id,tag));
  CREATE TABLE IF NOT EXISTS chat_attachments(media_id TEXT PRIMARY KEY REFERENCES media(id), owner_id TEXT NOT NULL REFERENCES users(id), kind TEXT NOT NULL CHECK(kind IN ('image','file','voice')), name TEXT, message_id TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS visitor_media(media_id TEXT PRIMARY KEY REFERENCES media(id), thread_id TEXT NOT NULL REFERENCES agent_threads(id), message_id TEXT NOT NULL REFERENCES agent_thread_messages(id), unseen INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS visitor_media_thread ON visitor_media(thread_id);
  CREATE INDEX IF NOT EXISTS media_owner ON media(owner_id,created_at);
  CREATE INDEX IF NOT EXISTS post_tag_tag ON post_tags(tag,created_at);`;

export const communityActions = ["post-visibility", "delete-post"];
export const maxImages = 9,
  maxImageBytes = 5 * 1024 * 1024,
  maxUploadsPerDay = 60,
  maxMentions = 10;
const uploadTtl = 24 * 3600000;

// The real type from the file's first bytes; the declared type is not trusted.
export function imageType(bytes) {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length > 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (bytes.length > 12 && bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}
// Chat attachments (MEDIA-I18N-DESIGN.md §3–4): UTF-8 text files and recorded audio.
export const maxFileBytes = 200 * 1024,
  maxVoiceBytes = 5 * 1024 * 1024;
export function textType(bytes) {
  if (bytes.includes(0)) return null;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return "text/plain; charset=utf-8";
  } catch {
    return null;
  }
}
export function audioType(bytes) {
  const ascii = (a, b) => bytes.subarray(a, b).toString("latin1");
  if (bytes.length > 4 && bytes.readUInt32BE(0) === 0x1a45dfa3) return "audio/webm";
  if (bytes.length > 4 && ascii(0, 4) === "OggS") return "audio/ogg";
  if (bytes.length > 12 && ascii(4, 8) === "ftyp") return "audio/mp4";
  if (bytes.length > 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "audio/wav";
  if (bytes.length > 3 && (ascii(0, 3) === "ID3" || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0))) return "audio/mpeg";
  return null;
}
// A file name for display and download: no folders, no control characters.
const fileName = (value) =>
  String(value ?? "")
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f"]/g, "")
    .trim()
    .slice(0, 120) || "file.txt";
const uploadDir = (store) => join(store.directory, "uploads");
const filePath = (store, id) => join(uploadDir(store), id);

export const uploadLimit = (kind) => (kind === "voice" ? maxVoiceBytes : kind === "file" ? maxFileBytes : maxImageBytes);
export function saveUpload(store, userId, bytes, { kind = "image", name } = {}) {
  if (!["image", "file", "voice"].includes(kind)) fail(400, "invalid_input", "Choose what you are uploading.");
  if (!bytes.length) fail(400, "invalid_input", kind === "image" ? "Choose an image to upload." : "Choose a file to upload.");
  if (bytes.length > uploadLimit(kind))
    fail(413, "upload_too_large", kind === "voice" ? "A voice message can be up to 5 MB." : kind === "file" ? "A file can be up to 200 KB." : "Each image can be up to 5 MB.");
  const mime = kind === "voice" ? audioType(bytes) : kind === "file" ? textType(bytes) : imageType(bytes);
  if (!mime)
    fail(415, "unsupported_upload", kind === "voice" ? "This recording format is not supported." : kind === "file" ? "Only plain-text files (UTF-8) can be attached." : "Use a JPEG, PNG, WebP or GIF image.");
  const today = store.db
    .prepare("SELECT COUNT(*) AS n FROM media WHERE owner_id=? AND created_at>=?")
    .get(userId, new Date(Date.now() - 86400000).toISOString()).n;
  if (today >= maxUploadsPerDay) fail(429, "upload_limit", "You have uploaded a lot of images today. Try again tomorrow.");
  const id = randomUUID();
  mkdirSync(uploadDir(store), { recursive: true, mode: 0o700 });
  writeFileSync(filePath(store, id), bytes, { mode: 0o600, flag: "wx" });
  store.db.prepare("INSERT INTO media(id,owner_id,mime,size,created_at) VALUES(?,?,?,?,?)").run(id, userId, mime, bytes.length, now());
  // Files and recordings are only for chats; they keep their name until sent.
  if (kind !== "image")
    store.db.prepare("INSERT INTO chat_attachments(media_id,owner_id,kind,name,created_at) VALUES(?,?,?,?,?)").run(id, userId, kind, kind === "file" ? fileName(name) : "voice", now());
  return { id, mime, size: bytes.length, kind, ...(kind === "file" ? { name: fileName(name) } : {}) };
}

export function removeMedia(store, ids) {
  for (const id of ids) {
    store.db.prepare("DELETE FROM chat_attachments WHERE media_id=?").run(id);
    store.db.prepare("DELETE FROM visitor_media WHERE media_id=?").run(id);
    store.db.prepare("DELETE FROM media WHERE id=?").run(id);
    try {
      unlinkSync(filePath(store, id));
    } catch {}
  }
}
// Unused uploads older than a day are removed.
export function cleanupUploads(store, at = Date.now()) {
  const stale = store.db
    .prepare("SELECT id FROM media WHERE post_id IS NULL AND id NOT IN (SELECT media_id FROM group_media) AND id NOT IN (SELECT media_id FROM visitor_media) AND id NOT IN (SELECT media_id FROM chat_attachments WHERE message_id IS NOT NULL) AND created_at<?")
    .all(new Date(at - uploadTtl).toISOString());
  removeMedia(store, stale.map((r) => r.id));
  return stale.length;
}

const metaOf = (store, postId) => {
  const m = store.db.prepare("SELECT * FROM post_meta WHERE post_id=?").get(postId);
  return m ? { visibility: m.visibility, media: JSON.parse(m.media_json), mentions: JSON.parse(m.mentions_json) } : { visibility: "public", media: [], mentions: [] };
};

// Someone may see an image when they may see its post; an unattached upload only by its owner;
// a photo in a visitor conversation only by the visitor and the agent's owner.
export function readMedia(store, viewer, id) {
  const m = store.db.prepare("SELECT * FROM media WHERE id=?").get(text(id, "Image", 128));
  if (!m) fail(404, "not_found", "This image is unavailable.");
  const inGroup = groupMediaAccess(store, viewer, m.id);
  if (inGroup === false) fail(404, "not_found", "This image is unavailable.");
  const thread = store.db.prepare("SELECT t.owner_id,t.visitor_id FROM visitor_media v JOIN agent_threads t ON t.id=v.thread_id WHERE v.media_id=?").get(m.id);
  if (m.owner_id !== viewer && inGroup === null && thread?.owner_id !== viewer) {
    const post = m.post_id && store.db.prepare("SELECT id,user_id FROM posts WHERE id=?").get(m.post_id);
    if (!post || metaOf(store, post.id).visibility !== "public" || seenBy(store, viewer).hidePost(post)) fail(404, "not_found", "This image is unavailable.");
  }
  const link = store.db.prepare("SELECT kind,name FROM chat_attachments WHERE media_id=?").get(m.id);
  return { mime: m.mime, bytes: readFileSync(filePath(store, m.id)), ...(link?.kind === "file" ? { name: link.name } : {}) };
}

// #words: letters (any script), digits and underscores, 2-30 characters.
export function hashtags(value) {
  const found = new Set();
  for (const match of String(value).matchAll(/(^|[^\p{L}\p{N}_&])#([\p{L}\p{N}_]{2,30})/gu)) found.add(match[2].toLowerCase());
  return [...found].slice(0, 20);
}

// Keeps only mentions whose "@name" really appears in the text.
function resolveMentions(store, authorId, value, mentions) {
  if (mentions === undefined) return [];
  if (!Array.isArray(mentions) || mentions.length > maxMentions) fail(400, "invalid_input", `Mention up to ${maxMentions} people.`);
  const seen = seenBy(store, authorId),
    out = new Map();
  for (const raw of mentions) {
    const id = text(raw?.id ?? raw, "Mention", 128);
    const row = store.db.prepare("SELECT id,agent_id,state_json FROM users WHERE id=? OR agent_id=?").get(id, id);
    if (!row || seen.hideOwner(row.id)) continue;
    const profile = JSON.parse(row.state_json).profile,
      name = id === row.agent_id ? profile.agent : profile.name;
    if (String(value).includes("@" + name)) out.set(id, { id, name, ownerId: row.id });
  }
  return [...out.values()];
}
function notifyMentions(store, authorId, authorName, list, where, target) {
  for (const m of list)
    store.notifyRecipient(authorId, m.ownerId, "You were mentioned", `${authorName} mentioned ${m.id === m.ownerId ? "you" : m.name} in ${where}.`, "mention", { target, key: `mention:${target.commentId || target.postId}:${m.id}` });
}

// Called right after a post is created (by a person or an agent).
export function attachPost(store, authorId, postId, title, body, extras = {}) {
  const visibility = extras.visibility ?? "public";
  if (!["public", "only_me"].includes(visibility)) fail(400, "invalid_input", "Choose who can see this post.");
  let media = [];
  if (extras.media !== undefined) {
    if (!Array.isArray(extras.media) || extras.media.length > maxImages || new Set(extras.media).size !== extras.media.length)
      fail(400, "invalid_input", `Add up to ${maxImages} images.`);
    for (const id of extras.media) {
      const m = store.db.prepare("SELECT * FROM media WHERE id=?").get(text(id, "Image", 128));
      if (!m || m.owner_id !== authorId || m.post_id || !m.mime.startsWith("image/") || store.db.prepare("SELECT 1 FROM group_media WHERE media_id=?").get(m.id) || store.db.prepare("SELECT 1 FROM chat_attachments WHERE media_id=?").get(m.id) || store.db.prepare("SELECT 1 FROM visitor_media WHERE media_id=?").get(m.id)) fail(400, "invalid_input", "One of the images is unavailable. Upload it again.");
    }
    media = extras.media;
    for (const id of media) store.db.prepare("UPDATE media SET post_id=? WHERE id=?").run(postId, id);
  }
  const mentions = resolveMentions(store, authorId, `${title}\n${body}`, extras.mentions);
  store.db.prepare("INSERT INTO post_meta VALUES(?,?,?,?)").run(postId, visibility, JSON.stringify(media), JSON.stringify(mentions.map(({ id, name }) => ({ id, name }))));
  for (const tag of hashtags(`${title}\n${body}`)) store.db.prepare("INSERT OR IGNORE INTO post_tags VALUES(?,?,?)").run(postId, tag, now());
  if (visibility === "public") {
    const name = JSON.parse(store.row(authorId).state_json).profile.name;
    notifyMentions(store, authorId, name, mentions, `a post: “${title}”`, { kind: "post", postId });
  }
}
// Mentions in a comment; returns what to store on the comment.
export function commentMentions(store, authorId, authorName, body, mentions, postTitle, target) {
  const list = resolveMentions(store, authorId, body, mentions);
  notifyMentions(store, authorId, authorName, list, `a comment on “${postTitle}”`, target);
  return list.map(({ id, name }) => ({ id, name }));
}

export function deletePostData(store, postId) {
  removeMedia(store, store.db.prepare("SELECT id FROM media WHERE post_id=?").all(postId).map((r) => r.id));
  store.db.prepare("DELETE FROM post_tags WHERE post_id=?").run(postId);
  store.db.prepare("DELETE FROM agent_feedback WHERE post_id=?").run(postId);
  store.db.prepare("DELETE FROM post_revisions WHERE post_id=?").run(postId);
  store.db.prepare("DELETE FROM work_posts WHERE post_id=?").run(postId);
  store.db.prepare("DELETE FROM post_meta WHERE post_id=?").run(postId);
  store.db.prepare("DELETE FROM likes WHERE post_id=?").run(postId);
  store.db.prepare("DELETE FROM saves WHERE post_id=?").run(postId);
  store.db.prepare("DELETE FROM posts WHERE id=?").run(postId);
}
export function deleteUserMedia(store, userId) {
  removeMedia(store, store.db.prepare("SELECT id FROM media WHERE owner_id=?").all(userId).map((r) => r.id));
}

export function communityAction(store, id, s, a) {
  const post = store.db.prepare("SELECT * FROM posts WHERE id=?").get(text(a.id, "Post", 128));
  if (!post || post.user_id !== id) fail(404, "not_found", "This post is unavailable.");
  if (a.type === "delete-post") return deletePostData(store, post.id);
  if (!["public", "only_me"].includes(a.visibility)) fail(400, "invalid_input", "Choose who can see this post.");
  if (!store.db.prepare("SELECT 1 FROM post_meta WHERE post_id=?").get(post.id))
    store.db.prepare("INSERT INTO post_meta(post_id,visibility) VALUES(?,?)").run(post.id, a.visibility);
  else store.db.prepare("UPDATE post_meta SET visibility=? WHERE post_id=?").run(a.visibility, post.id);
}

// Post fields for the state snapshot, and whether this viewer may see it.
export function postExtras(store, viewer, post) {
  const meta = metaOf(store, post.id);
  if (meta.visibility !== "public" && post.user_id !== viewer) return null;
  return {
    visibility: meta.visibility,
    media: meta.media,
    mentions: meta.mentions,
    tags: store.db.prepare("SELECT tag FROM post_tags WHERE post_id=?").all(post.id).map((r) => r.tag),
  };
}
export function trendingTags(store, viewer) {
  const seen = seenBy(store, viewer);
  const rows = store.db
    .prepare("SELECT t.tag,p.id,p.user_id,COALESCE(m.visibility,'public') AS v FROM post_tags t JOIN posts p ON p.id=t.post_id LEFT JOIN post_meta m ON m.post_id=p.id WHERE t.created_at>=?")
    .all(new Date(Date.now() - 7 * 86400000).toISOString());
  const counts = new Map();
  for (const r of rows) if (r.v === "public" && !seen.hidePost(r) && !isDeleted(store, r.user_id)) counts.set(r.tag, (counts.get(r.tag) || 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10).map(([tag, count]) => ({ tag, count }));
}
