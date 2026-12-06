// Locally persisted chat sends, following the original client's record shape:
// written before the POST, scoped to one account and one agent, and validated on load.
export const pendingPrefix = 'chat-pending-send:v1:';
export const resultExpiryMs = 1209600000; // 14 days from acceptedAt, measured on this device.
const hash = /^[0-9a-f]{64}$/;
const optionalText = value => value === null || typeof value === 'string';

export const pendingKey = (identity, agentId, clientRequestId) =>
  `${pendingPrefix}${encodeURIComponent(identity)}:${agentId}:${clientRequestId}`;
const scope = (identity, agentId) => `${pendingPrefix}${encodeURIComponent(identity)}:${agentId}:`;

// data: {attachments:[…], voice:{…}} for photos, files and voice messages; the
// uploads already exist on the server, so a resend sends only their IDs.
export function createPending(text, clientRequestId, createdAt = new Date().toISOString(), data = null) {
  const messageType = data?.voice ? 'voice' : data?.attachments?.length ? 'material' : 'text';
  return {
    clientRequestId,
    message: {id:'msg-' + clientRequestId, clientRequestId, direction:'to_agent', body:text, createdAt, messageType, read:false, ...(data ? {data} : {})},
    replyToMessageId:null, commandHash:null, acceptedAt:null, canonicalMessageId:null, terminalErrorCode:null,
  };
}

const validData = data => Boolean(data) && typeof data === 'object'
  && ((Array.isArray(data.attachments) && data.attachments.length > 0 && data.attachments.every(a => typeof a?.id === 'string'))
    || (data.voice && typeof data.voice.mediaId === 'string'));

// Rejects records whose stored key does not match their own scope and ID.
export function validPending(key, value, identity, agentId) {
  const m = value?.message;
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && typeof value.clientRequestId === 'string'
    && key === pendingKey(identity, agentId, value.clientRequestId)
    && m && typeof m === 'object' && m.id === 'msg-' + value.clientRequestId
    && m.clientRequestId === value.clientRequestId && m.direction === 'to_agent'
    && typeof m.createdAt === 'string' && typeof m.messageType === 'string'
    && typeof m.read === 'boolean' && typeof m.body === 'string' && (m.body.length > 0 || validData(m.data))
    && optionalText(value.replyToMessageId ?? null)
    && (value.commandHash === null || (typeof value.commandHash === 'string' && hash.test(value.commandHash)))
    && optionalText(value.acceptedAt) && optionalText(value.canonicalMessageId) && optionalText(value.terminalErrorCode);
}

export function savePending(storage, identity, agentId, record) {
  try { storage.setItem(pendingKey(identity, agentId, record.clientRequestId), JSON.stringify(record)); return true; }
  catch { return false; }
}

// Invalid records are skipped, not deleted.
export function loadPending(storage, identity, agentId) {
  const records = [];
  try {
    const prefix = scope(identity, agentId);
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(prefix)) continue;
      try {
        const value = JSON.parse(storage.getItem(key));
        if (validPending(key, value, identity, agentId)) records.push(value);
      } catch {}
    }
  } catch { return []; }
  return records.sort((a, b) => a.message.createdAt.localeCompare(b.message.createdAt));
}

export function removePending(storage, identity, agentId, clientRequestId) {
  try { storage.removeItem(pendingKey(identity, agentId, clientRequestId)); } catch {}
}

// Browser storage is shared by every account on this device, so sign-out clears
// that account's records (the mobile original keeps them in its app sandbox).
export function clearPendingIdentity(storage, identity) {
  try {
    const prefix = `${pendingPrefix}${encodeURIComponent(identity)}:`, keys = [];
    for (let i = 0; i < storage.length; i++) if (storage.key(i)?.startsWith(prefix)) keys.push(storage.key(i));
    for (const key of keys) storage.removeItem(key);
  } catch {}
}

// A missing or unreadable acceptedAt never expires, as in the original.
export function resultExpired(record, timestamp = Date.now()) {
  const accepted = Date.parse(record.acceptedAt ?? '');
  return Number.isFinite(accepted) && timestamp - accepted >= resultExpiryMs;
}
