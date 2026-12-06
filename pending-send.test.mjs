import test from 'node:test';
import assert from 'node:assert/strict';
import {pendingKey,createPending,savePending,loadPending,removePending,clearPendingIdentity,resultExpired,resultExpiryMs} from './client/pending-send.js';

function memoryStorage() {
  const items = new Map();
  return {
    get length() { return items.size; },
    key: i => [...items.keys()][i] ?? null,
    getItem: k => items.has(k) ? items.get(k) : null,
    setItem: (k, v) => items.set(k, String(v)),
    removeItem: k => items.delete(k),
    items,
  };
}

test('pending keys follow the original format and only encode the identity', () => {
  assert.equal(pendingKey('user:1/a', 'agent-1', 'request-0001'), 'chat-pending-send:v1:user%3A1%2Fa:agent-1:request-0001');
});

test('pending records are scoped to one account and agent, sorted, and removable', () => {
  const s = memoryStorage();
  const later = createPending('second', 'request-0002', '2026-10-18T10:00:01.000Z');
  const first = createPending('first', 'request-0001', '2026-10-18T10:00:00.000Z');
  savePending(s, 'alice', 'agent-a', later);
  savePending(s, 'alice', 'agent-a', first);
  savePending(s, 'alice', 'agent-b', createPending('other agent', 'request-0003'));
  savePending(s, 'bob', 'agent-a', createPending('other user', 'request-0004'));
  assert.deepEqual(loadPending(s, 'alice', 'agent-a').map(r => r.message.body), ['first', 'second']);
  removePending(s, 'alice', 'agent-a', 'request-0001');
  assert.deepEqual(loadPending(s, 'alice', 'agent-a').map(r => r.clientRequestId), ['request-0002']);
  clearPendingIdentity(s, 'alice');
  assert.equal(loadPending(s, 'alice', 'agent-a').length, 0);
  assert.equal(loadPending(s, 'alice', 'agent-b').length, 0);
  assert.equal(loadPending(s, 'bob', 'agent-a').length, 1);
});

test('tampered, moved or malformed records are skipped without being deleted', () => {
  const s = memoryStorage(), good = createPending('hello', 'request-0001');
  // A record copied under another account's key fails the key recomputation check.
  s.setItem(pendingKey('alice', 'agent-a', 'request-0009'), JSON.stringify(good));
  s.setItem(pendingKey('alice', 'agent-a', 'request-0002'), JSON.stringify({...createPending('x', 'request-0002'), commandHash:'not-a-hash'}));
  s.setItem(pendingKey('alice', 'agent-a', 'request-0003'), JSON.stringify({...createPending('x', 'request-0003'), message:{...createPending('x','request-0003').message, direction:'to_user'}}));
  s.setItem(pendingKey('alice', 'agent-a', 'request-0004'), '{not json');
  s.setItem(pendingKey('alice', 'agent-a', 'request-0005'), JSON.stringify({...createPending('x', 'request-0005'), message:{...createPending('x','request-0005').message, id:'msg-other'}}));
  savePending(s, 'alice', 'agent-a', {...createPending('accepted', 'request-0006'), commandHash:'a'.repeat(64), acceptedAt:'2026-10-18T10:00:00.000Z'});
  assert.deepEqual(loadPending(s, 'alice', 'agent-a').map(r => r.clientRequestId), ['request-0006']);
  assert.equal(s.items.size, 6);
});

test('storage failures fall back to empty results instead of throwing', () => {
  const broken = {get length() { throw new Error('blocked'); }, key() { throw new Error('blocked'); }, getItem() { throw new Error('blocked'); }, setItem() { throw new Error('quota'); }, removeItem() { throw new Error('blocked'); }};
  assert.equal(savePending(broken, 'alice', 'agent-a', createPending('x', 'request-0001')), false);
  assert.deepEqual(loadPending(broken, 'alice', 'agent-a'), []);
  removePending(broken, 'alice', 'agent-a', 'request-0001');
  clearPendingIdentity(broken, 'alice');
});

test('results expire 14 days after acceptance; missing or unreadable acceptedAt never expires', () => {
  const accepted = Date.parse('2026-10-01T00:00:00.000Z');
  const record = {acceptedAt:new Date(accepted).toISOString()};
  assert.equal(resultExpiryMs, 1209600000);
  assert.equal(resultExpired(record, accepted + resultExpiryMs - 1), false);
  assert.equal(resultExpired(record, accepted + resultExpiryMs), true);
  assert.equal(resultExpired({acceptedAt:null}, Date.now() + 10 * resultExpiryMs), false);
  assert.equal(resultExpired({acceptedAt:'not a date'}, Date.now() + 10 * resultExpiryMs), false);
});
