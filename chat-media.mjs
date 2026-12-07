// Photos, text files and voice messages in a person's chat with their own
// Pal (reconstruction/MEDIA-I18N-DESIGN.md §3–4, evidence/phase15).
// Uploads go through POST /api/uploads; a message binds them, and only the
// owner can read them back.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fail, text } from "./store.mjs";
import { removeMedia } from "./community.mjs";
import { requestModel } from "./model-network.mjs";

export const maxChatImages = 4,
  maxChatFiles = 2,
  minVoiceMs = 1000,
  maxVoiceMs = 120000,
  waveformBars = 48,
  maxFileChars = 16000;

const bytesOf = (store, id) => readFileSync(join(store.directory, "uploads", id));
const clock = (ms) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

// Checks and binds the uploads named by a new chat message. Returns what the
// message keeps about them (no file contents).
export function bindChatMedia(store, userId, messageId, { attachments, voice } = {}) {
  const out = [];
  const take = (id, allowed) => {
    const m = store.db.prepare("SELECT * FROM media WHERE id=? AND owner_id=?").get(text(id, "Attachment", 128), userId);
    const link = m && store.db.prepare("SELECT * FROM chat_attachments WHERE media_id=?").get(m.id);
    const kind = link?.kind || (m?.mime.startsWith("image/") ? "image" : null);
    if (!m || m.post_id || link?.message_id || !allowed.includes(kind) || store.db.prepare("SELECT 1 FROM group_media WHERE media_id=?").get(m.id) || store.db.prepare("SELECT 1 FROM visitor_media WHERE media_id=?").get(m.id))
      fail(400, "invalid_input", "One of the attachments is unavailable. Add it again.");
    if (link) store.db.prepare("UPDATE chat_attachments SET message_id=? WHERE media_id=?").run(messageId, m.id);
    else store.db.prepare("INSERT INTO chat_attachments(media_id,owner_id,kind,name,message_id,created_at) VALUES(?,?,?,?,?,?)").run(m.id, userId, kind, null, messageId, m.created_at);
    return { id: m.id, kind, mime: m.mime, size: m.size, ...(kind === "file" ? { name: link.name } : {}) };
  };
  if (attachments !== undefined) {
    if (!Array.isArray(attachments) || new Set(attachments).size !== attachments.length || attachments.length > maxChatImages + maxChatFiles)
      fail(400, "invalid_input", `Attach up to ${maxChatImages} photos and ${maxChatFiles} files.`);
    for (const id of attachments) out.push(take(id, ["image", "file"]));
    if (out.filter((a) => a.kind === "image").length > maxChatImages) fail(400, "invalid_input", `Attach up to ${maxChatImages} photos.`);
    if (out.filter((a) => a.kind === "file").length > maxChatFiles) fail(400, "invalid_input", `Attach up to ${maxChatFiles} files.`);
  }
  if (voice !== undefined && voice !== null) {
    if (typeof voice !== "object" || Array.isArray(voice)) fail(400, "invalid_input", "This voice message is unavailable.");
    const durationMs = voice.durationMs;
    if (!Number.isSafeInteger(durationMs) || durationMs < minVoiceMs || durationMs > maxVoiceMs + 1000)
      fail(400, "voice_length", "A voice message can be 1 second to 2 minutes long.");
    const waveform = Array.isArray(voice.waveform) ? voice.waveform.slice(0, waveformBars).map((v) => (Number.isFinite(v) ? Math.round(Math.min(1, Math.max(0, v)) * 100) / 100 : 0)) : [];
    const transcript = voice.transcript === undefined || voice.transcript === null ? "" : text(voice.transcript, "Transcript", 4000, false);
    out.push({ ...take(voice.mediaId, ["voice"]), durationMs, waveform, transcript, transcriptSource: transcript ? "browser" : null });
  }
  return out;
}

// A visitor's message may carry one photo. It must be the visitor's own upload,
// not yet used anywhere. The agent's owner can see it, and it goes to the owner's model.
export const maxVisitorImages = 1;
export function checkVisitorMedia(media) {
  if (media === undefined) return [];
  if (!Array.isArray(media) || media.length > maxVisitorImages) fail(400, "invalid_input", "A message can have one photo.");
  return media.map((id) => text(id, "Photo", 128));
}
export function bindVisitorMedia(store, visitorId, threadId, messageId, media, at) {
  for (const id of media) {
    const m = store.db.prepare("SELECT * FROM media WHERE id=? AND owner_id=?").get(id, visitorId);
    if (!m || m.post_id || !m.mime.startsWith("image/") || ["chat_attachments", "group_media", "visitor_media"].some((t) => store.db.prepare(`SELECT 1 FROM ${t} WHERE media_id=?`).get(id)))
      fail(400, "invalid_input", "This photo is unavailable. Add it again.");
    store.db.prepare("INSERT INTO visitor_media(media_id,thread_id,message_id,created_at) VALUES(?,?,?,?)").run(id, threadId, messageId, at);
  }
}
// One message of a visitor conversation as the model reads it. Only the message
// being answered carries the photo itself.
export function visitorModelInput(store, message, latest) {
  const notes = [],
    images = [];
  for (const { media_id: id, unseen } of store.db.prepare("SELECT media_id,unseen FROM visitor_media WHERE message_id=?").all(message.id)) {
    if (!latest) {
      notes.push(unseen ? "[They shared a photo earlier, but you could not view it]" : "[A photo they shared earlier]");
      continue;
    }
    try {
      const { mime } = store.db.prepare("SELECT mime FROM media WHERE id=?").get(id);
      images.push(`data:${mime};base64,${bytesOf(store, id).toString("base64")}`);
    } catch {
      notes.push("[A photo that is no longer available]");
    }
  }
  return { content: [message.text, ...notes].filter(Boolean).join("\n\n"), images };
}

// Deleting a message deletes its files.
export const releaseChatMedia = (store, attachments = []) => removeMedia(store, attachments.map((a) => a.id));

// The words the model reads for one message. Only the newest message carries
// the photos themselves and the full text of its files.
export function modelInput(store, message, latest) {
  const notes = [],
    images = [];
  for (const a of message.attachments || []) {
    if (a.kind === "image") {
      if (latest) {
        try {
          images.push(`data:${a.mime};base64,${bytesOf(store, a.id).toString("base64")}`);
        } catch {
          notes.push("[A photo that is no longer available]");
        }
      } else notes.push("[A photo they shared earlier]");
    } else if (a.kind === "file") {
      if (!latest) {
        notes.push(`[A file they shared earlier: “${a.name}”]`);
        continue;
      }
      let content = "";
      try {
        content = bytesOf(store, a.id).toString("utf8");
      } catch {}
      notes.push(`Attached file “${a.name}”${content.length > maxFileChars ? ` (first ${maxFileChars} characters)` : ""}:\n"""\n${content.slice(0, maxFileChars)}\n"""`);
    } else if (a.kind === "voice")
      notes.push(a.transcript ? `[Voice message, ${clock(a.durationMs)}] ${a.transcript}` : `[Voice message, ${clock(a.durationMs)}. It could not be transcribed, so you cannot hear what was said.]`);
  }
  return { text: [message.text, ...notes].filter(Boolean).join("\n\n"), images };
}

// OpenAI-compatible speech to text: POST {base}/audio/transcriptions.
export async function transcribe(config, { bytes, mime, language }, { timeoutMs = 45000 } = {}) {
  const boundary = "palvillage" + randomUUID().replace(/-/g, "");
  const ext = { "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/wav": "wav" }[mime] || "webm";
  const field = (name, value) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  const body = Buffer.concat([
    field("model", config.transcribeModel),
    ...(language ? [field("language", language)] : []),
    field("response_format", "json"),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="voice.${ext}"\r\nContent-Type: ${mime}\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const headers = { "Content-Type": `multipart/form-data; boundary=${boundary}` };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  const response = await requestModel(config.baseURL.replace(/\/+$/, "") + "/audio/transcriptions", { headers, body, allowPrivate: config.allowPrivate === true, timeoutMs });
  if (!response.ok) throw new Error(`Transcription returned HTTP ${response.status}.`);
  const value = JSON.parse(response.raw)?.text;
  if (typeof value !== "string") throw new Error("Transcription returned no text.");
  return value.trim().slice(0, 4000);
}

// Before a chat reply: transcribe this run's voice message with the owner's
// speech-to-text model when one is set (the browser's words are the fallback),
// then give every message its model text.
export async function prepareChatRun(store, userId, run, { timeoutMs } = {}) {
  const own = run.state.messages.filter((m) => m.from === "you" && m.runId === run.id).at(-1);
  const voice = own?.attachments?.find((a) => a.kind === "voice");
  if (voice && run.config.transcribeModel && run.config.baseURL) {
    try {
      const row = store.db.prepare("SELECT mime FROM media WHERE id=?").get(voice.id);
      const transcript = await transcribe(run.config, { bytes: bytesOf(store, voice.id), mime: row.mime, language: run.state.profile.locale === "zh-CN" ? "zh" : undefined }, { timeoutMs });
      if (transcript) {
        voice.transcript = transcript;
        voice.transcriptSource = "model";
        store.setTranscript(userId, own.id, voice.id, transcript);
      }
    } catch {
      // The browser's transcript, if any, is used instead.
    }
  }
  for (const m of run.state.messages) {
    if (!m.attachments?.length) continue;
    const input = modelInput(store, m, m === own);
    m.modelText = input.text;
    if (input.images.length) m.images = input.images;
  }
}
