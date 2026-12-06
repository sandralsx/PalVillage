import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup as dnsLookup } from 'node:dns';
import { isIP } from 'node:net';

export function isPublicAddress(address) {
  if (typeof address !== 'string' || address.includes('%')) return false;
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113));
  }
  if (family !== 6) return false;
  const normalized = address.replace(/(\d+\.\d+\.\d+\.\d+)$/, value => {
    const p = value.split('.').map(Number);
    return ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
  });
  const halves = normalized.split('::'), left = halves[0].split(':').filter(Boolean), right = (halves[1] || '').split(':').filter(Boolean);
  const words = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right].map(value => parseInt(value, 16));
  if (words.slice(0, 5).every(n => n === 0) && words[5] === 0xffff) return isPublicAddress([words[6] >> 8, words[6] & 255, words[7] >> 8, words[7] & 255].join('.'));
  // Conservative global-unicast policy: exclude transitional/special-purpose
  // ranges as well as all addresses outside 2000::/3.
  return (words[0] & 0xe000) === 0x2000 && words[0] !== 0x2002 && words[0] !== 0x3fff &&
    !(words[0] === 0x2001 && (words[1] < 0x200 || words[1] === 0xdb8));
}

// lookup is injectable only for offline transport tests, never from model config.
export function requestModel(urlValue, { headers = {}, body = '{}', allowPrivate = false, timeoutMs = 45000, lookup = dnsLookup, onDelta } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlValue), hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Use a model HTTP(S) URL without credentials, query parameters, or a fragment.');
    if (allowPrivate !== true && url.protocol !== 'https:') throw new Error('Public accounts must use an HTTPS model service.');
    const denied = () => new Error('Model connections to non-public IP addresses are not allowed for this account.');
    if (allowPrivate !== true && isIP(hostname) && !isPublicAddress(hostname)) throw denied();
    const pinnedLookup = (name, options, callback) => {
      lookup(name, { all: true, verbatim: true }, (error, addresses) => {
        if (error) return callback(error);
        if (!Array.isArray(addresses) || !addresses.length || addresses.some(a => !isIP(a.address) || (allowPrivate !== true && !isPublicAddress(a.address)))) return callback(denied());
        // Validate every answer, then give these exact addresses to the socket;
        // no second DNS resolution or reusable agent can change the destination.
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      });
    };
    let timer, req, finished = false;
    const finish = (error, value) => {
      if (finished) return;
      finished = true; clearTimeout(timer);
      if (error) { req?.destroy(); reject(error); } else resolve(value);
    };
    try {
      req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method: 'POST', headers: { ...headers, 'Accept-Encoding': 'identity', 'Content-Length': Buffer.byteLength(body) }, lookup: pinnedLookup, autoSelectFamily: false, agent: false }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          finish(new Error('The model endpoint redirected the request. Configure its final HTTPS base URL instead.')); res.destroy(); return;
        }
        let bytes = 0; const chunks = [];
        // A streamed reply (server-sent events) is read as it arrives; its text
        // is passed to onDelta and the whole reply is returned as one payload.
        const streaming = typeof onDelta === 'function' && /text\/event-stream/i.test(res.headers['content-type'] || '');
        let pending = '', content = '', usage = null;
        const readEvents = (text) => {
          pending += text;
          const lines = pending.split(/\r?\n/);
          pending = lines.pop();
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            try {
              const event = JSON.parse(data);
              const delta = event?.choices?.[0]?.delta?.content;
              if (typeof delta === 'string' && delta) { content += delta; onDelta(content); }
              if (event?.usage) usage = event.usage;
            } catch {}
          }
        };
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > 1024 * 1024) { finish(new Error('The model response exceeded the 1 MB limit.')); res.destroy(); }
          else if (streaming && res.statusCode < 300) readEvents(chunk.toString('utf8'));
          else chunks.push(chunk);
        });
        res.on('error', error => finish(error));
        res.on('aborted', () => finish(new Error('The model service interrupted its response.')));
        res.on('end', () => {
          const ok = res.statusCode >= 200 && res.statusCode < 300;
          if (streaming && ok) { readEvents('\n'); return finish(null, { status: res.statusCode, ok, streamed: true, raw: JSON.stringify({ choices: [{ message: { content } }], ...(usage ? { usage } : {}) }) }); }
          finish(null, { status: res.statusCode, ok, raw: Buffer.concat(chunks).toString('utf8') });
        });
      });
      timer = setTimeout(() => { const error = new Error('The model request timed out. You can retry it.'); error.name = 'TimeoutError'; finish(error); }, timeoutMs);
      timer.unref();
      req.on('error', error => finish(error));
      req.end(body);
    } catch (error) { finish(error); }
  });
}
