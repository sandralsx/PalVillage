// Temporary internet preview. Requires the official cloudflared executable.
import { spawn } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApplication } from '../server.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT || 4178);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('PORT must be between 1 and 65535.');
const child = spawn(process.env.CLOUDFLARED_PATH || 'cloudflared', [
  'tunnel', '--no-autoupdate', '--protocol', 'http2',
  '--metrics', '127.0.0.1:0', '--management-diagnostics=false',
  '--url', `http://127.0.0.1:${port}`,
], { stdio: ['ignore', 'pipe', 'pipe'] });
let app, stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  clearTimeout(timeout);
  child.kill('SIGTERM');
  if (app) await app.close();
  process.exitCode = code;
}
const timeout = setTimeout(() => { console.error('The temporary tunnel did not become ready within 45 seconds.'); void stop(1); }, 45000);
child.on('error', error => { console.error(`Cannot start cloudflared: ${error.message}`); void stop(1); });
child.on('exit', code => { if (!stopping) { console.error('Temporary tunnel stopped.'); void stop(code || 1); } });
let log = '';
async function observe(bytes) {
  process.stderr.write(bytes);
  if (app || stopping) return;
  log = (log + bytes.toString()).slice(-16000);
  const origin = log.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/)?.[0];
  if (!origin) return;
  clearTimeout(timeout);
  try {
    app = createApplication({host:'127.0.0.1',appOrigin:origin,stateTransport:'poll',dataDir:process.env.DATA_DIR || resolve(root,'.data'),starterContent:process.env.STARTER_CONTENT !== '0'});
    await app.listen(port);
    console.log(`\nYour temporary world: ${origin}/#/home`);
    if (!app.store.hasUsers()) console.log(`Owner initialization code file: ${resolve(process.env.DATA_DIR || resolve(root,'.data'),'owner-setup.code')}`);
    console.log('Keep this process and your computer awake. The URL changes after restarting the tunnel.');
  } catch (error) { console.error(error.message); await stop(1); }
}
child.stdout.on('data', bytes => { void observe(bytes); });
child.stderr.on('data', bytes => { void observe(bytes); });
for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>{void stop();});
