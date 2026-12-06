import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { isPublicAddress, requestModel } from './model-network.mjs';

async function localServer(t, handler) {
  let connections = 0, requests = 0;
  const server = createServer((req, res) => { requests++; req.resume(); handler(req, res); });
  server.on('connection', () => { connections++; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { server, get port() { return server.address().port; }, get connections() { return connections; }, get requests() { return requests; } };
}

test('public address classifier rejects private, reserved, mapped and transitional destinations', () => {
  for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '2001:4860:4860::8888', '2606:4700:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPublicAddress(address), true, address);
  for (const address of ['0.0.0.0', '0.1.2.3', '10.1.2.3', '100.64.0.1', '100.127.255.254', '127.0.0.1', '127.255.255.254', '169.254.169.254', '172.16.0.1', '172.31.255.254', '192.0.0.1', '192.0.2.1', '192.88.99.1', '192.168.1.1', '198.18.0.1', '198.19.255.254', '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1', '255.255.255.255', '::', '::1', 'fc00::1', 'fdff::1', 'fe80::1', 'fe80::1%lo0', 'ff02::1', '2001:db8::1', '2001::1', '2002:7f00:1::', '3fff::1', '64:ff9b::7f00:1', '::ffff:127.0.0.1', '::ffff:192.168.0.1', '::ffff:169.254.169.254', '::ffff:7f00:1', 'not-an-address']) assert.equal(isPublicAddress(address), false, address);
});

test('public accounts reject local literals and unsafe URLs before any connection or DNS lookup', async t => {
  const local = await localServer(t, (_req, res) => res.end('not reached'));
  let lookups = 0;
  const lookup = () => { lookups++; throw new Error('DNS must not run'); };
  for (const url of [`https://127.0.0.1:${local.port}/`, `https://[::1]:${local.port}/`, `https://[::ffff:127.0.0.1]:${local.port}/`, `http://127.0.0.1:${local.port}/`, 'file:///etc/passwd', 'https://user:secret@provider.example/v1', 'https://provider.example/v1?secret=1', 'https://provider.example/v1#fragment']) await assert.rejects(requestModel(url, { lookup }), /non-public|HTTPS|credentials/);
  assert.equal(lookups, 0);
  assert.equal(local.connections, 0);
});

test('a public-looking hostname with any private DNS answer is blocked before socket connection', async t => {
  const local = await localServer(t, (_req, res) => res.end('not reached'));
  for (const addresses of [[{ address: '127.0.0.1', family: 4 }], [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }], [{ address: '::ffff:7f00:1', family: 6 }]]) {
    let calls = 0;
    const lookup = (hostname, options, callback) => { calls++; assert.equal(hostname, 'provider.example'); assert.equal(options.all, true); callback(null, addresses); };
    await assert.rejects(requestModel(`https://provider.example:${local.port}/v1/chat/completions`, { lookup }), /non-public/);
    assert.equal(calls, 1);
  }
  assert.equal(local.connections, 0);
  assert.equal(local.requests, 0);
});

test('owner opt-in supports a loopback model with a single pinned lookup and preserves the request', async t => {
  const local = await localServer(t, (req, res) => { assert.equal(req.method, 'POST'); assert.equal(req.headers.authorization, 'Bearer offline-test-secret'); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"reply":"local model"}'); });
  let calls = 0;
  const lookup = (_hostname, _options, callback) => { calls++; callback(null, [{ address: '127.0.0.1', family: 4 }]); };
  const result = await requestModel(`http://provider.example:${local.port}/chat/completions`, { allowPrivate: true, lookup, headers: { Authorization: 'Bearer offline-test-secret' } });
  assert.equal(result.ok, true); assert.equal(result.raw, '{"reply":"local model"}');
  assert.equal(calls, 1); assert.equal(local.requests, 1);
  await assert.rejects(requestModel(`http://127.0.0.1:${local.port}/`, { allowPrivate: 'true' }), /HTTPS/);
});

test('model redirects are rejected without following their target', async t => {
  let followed = 0;
  const local = await localServer(t, (req, res) => {
    if (req.url === '/target') { followed++; res.end('must not follow'); return; }
    res.writeHead(302, { Location: `http://127.0.0.1:${local.port}/target` }); res.end();
  });
  await assert.rejects(requestModel(`http://127.0.0.1:${local.port}/redirect`, { allowPrivate: true }), /redirected/);
  assert.equal(local.requests, 1); assert.equal(followed, 0);
});

test('transport bounds the entire request duration and response bytes', async t => {
  const local = await localServer(t, (req, res) => { if (req.url === '/large') res.end(Buffer.alloc(1024 * 1024 + 1)); });
  await assert.rejects(requestModel(`http://127.0.0.1:${local.port}/large`, { allowPrivate: true }), /1 MB limit/);
  await assert.rejects(requestModel(`http://127.0.0.1:${local.port}/slow`, { allowPrivate: true, timeoutMs: 30 }), /timed out/);
});
