import { createServer as httpServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, resolve, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { isIP } from "node:net";
import { Store, AppError, fail, text, visitorDisclosureVersion, digest as digestToken } from "./store.mjs";
import { changePassword, deleteAccount } from "./safety.mjs";
import { roomView } from "./room.mjs";
import { postRevisions } from "./feedback.mjs";
import { startWork, reviseWork, workDetail, workFile, publishWork, updateWorkPost } from "./works.mjs";
import { startRound, retryRound } from "./discussion.mjs";
import { saveUpload, readMedia, uploadLimit } from "./community.mjs";
import { prepareChatRun } from "./chat-media.mjs";
import { groupDetail, groupMessages } from "./groups.mjs";
import { adminOverview, resetPassword, setSuspended, clearPasswordFlag } from "./admin.mjs";
import { createBackup, listBackups, restoreDrill } from "./backup.mjs";
import { migrate } from "./migrations.mjs";
import { readSessionCookie } from "./session-cookie.mjs";
import { ensureStarterContent } from "./starter-content.mjs";
import { callModel, callGroupModel, callVisitorModel, callWorkModel, callCommunityModel, safeModelError, testModel, ModelError, modelErrorHints } from "./model.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".json": "application/json",
};
const unbracket = (host) => host.replace(/^\[([^\]]+)\]$/, "$1");
const loopback = (host) =>
  host === "localhost" ||
  host === "::1" ||
  (isIP(host) === 4 && host.startsWith("127."));
function privateHost(host) {
  host = unbracket(host);
  if (loopback(host) || host.endsWith(".local")) return true;
  if (isIP(host) === 4) {
    const [a, b] = host.split(".").map(Number);
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  return isIP(host) === 6 && /^(?:f[cd]|fe[89ab])/i.test(host);
}
function networkConfig(host, appOrigin) {
  if (typeof host !== "string" || !host || host !== host.trim())
    throw new Error("HOST must be a hostname or IP address.");
  host = unbracket(host);
  if (
    !isIP(host) &&
    !/^(?=.{1,253}$)[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i.test(host)
  )
    throw new Error(
      "HOST must be a hostname or IP address, without a URL or port.",
    );
  if (typeof appOrigin !== "string")
    throw new Error("APP_ORIGIN must be an exact canonical origin.");
  let origin = null;
  if (appOrigin) {
    try {
      origin = new URL(appOrigin);
    } catch {
      throw new Error("APP_ORIGIN must be an exact canonical HTTP(S) origin.");
    }
    if (
      !["http:", "https:"].includes(origin.protocol) ||
      origin.username ||
      origin.password ||
      origin.origin !== appOrigin
    )
      throw new Error(
        "APP_ORIGIN must be an exact canonical HTTP(S) origin without credentials, a path, query or fragment.",
      );
    if (origin.protocol === "http:" && !privateHost(origin.hostname))
      throw new Error(
        "Internet APP_ORIGIN must use HTTPS; HTTP is only for loopback or private LAN development.",
      );
  }
  if (!loopback(host) && !origin)
    throw new Error("Non-loopback HOST requires an explicit APP_ORIGIN.");
  return { host, origin };
}
export function createApplication({
  dataDir = process.env.DATA_DIR || resolve(here, ".data"),
  clientDir = resolve(here, "client"),
  modelTimeoutMs = 45000,
  schedulerMs = 15000,
  sessionCookieName = "palvillage_session",
  host = process.env.HOST || "127.0.0.1",
  appOrigin = process.env.APP_ORIGIN || "",
  stateTransport = process.env.STATE_TRANSPORT || "sse",
  ownerSetupCode = process.env.OWNER_SETUP_CODE || "",
  backupDir = process.env.BACKUP_DIR || "",
  backupIntervalHours = Number(process.env.BACKUP_INTERVAL_HOURS ?? 24),
  starterContent = false,
  // Set by demo.mjs: { mode: "replay" | "live", model } labels every page as a demo.
  demo = null,
} = {}) {
  const network = networkConfig(host, appOrigin);
  host = network.host;
  if (!/^[A-Za-z0-9_]{1,64}$/.test(sessionCookieName))
    throw new Error("Invalid session cookie name.");
  if (!["sse", "poll"].includes(stateTransport))
    throw new Error("STATE_TRANSPORT must be sse or poll.");
  const store = new Store(dataDir);
  // Demo worlds point every account at a local replay service.
  if (demo) store.allowPrivateModels = true;
  const
    backups = backupDir || resolve(dataDir, "backups"),
    schema = migrate(store.db, { backup: (reason) => createBackup(store, backups, { reason }) }),
    clients = new Map(),
    queues = new Map(),
    rates = new Map();
  if (network.origin && !store.hasUsers()) {
    try {
      if (!ownerSetupCode) {
        const codePath = resolve(dataDir, "owner-setup.code");
        try { ownerSetupCode = readFileSync(codePath, "utf8").trim(); }
        catch (error) {
          if (error.code !== "ENOENT") throw error;
          ownerSetupCode = randomBytes(24).toString("base64url");
          writeFileSync(codePath, ownerSetupCode + "\n", { mode: 0o600, flag: "wx" });
        }
        chmodSync(codePath, 0o600);
      }
      if (typeof ownerSetupCode !== "string" || ownerSetupCode.length < 12)
        throw new Error("OWNER_SETUP_CODE must contain at least 12 characters.");
    } catch (error) { store.close(); throw error; }
  }
  if (starterContent && !demo) {
    try { ensureStarterContent(store); }
    catch (error) { store.close(); throw error; }
  }
  let closing = false;
  let lastRateSweep = 0;
  const modelTests = new Map();
  const send = (res, status, data, headers = {}) => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    });
    res.end(JSON.stringify(data));
  };
  const cookie = (value) =>
    `${sessionCookieName}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${value ? 604800 : 0}${network.origin?.protocol === "https:" ? "; Secure" : ""}`;
  function broadcast(userId) {
    const targets = userId ? [userId] : [...clients.keys()];
    for (const id of targets) {
      const bucket = clients.get(id);
      if (!bucket?.size) continue;
      const body = `event: state\ndata: ${JSON.stringify({ state: store.state(id) })}\n\n`;
      for (const client of bucket) {
        if (store.sessionUser(client.token) !== id) {
          client.res.end();
          bucket.delete(client);
          continue;
        }
        client.res.write(body);
      }
    }
  }
  function enqueue(id, runId) {
    const previous = queues.get(id) || Promise.resolve();
    const job = previous
      .catch(() => {})
      .then(async () => {
        let run;
        try {
          if (closing) return;
          run = store.startRun(id, runId);
          if (!run) return;
          broadcast(id);
          if (run.kind === "chat") {
            await prepareChatRun(store, id, run, { timeoutMs: modelTimeoutMs });
            broadcast(id);
          }
          const result = run.visitor
            ? await callVisitorModel(run.config, run.visitor, { timeoutMs: modelTimeoutMs })
            : run.group
            ? await callGroupModel(run.config, run.group, { timeoutMs: modelTimeoutMs })
            : run.work
            ? await callWorkModel(run.config, run.work, { timeoutMs: modelTimeoutMs })
            : run.community
            ? await callCommunityModel(run.config, run.community, { timeoutMs: modelTimeoutMs })
            : await callModel(run.config, run.state, run.kind, {
                timeoutMs: modelTimeoutMs,
                // Chat replies stream; the text so far is kept in memory only.
                ...(run.kind === "chat" ? { onReply: (text) => store.partials.set(runId, text) } : {}),
              });
          if (closing) return;
          store.finishRun(id, runId, result, run.callId);
          store.partials.delete(runId);
          broadcast();
        } catch (error) {
          if (closing) return;
          const hint =
            error instanceof ModelError ? modelErrorHints[error.category] : "";
          store.failRun(
            id,
            runId,
            safeModelError(error, run?.config?.apiKey || "") +
              (hint ? " " + hint : ""),
          );
          store.partials.delete(runId);
          broadcast(id);
          if (run?.visitor) broadcast(run.visitor.visitorId);
        }
      });
    queues.set(id, job);
    job
      .finally(() => {
        if (queues.get(id) === job) queues.delete(id);
      })
      .catch(() => {});
    return job;
  }
  // A round's steps run one after another, so each Pal reads what the
  // previous one wrote. A failed step does not stop the rest.
  async function runRound(steps) {
    for (const step of steps) await enqueue(step.userId, step.runId).catch(() => {});
  }
  const localOrigins = () =>
    [
      ...new Set([
        "127.0.0.1",
        "localhost",
        "[::1]",
        host.includes(":") ? `[${host}]` : host,
      ]),
    ].map((name) => new URL(`http://${name}:${server.address()?.port}`).origin);
  function checkHost(req) {
    // A reverse proxy must preserve the canonical Host. Forwarded and
    // X-Forwarded-* are deliberately never trusted for identity or rate limits.
    const allowed = network.origin
      ? [network.origin.host]
      : localOrigins().map((origin) => new URL(origin).host);
    if (
      typeof req.headers.host !== "string" ||
      !allowed.includes(req.headers.host.toLowerCase())
    )
      fail(403, "invalid_host", "Use this installation's configured host.");
  }
  function checkOrigin(req) {
    if (req.headers["sec-fetch-site"] === "cross-site")
      fail(
        403,
        "cross_site_request",
        "Cross-site API requests are not allowed.",
      );
    if (!req.headers.origin) return;
    const allowed = network.origin ? [network.origin.origin] : localOrigins();
    if (!allowed.includes(req.headers.origin))
      fail(
        403,
        "invalid_origin",
        "Use this installation’s own page to access its API.",
      );
  }
  async function body(req) {
    if (
      !String(req.headers["content-type"] || "")
        .toLowerCase()
        .startsWith("application/json")
    )
      fail(415, "json_required", "Send application/json.");
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 65536)
        fail(413, "body_too_large", "The request is too large.");
      chunks.push(chunk);
    }
    let value;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      fail(400, "invalid_json", "Provide valid JSON.");
    }
    if (!value || typeof value !== "object" || Array.isArray(value))
      fail(400, "invalid_json", "Provide a JSON object.");
    return value;
  }
  function authRate(req, input) {
    const ip = req.socket.remoteAddress || "local",
      at = Date.now();
    const account =
      typeof input.username === "string"
        ? input.username.trim().toLowerCase().slice(0, 80)
        : "<invalid>";
    // ponytail: single-process budgets; use a shared limiter if replicated.
    // The aggregate IP budget accommodates classrooms and reverse proxies;
    // account-specific limits still bound a targeted password guessing attempt.
    const rules = [
      [`ip:${ip}`, 1000],
      [`account:${account}`, 60],
      [JSON.stringify([ip, account]), 20],
    ];
    if (at - lastRateSweep > 60000) {
      for (const [key, value] of rates)
        if (value.until <= at) rates.delete(key);
      lastRateSweep = at;
    }
    for (const [key, max] of rules)
      if ((rates.get(key)?.until || 0) > at && rates.get(key).count >= max)
        fail(
          429,
          "auth_rate_limit",
          "Too many sign-in attempts. Try again later.",
        );
    for (const [key] of rules) {
      const value = rates.get(key);
      rates.set(
        key,
        value?.until > at
          ? { ...value, count: value.count + 1 }
          : { count: 1, until: at + 600000 },
      );
    }
  }
  const server = httpServer(async (req, res) => {
    try {
      checkHost(req);
      const url = new URL(req.url, "http://127.0.0.1");
      if (!url.pathname.startsWith("/api/")) {
        if (!["GET", "HEAD"].includes(req.method))
          fail(405, "method_not_allowed", "This method is not supported.");
        let path;
        try {
          path = decodeURIComponent(url.pathname);
        } catch {
          fail(400, "invalid_path", "Invalid path.");
        }
        const file = resolve(
          clientDir,
          "." + (path === "/" ? "/index.html" : path),
        );
        if (!file.startsWith(clientDir + sep))
          fail(403, "forbidden", "This file is unavailable.");
        let bytes;
        try {
          bytes = await readFile(file);
        } catch {
          fail(404, "not_found", "This file is unavailable.");
        }
        res.writeHead(200, {
          "Content-Type": mime[extname(file)] || "application/octet-stream",
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        });
        return res.end(req.method === "HEAD" ? undefined : bytes);
      }
      checkOrigin(req);
      const sessionToken = readSessionCookie(req.headers.cookie, sessionCookieName),
        id = store.sessionUser(sessionToken),
        route = `${req.method} ${url.pathname}`;
      if (route === "GET /api/health") return send(res, 200, { ok: true });
      if (req.method === "GET" && /^\/api\/invites\/[A-Za-z0-9_-]{1,64}$/.test(url.pathname)) {
        store.validateInvite(url.pathname.split("/").at(-1));
        return send(res, 200, { valid: true });
      }
      if (route === "GET /api/session")
        return send(res, 200, {
          authenticated: Boolean(id),
          setupRequired: !store.hasUsers(),
          ...(network.origin && !store.hasUsers() ? { ownerSetupRequired: true } : {}),
          installation: {
            publicOrigin: appOrigin || null,
            shared: Boolean(appOrigin),
            ...(stateTransport === "poll" ? { transport: "poll" } : {}),
            ...(demo ? { demo } : {}),
          },
          ...(id ? { user: store.publicUser(id) } : {}),
        });
      if (
        route === "POST /api/auth/register" ||
        route === "POST /api/auth/login"
      ) {
        const input = await body(req);
        authRate(req, input);
        if (route.endsWith("/register") && network.origin && !store.hasUsers()) {
          const digest = (value) => createHash("sha256").update(value).digest();
          if (typeof input.setupCode !== "string" || !timingSafeEqual(digest(input.setupCode), digest(ownerSetupCode)))
            fail(403, "owner_setup_required", "Enter the owner's setup code to initialize this world.");
        }
        const userId = route.endsWith("/register")
          ? store.register(input)
          : store.login(input.username, input.password);
        if (starterContent && !demo) ensureStarterContent(store);
        const value = store.session(userId);
        broadcast();
        return send(
          res,
          route.endsWith("/register") ? 201 : 200,
          {
            authenticated: true,
            user: store.publicUser(userId),
            state: store.state(userId),
          },
          { "Set-Cookie": cookie(value) },
        );
      }
      if (route === "POST /api/auth/logout") {
        store.logout(sessionToken);
        if (id) broadcast(id);
        return send(
          res,
          200,
          { authenticated: false },
          { "Set-Cookie": cookie("") },
        );
      }
      if (!id) fail(401, "unauthenticated", "Please sign in.");
      if (route === "GET /api/state") return send(res, 200, store.state(id));
      // Visitors talk with someone else's agent; its owner can review the thread.
      const visitorRoute = url.pathname.match(/^\/api\/agents\/([A-Za-z0-9_-]{1,128})\/visitor-thread(?:\/(disclosure|messages|retry|read|remove-photo))?$/);
      if (visitorRoute) {
        const [, agentId, step] = visitorRoute;
        if (req.method === "GET" && !step) {
          const thread = store.state(id).visitorThreads.find((t) => t.agentId === agentId) || null;
          return send(res, 200, { thread, disclosureVersion: visitorDisclosureVersion });
        }
        if (req.method === "POST" && step) {
          const input = await body(req);
          let result;
          if (step === "disclosure") result = store.acceptVisitorDisclosure(id, agentId, input.version);
          else if (step === "messages") result = store.acceptVisitorMessage(id, agentId, input.text, input.clientRequestId, input.media);
          else if (step === "retry") result = store.retryVisitorMessage(id, agentId, input.messageId);
          else if (step === "remove-photo") result = store.removeVisitorPhoto(id, agentId, input.messageId);
          else result = (store.readVisitorThread(id, agentId), {});
          if (result.runId && result.fresh !== false) enqueue(result.ownerId, result.runId);
          send(res, step === "messages" || step === "retry" ? 202 : 200, result.messageId ? { messageId: result.messageId, runId: result.runId } : {});
          broadcast(id);
          if (result.ownerId) broadcast(result.ownerId);
          return;
        }
      }
      const ownerRoute = url.pathname.match(/^\/api\/me\/agent-threads(?:\/([A-Za-z0-9_-]{1,128})(?:\/(read|block|report))?)?$/);
      if (ownerRoute) {
        const [, threadId, step] = ownerRoute;
        if (req.method === "GET" && !step) {
          const threads = store.state(id).agentThreads;
          if (!threadId) return send(res, 200, { threads });
          store.ownerThread(id, threadId);
          return send(res, 200, { thread: threads.find((t) => t.id === threadId) || null });
        }
        if (req.method === "POST" && threadId && step) {
          const input = await body(req);
          let visitorId = null;
          if (step === "read") store.readOwnerThread(id, threadId);
          else if (step === "block") visitorId = store.blockVisitor(id, threadId, input.blocked);
          else store.reportVisitor(id, threadId, input.reason);
          send(res, 200, {});
          broadcast(id);
          if (visitorId) broadcast(visitorId);
          return;
        }
      }
      if (route === "POST /api/uploads") {
        // ?kind=file|voice&name=… for chat attachments; images by default.
        const kind = url.searchParams.get("kind") || "image",
          limit = uploadLimit(kind),
          chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > limit) fail(413, "upload_too_large", kind === "image" ? "Each image can be up to 5 MB." : "This file is too large.");
          chunks.push(chunk);
        }
        return send(res, 201, saveUpload(store, id, Buffer.concat(chunks), { kind, name: url.searchParams.get("name") }));
      }
      const mediaRoute = req.method === "GET" && url.pathname.match(/^\/api\/media\/([A-Za-z0-9-]{1,128})$/);
      if (mediaRoute) {
        // Access is checked on every request; the browser may only reuse a copy after asking.
        const media = readMedia(store, id, mediaRoute[1]),
          etag = `"${mediaRoute[1]}"`,
          headers = { "Cache-Control": "private, no-cache", ETag: etag, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox" };
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, headers);
          return res.end();
        }
        if (media.name) headers["Content-Disposition"] = `${url.searchParams.has("download") ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(media.name)}`;
        res.writeHead(200, { ...headers, "Content-Type": media.mime });
        return res.end(media.bytes);
      }
      if (route === "GET /api/admin") return send(res, 200, { ...adminOverview(store, id), backups: listBackups(backups).slice(0, 10), backupDir: backups, backupIntervalHours, schemaVersion: schema.version });
      if (route === "POST /api/admin/backup" || route === "POST /api/admin/restore-drill") {
        adminOverview(store, id); // host only
        await body(req);
        if (route.endsWith("/backup")) return send(res, 201, { backup: createBackup(store, backups, { reason: "manual" }), backups: listBackups(backups).slice(0, 10) });
        const latest = listBackups(backups)[0];
        if (!latest) fail(404, "no_backup", "There is no backup to check yet.");
        return send(res, 200, { backup: latest.name, ...(await restoreDrill(latest.path, Store)) });
      }
      const partialRoute = req.method === "GET" && url.pathname.match(/^\/api\/runs\/([A-Za-z0-9-]{1,128})\/partial$/);
      if (partialRoute) {
        const run = store.db.prepare("SELECT status FROM runs WHERE id=? AND user_id=?").get(partialRoute[1], id);
        if (!run) fail(404, "not_found", "This reply is unavailable.");
        return send(res, 200, { status: run.status, text: store.partials.get(partialRoute[1]) || "" });
      }
      const adminRoute = req.method === "POST" && url.pathname.match(/^\/api\/admin\/users\/([A-Za-z0-9-]{1,128})\/(reset-password|suspend)$/);
      if (adminRoute) {
        const input = await body(req);
        if (adminRoute[2] === "reset-password") {
          const reset = resetPassword(store, id, adminRoute[1]);
          for (const client of clients.get(adminRoute[1]) || []) client.res.end();
          return send(res, 200, reset);
        }
        setSuspended(store, id, adminRoute[1], input.suspended, input.reason);
        // A suspended account's open live connections end now, not at the next heartbeat.
        if (input.suspended === true) for (const client of clients.get(adminRoute[1]) || []) client.res.end();
        broadcast();
        return send(res, 200, adminOverview(store, id));
      }
      const groupRoute = req.method === "GET" && url.pathname.match(/^\/api\/groups\/([A-Za-z0-9-]{1,128})(\/messages)?$/);
      if (groupRoute)
        return send(res, 200, groupRoute[2] ? groupMessages(store, id, groupRoute[1], url.searchParams.get("before")) : groupDetail(store, id, groupRoute[1]));
      const roomRoute = req.method === "GET" && url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9_-]{1,128})$/);
      if (roomRoute) return send(res, 200, roomView(store, id, roomRoute[1], url.searchParams.get("day")));
      const revisionsRoute = req.method === "GET" && url.pathname.match(/^\/api\/posts\/([A-Za-z0-9-]{1,128})\/revisions$/);
      if (revisionsRoute) return send(res, 200, postRevisions(store, id, revisionsRoute[1]));
      // Talent works: start one, ask for a new version, read it, download a version.
      const workRoute = url.pathname.match(/^\/api\/works(?:\/([A-Za-z0-9-]{1,128})(?:\/(versions|publish|post)(?:\/(\d{1,4})\/download)?)?)?$/);
      if (workRoute) {
        const [, workId, versions, version] = workRoute;
        if (req.method === "POST" && !workId) {
          const accepted = startWork(store, id, await body(req));
          send(res, 202, accepted);
          broadcast(id);
          if (accepted.fresh) enqueue(id, accepted.runId);
          return;
        }
        // Into World, and the post brought up to the latest version.
        if (req.method === "POST" && workId && (versions === "publish" || versions === "post") && !version) {
          await body(req);
          const result = versions === "publish" ? publishWork(store, id, workId) : updateWorkPost(store, id, workId);
          broadcast();
          return send(res, 200, result);
        }
        if (req.method === "POST" && workId && versions === "versions" && !version) {
          const accepted = reviseWork(store, id, workId, await body(req));
          send(res, 202, accepted);
          broadcast(id);
          if (accepted.fresh) enqueue(id, accepted.runId);
          return;
        }
        if (req.method === "GET" && workId && !versions) return send(res, 200, workDetail(store, id, workId));
        if (req.method === "GET" && versions === "versions" && version) {
          const file = workFile(store, id, workId, version, url.searchParams.get("format"));
          res.writeHead(200, {
            "Content-Type": file.type,
            "Content-Disposition": `attachment; filename="${file.name}"`,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          return res.end(file.body);
        }
      }
      // Community activity: the host starts a round (or retries its failed steps).
      const roundRoute = req.method === "POST" && url.pathname.match(/^\/api\/community\/rounds(?:\/([A-Za-z0-9-]{1,128})\/retry)?$/);
      if (roundRoute) {
        const input = await body(req);
        const accepted = roundRoute[1] ? retryRound(store, id, roundRoute[1]) : startRound(store, id, input);
        send(res, 202, { roundId: accepted.roundId, fresh: accepted.fresh !== false });
        broadcast();
        if (accepted.runs.length) runRound(accepted.runs).then(() => broadcast());
        return;
      }
      if (route === "POST /api/me/password") {
        const input = await body(req);
        authRate(req, { username: store.publicUser(id).username });
        changePassword(store, id, input.currentPassword, input.newPassword, digestToken(sessionToken));
        clearPasswordFlag(store, id);
        broadcast(id);
        return send(res, 200, { ok: true });
      }
      if (route === "DELETE /api/me") {
        const input = await body(req);
        authRate(req, { username: store.publicUser(id).username });
        deleteAccount(store, id, input.password);
        broadcast();
        return send(res, 200, { authenticated: false }, { "Set-Cookie": cookie("") });
      }
      if (route === "GET /api/model") return send(res, 200, store.model(id));
      if (route === "PUT /api/model") {
        const value = store.setModel(id, await body(req));
        broadcast(id);
        return send(res, 200, value);
      }
      if (route === "POST /api/model/test") {
        const input = await body(req);
        const recent = (modelTests.get(id) || []).filter((t) => Date.now() - t < 600000);
        if (recent.length >= 10)
          fail(429, "model_test_limit", "Too many connection tests. Wait a few minutes and try again.");
        modelTests.set(id, [...recent, Date.now()]);
        let config;
        try {
          config = store.modelCandidate(id, input);
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          return send(res, 200, {
            ok: false,
            category: error.code === "private_model_endpoint" ? "blocked_address" : "invalid_url",
            message: error.message,
            hint: modelErrorHints[error.code === "private_model_endpoint" ? "blocked_address" : "invalid_url"],
          });
        }
        return send(res, 200, await testModel(config, { timeoutMs: Math.min(modelTimeoutMs, 20000) }));
      }
      if (route === "POST /api/action") {
        const input = await body(req);
        store.pendingRuns.length = 0;
        const state = store.action(id, input);
        // Start any agent replies the action asked for.
        for (const run of store.pendingRuns.splice(0)) enqueue(run.userId, run.runId);
        broadcast();
        return send(res, 200, state);
      }
      if (route === "POST /api/messages") {
        const input = await body(req),
          accepted = store.acceptMessage(id, input.text, input.clientRequestId, "chat", { attachments: input.attachments, voice: input.voice });
        send(res, 202, accepted.receipt);
        broadcast(id);
        if (accepted.fresh) enqueue(id, accepted.receipt.runId);
        return;
      }
      const command = url.pathname.match(/^\/api\/commands\/([A-Za-z0-9_.:-]{8,128})$/);
      if (req.method === "GET" && command)
        return send(
          res,
          200,
          store.commandResult(id, command[1], url.searchParams.get("commandHash")),
        );
      if (route === "POST /api/retry") {
        const input = await body(req),
          accepted = store.retry(id, text(input.runId, "Run ID", 128));
        send(res, 202, accepted);
        broadcast(id);
        enqueue(id, accepted.runId);
        return;
      }
      if (route === "POST /api/agent/tick") {
        await body(req);
        const accepted = store.acceptMessage(
          id,
          "",
          "tick-" + randomUUID(),
          "autonomous",
        );
        send(res, 202, accepted.receipt);
        broadcast(id);
        enqueue(id, accepted.receipt.runId);
        return;
      }
      if (route === "GET /api/events") {
        if (stateTransport === "poll")
          fail(409, "poll_transport", "This installation uses periodic state refresh.");
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        const bucket = clients.get(id) || new Set(),
          client = { res, token: sessionToken };
        bucket.add(client);
        clients.set(id, bucket);
        res.write(
          `retry: 1000\nevent: state\ndata: ${JSON.stringify({ state: store.state(id) })}\n\n`,
        );
        const beat = setInterval(() => {
          if (store.sessionUser(sessionToken) !== id) return res.end();
          res.write(": heartbeat\n\n");
        }, 20000);
        beat.unref();
        req.on("close", () => {
          clearInterval(beat);
          bucket.delete(client);
          if (!bucket.size) clients.delete(id);
        });
        return;
      }
      fail(404, "not_found", "This API route is unavailable.");
    } catch (error) {
      if (res.headersSent) return res.end();
      const status = error instanceof AppError ? error.status : 500;
      send(res, status, {
        error: {
          code: error instanceof AppError ? error.code : "internal_error",
          message:
            error instanceof AppError
              ? error.message
              : "The server could not complete this request.",
        },
      });
    }
  });
  // Back up when the newest backup is older than the interval (0 turns this off).
  const runScheduledBackup = () => {
    if (!(backupIntervalHours > 0)) return;
    const latest = listBackups(backups)[0];
    if (latest && Date.now() - Date.parse(latest.createdAt) < backupIntervalHours * 3600000) return;
    try {
      const made = createBackup(store, backups);
      console.log(`Backup ${made.name} saved and verified.`);
    } catch (error) {
      console.error("Scheduled backup failed:", error.message);
    }
  };
  const schedule = setInterval(() => {
    if (closing) return;
    runScheduledBackup();
    try {
      if (store.settleBounties()) broadcast();
      store.cleanupUploads();
    } catch (error) {
      console.error("Bounty settlement failed:", error);
    }
    for (const id of store.dueAutonomy()) {
      try {
        const accepted = store.acceptMessage(
          id,
          "",
          "auto-" + randomUUID(),
          "autonomous",
        );
        broadcast(id);
        enqueue(id, accepted.receipt.runId);
      } catch {
        /* A quota/configuration change is checked again before accepting a run. */
      }
    }
  }, schedulerMs);
  schedule.unref();
  // Caddy reuses an idle connection to the app for up to two minutes. Node closes idle
  // connections after five seconds by default, and a POST that arrives as one closes is
  // reset; Caddy cannot retry it, so the browser gets an empty 502. Outlast the proxy.
  server.keepAliveTimeout = 130000;
  server.headersTimeout = 131000;
  return {
    server,
    store,
    broadcast,
    async listen(port = Number(process.env.PORT || 4174)) {
      await new Promise((ok, reject) => {
        server.once("error", reject);
        server.listen(port, host, ok);
      });
      return (
        appOrigin ||
        `http://${host.includes(":") ? `[${host}]` : host}:${server.address().port}`
      );
    },
    async close() {
      closing = true;
      clearInterval(schedule);
      for (const bucket of clients.values())
        for (const client of bucket) client.res.end();
      await new Promise((ok) => server.close(ok));
      store.close();
    },
  };
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const app = createApplication({ starterContent: process.env.STARTER_CONTENT !== "0" });
  app
    .listen()
    .then((url) => console.log(`Independent world is ready at ${url}`))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  for (const event of ["SIGINT", "SIGTERM"])
    process.once(event, () => app.close().then(() => process.exit(0)));
}
