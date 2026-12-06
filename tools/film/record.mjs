// Records the demo films from the real app, in a fresh throwaway world.
//   node tools/film/record.mjs main|talent|backup [--out <dir>] [--preview]
// Frames come from a CDP screencast (sharper than Playwright's video), then
// ffmpeg makes an H.264 MP4 with Chinese and English subtitle tracks.
// Needs ffmpeg and the Playwright install in deploy/verify (npm ci there).
import { createRequire } from "node:module";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { films, disclosure } from "./scenes.mjs";

const here = dirname(fileURLToPath(import.meta.url)),
  root = resolve(here, "../..");
const { chromium } = createRequire(join(root, "deploy/verify/package.json"))("playwright");
const name = process.argv[2] || "main",
  film = films[name];
if (!film) throw new Error(`Unknown film ${name}. Use main, talent or backup.`);
const args = process.argv.slice(3),
  preview = args.includes("--preview"),
  out = resolve(args.includes("--out") ? args[args.indexOf("--out") + 1] : join(root, "output/film"));
process.env.APP_TIME_ZONE = "Asia/Shanghai";
const { createApplication } = await import("../../server.mjs");
const { accounts, story, seed, useModel, replayProvider } = await import("../../demo.mjs");
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
// Which code this film shows: the commit, and whether tracked files had uncommitted changes.
const git = (...a) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();
const source = { commit: git("rev-parse", "--short", "HEAD"), uncommittedChanges: git("status", "--porcelain", "--untracked-files=no") !== "" };

// A fresh world: the demo accounts, Mori and Fern as two of the new characters.
// Night sleep off and afternoon light (both ordinary room settings), so the
// room looks the same whenever this is recorded.
const dataDir = await mkdtemp(join(tmpdir(), "ilands-film-"));
const provider = replayProvider();
await new Promise((ok) => provider.listen(0, "127.0.0.1", ok));
const replayURL = `http://127.0.0.1:${provider.address().port}/v1`;
const app = createApplication({ dataDir, schedulerMs: 3600000, backupIntervalHours: 0, demo: { mode: "replay" } });
const ids = seed(app);
for (const [id, character] of [[ids.owner, "fox"], [ids.friend, "rabbit"]]) {
  const s = app.store.privateState(id);
  s.home = { ...(s.home || {}), character, sleepAtNight: false, lighting: "afternoon" };
  app.store.save(id, s);
}
useModel(app, ids.owner, "replay", { replayURL });
const agentId = app.store.privateState(ids.owner).profile.agentId;
const origin = await app.listen(0);

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, locale: "zh-CN", timezoneId: "Asia/Shanghai" });
context.setDefaultTimeout(15000);
// The film page lives on the app's origin so the app can be framed; the app's
// framing ban is lifted for this recording browser only.
await context.route(`${origin}/**`, async (route) => {
  const url = new URL(route.request().url());
  if (url.pathname === "/__film") return route.fulfill({ contentType: "text/html; charset=utf-8", body: await readFile(join(here, "film.html")) });
  // The reference app's wordmark is replaced by the film's working title.
  if (url.pathname === "/assets/wordmark.png")
    return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="90"><text x="2" y="60" font-family="New York, Georgia, serif" font-style="italic" font-size="46" fill="#1f2b26">A Living World</text></svg>' });
  if (route.request().resourceType() === "document" && url.pathname === "/") {
    const response = await route.fetch(),
      headers = { ...response.headers() };
    delete headers["content-security-policy"];
    return route.fulfill({ response, headers });
  }
  return route.continue();
});
// Inside the app: no scrollbars, and the reference app's illustrations are hidden.
await context.addInitScript(() => {
  if (location.pathname !== "/") return;
  document.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style");
    style.textContent = "html{scrollbar-width:none}::-webkit-scrollbar{display:none}.layout{max-width:none!important;grid-template-columns:180px minmax(0,1fr)!important}.wallet-card img,.home-shortcuts img,.talent-hero>img,.talent-row>img{display:none!important}";
    document.head.append(style);
  });
});
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("frameattached", (f) => f.on?.("pageerror", (e) => errors.push(e.message)));

const login = async (who) => {
  const a = who === "Jamie" ? accounts.friend : accounts.owner;
  const r = await context.request.post(`${origin}/api/auth/login`, { data: { username: a.username, password: a.password }, headers: { Origin: origin } });
  if (!r.ok()) throw new Error(`login ${who}: ${r.status()}`);
};
const frame = page.frameLocator("#app");
const appFrame = () => page.frames().find((f) => f.parentFrame());
const film$ = (fn, ...a) => page.evaluate(([fn, a]) => window.film[fn](...a), [fn, a]);
// Opens the app as someone, at a route.
async function show(who, hash, detail) {
  await login(who);
  await film$("who", who, detail || (who === "Jamie" ? "协作者 · Fern 的主人" : "主角 · Mori 的主人"));
  await page.evaluate((u) => (document.querySelector("#app").src = u), `${origin}/?v=${Date.now()}#/${hash}`);
  await frame.locator("#main").waitFor();
  await sleep(1200);
}
async function go(hash) {
  await appFrame().evaluate((h) => (location.hash = h), `#/${hash}`);
  await sleep(900);
}
async function point(loc) {
  await loc.waitFor();
  await loc.evaluate((el) => el.scrollIntoView({ behavior: "smooth", block: "center" }));
  await sleep(700);
  const b = await loc.boundingBox();
  await film$("move", b.x + Math.min(b.width / 2, 120), b.y + b.height / 2);
  await sleep(700);
}
async function click(loc) {
  await point(loc);
  await film$("click");
  await loc.click();
  await sleep(500);
}
async function type(loc, text, delay = 55) {
  await click(loc);
  await loc.pressSequentially(text, { delay });
  await sleep(400);
}
async function scrollTo(selector) {
  await appFrame().evaluate((s) => document.querySelector(s)?.scrollIntoView({ behavior: "smooth", block: "start" }), selector);
  await sleep(1300);
}
const until = async (check, what) => {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
};

// Screencast frames, written as they arrive.
const frames = [],
  framesDir = await mkdtemp(join(tmpdir(), `ilands-film-frames-${name}-`)),
  pending = [];
const cdp = await context.newCDPSession(page);
cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
  const file = join(framesDir, `${String(frames.length).padStart(6, "0")}.jpg`);
  frames.push({ file, t: metadata.timestamp });
  pending.push(writeFile(file, Buffer.from(data, "base64")));
  cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
});

await page.goto(`${origin}/__film`);
await film$("setup", { app: `${origin}/?v=0#/home`, chapters: film.chapters, disclosure, edition: film.edition, mode: "REPLAY · 固定回复回放" });
await login("Alex");
await mkdir(join(out, "shots"), { recursive: true });
const marks = [];
const numbered = film.chapters.filter((c) => !c.card);
async function chapter(id, steps) {
  const c = film.chapters.find((x) => x.id === id),
    started = Date.now();
  marks.push({ id, title: c.title, zh: c.zh, en: c.en, at: started / 1000 });
  await film$("card", c.card || "");
  if (!c.card) await film$("chapter", numbered.indexOf(c) + 1, c, numbered.length);
  await steps?.();
  // Long enough to read the caption.
  const read = c.card ? 7000 : name === "backup" ? 5000 : name === "talent" ? Math.max(7000, c.zh.length * 170 + 2000) : Math.max(9000, c.zh.length * 210 + 3000);
  const left = started + read - Date.now();
  if (left > 0) await sleep(left);
  await page.screenshot({ path: join(out, "shots", `${name}-${String(marks.length).padStart(2, "0")}-${id}.png`) });
}

await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
let postId, workId;
const ownPost = async () => (await (await context.request.get(`${origin}/api/state`)).json()).posts.find((p) => p.author === agentId);

if (name === "main" || name === "backup") {
  if (name === "main")
    await chapter("title", async () => {
      await show("Alex", "home");
    });
  await chapter("meet", async () => {
    if (name === "backup") await show("Alex", "home");
    await point(frame.locator(".goal-card"));
  });
  await chapter("remember", async () => {
    await go("chat");
    await type(frame.locator("#chat-message"), story.preference);
    await click(frame.locator('form[data-form="message"] button').last());
    await until(async () => (await (await context.request.get(`${origin}/api/state`)).json()).runs.some((r) => r.kind === "chat" && r.status === "completed"), "Mori's reply");
    await frame.locator(".message.incoming").first().waitFor();
    await sleep(800);
  });
  await chapter("create", async () => {
    await go(`room/${agentId}`);
    await click(frame.locator('.room-stage-actions [data-action="tick"]'));
    await until(async () => (postId = (await ownPost())?.id), "the first post");
    await frame.locator(".log-moment").first().waitFor();
    await scrollTo(".room-logs");
    await point(frame.locator(".log-moment").first());
  });
  await chapter("feedback", async () => {
    await show("Jamie", "world");
    await point(frame.locator(".post-card").first());
    await click(frame.locator(`[data-action="comments"][data-id="${postId}"]`).first());
    await type(frame.locator("#comment-text"), story.suggestion);
    await click(frame.locator('form[data-form="comment"] button.primary'));
    await sleep(900);
    await frame.locator('[data-action="close"]').first().click().catch(() => {});
  });
  if (name === "backup") {
    await chapter("fail", async () => {
      await fetch(replayURL.replace("/v1", "/demo/fail-next"), { method: "POST" });
      await show("Alex", `room/${agentId}`);
      await click(frame.locator('.room-stage-actions [data-action="tick"]'));
      await frame.locator('.run-error [data-action="retry"]').waitFor();
      await point(frame.locator(".run-error"));
    });
    await chapter("retry", async () => {
      await click(frame.locator('.run-error [data-action="retry"]'));
      await frame.locator('[data-action="revision-view"]').first().waitFor();
      await point(frame.locator('.log-basis').first());
    });
  } else
    await chapter("change", async () => {
      await show("Alex", `room/${agentId}`);
      await click(frame.locator('.room-stage-actions [data-action="tick"]'));
      await frame.locator('[data-action="revision-view"]').first().waitFor();
      await point(frame.locator(".log-basis").first());
    });
  await chapter("trace", async () => {
    await click(frame.locator('[data-action="revision-view"]').first());
    await frame.locator(".revision-compare").waitFor();
    await sleep(1500);
    await appFrame().evaluate(() => document.querySelector(".revision-compare")?.scrollIntoView({ behavior: "smooth", block: "center" }));
    await sleep(2500);
    // A reload: the work and its basis come back from the server.
    await show("Alex", `room/${agentId}`, "刷新之后");
    await click(frame.locator('[data-action="revision-view"]').first());
    await frame.locator(".revision-compare").waitFor();
  });
  if (name === "backup")
    await chapter("jamie", async () => {
      await show("Jamie", "world");
      await point(frame.locator(".revision-note").first());
    });
  if (name === "main")
    await chapter("close", async () => {
      await film$("hideCursor");
    });
}

if (name === "talent" || name === "backup") {
  const request = story.request;
  if (name === "talent")
    await chapter("title", async () => {
      await show("Alex", "talents");
    });
  await chapter("ask", async () => {
    if (name === "backup") await show("Alex", "talents");
    else await go("talents");
    // Name, time and place are typed; the rest appear at once to keep the film short.
    for (const key of ["name", "audience", "when", "where", "tone", "notes"])
      if (["name", "when", "where"].includes(key)) await type(frame.locator(`#request-${key}`), request[key], 40);
      else await frame.locator(`#request-${key}`).fill(request[key]);
    await click(frame.locator('form[data-form="work-start"] button.primary'));
    await frame.locator(".plan").waitFor();
    workId = (await appFrame().evaluate(() => location.hash)).split("/").at(-1);
  });
  await chapter("plan", async () => {
    await scrollTo(".work-source");
    await sleep(800);
    await scrollTo(".plan-agenda");
    await sleep(800);
    await scrollTo(".plan-copy");
    await point(frame.locator(".plan-copy"));
    await point(frame.locator(".work-downloads a").first());
  });
  const ownerRevise = async () => {
    await type(frame.locator("#work-feedback"), story.planFeedback);
    await click(frame.locator('form[data-form="work-revise"] button.primary'));
    await frame.locator(".plan-changes").waitFor();
    await appFrame().evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
    await sleep(1200);
    await point(frame.locator(".plan-changes"));
    await click(frame.locator('[data-action="work-version"][data-id="1"]'));
    await sleep(1500);
    await click(frame.locator('[data-action="work-version"][data-id="2"]'));
  };
  // D4: into World, Jamie's comment, a version from it, and the post updated.
  const publish = async () => {
    await scrollTo(".work-world");
    await click(frame.locator('[data-action="work-publish"]'));
    await frame.locator(".work-world .text-link").waitFor();
    await point(frame.locator(".work-world"));
  };
  const comment = async () => {
    await show("Jamie", "world");
    const post = frame.locator(".post-card").first();
    await point(post.locator(".mini-tag").first());
    await click(post.locator('[data-action="comments"]'));
    await type(frame.locator("#comment-text"), story.planComment, 22);
    await click(frame.locator('form[data-form="comment"] button.primary'));
    await sleep(900);
    await frame.locator('[data-action="close"]').first().click().catch(() => {});
  };
  const fromComment = async () => {
    await show("Alex", `work/${workId}`);
    await scrollTo(".work-world");
    const versions = await frame.locator('[data-action="work-version"]').count();
    await click(frame.locator('[data-action="work-from-comment"]').first());
    await until(async () => (await frame.locator('[data-action="work-version"]').count()) > Math.max(versions, 1) && (await frame.locator(".plan-changes").count()) > 0, "the version from Jamie's comment");
    await appFrame().evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
    await sleep(1200);
    await point(frame.locator(".work-source"));
    await point(frame.locator(".plan-changes"));
  };
  const update = async () => {
    await scrollTo(".work-world");
    await click(frame.locator('[data-action="work-update-post"]'));
    await sleep(1500);
    await show("Jamie", "world");
    await point(frame.locator(".post-card").first().locator(".revision-note"));
    await click(frame.locator('[data-action="revision-view"]').first());
    await frame.locator(".revision-compare").waitFor();
    await sleep(1500);
  };
  if (name === "backup") await chapter("revise", ownerRevise);
  await chapter("publish", publish);
  await chapter("comment", comment);
  await chapter(name === "backup" ? "fromcomment" : "revise", fromComment);
  await chapter("update", update);
  await chapter("keep", async () => {
    await show("Alex", "collections");
    await point(frame.locator(".work-row").first());
    await click(frame.locator('[data-action="collections-tab"][data-id="saved"]'));
    await sleep(1200);
    await click(frame.locator('[data-action="collections-tab"][data-id="works"]'));
  });
}

await sleep(1200);
await cdp.send("Page.stopScreencast");
await Promise.all(pending);
await page.screenshot({ path: join(out, `${name}-last.png`) });
await browser.close();
await app.close();
await new Promise((ok) => provider.close(ok));
await rm(dataDir, { recursive: true, force: true });
if (errors.length) console.warn("Page errors:", errors);

// Frames → MP4. Each frame lasts until the next one arrived.
const end = Date.now() / 1000;
const list = frames.map((f, i) => `file '${f.file}'\nduration ${((frames[i + 1]?.t ?? end) - f.t).toFixed(4)}`).join("\n") + `\nfile '${frames.at(-1).file}'\n`;
await writeFile(join(framesDir, "frames.txt"), list);
const start = frames[0].t;
const stamp = (s) => {
  const ms = Math.max(0, Math.round(s * 1000));
  return `${String(Math.floor(ms / 3600000)).padStart(2, "0")}:${String(Math.floor(ms / 60000) % 60).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
};
const duration = end - start;
for (const lang of ["zh", "en"])
  await writeFile(join(out, `${name}.${lang}.srt`), marks.map((m, i) => `${i + 1}\n${stamp(m.at - start)} --> ${stamp((marks[i + 1]?.at ?? end) - start)}\n${m.title ? `${m.title}\n` : ""}${m[lang]}`).join("\n\n") + "\n");
const target = join(out, `${name}.mp4`);
if (!preview) {
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", join(framesDir, "frames.txt"), "-i", join(out, `${name}.zh.srt`), "-i", join(out, `${name}.en.srt`), "-map", "0:v", "-map", "1", "-map", "2", "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-c:s", "mov_text", "-metadata:s:s:0", "language=chi", "-metadata:s:s:1", "language=eng", "-movflags", "+faststart", target]);
}
await writeFile(join(out, `${name}.json`), JSON.stringify({ film: name, edition: film.edition, seconds: Math.round(duration * 10) / 10, frames: frames.length, chapters: marks.map((m) => ({ id: m.id, title: m.title, start: Math.round((m.at - start) * 10) / 10 })), pageErrors: errors, recordedAt: new Date().toISOString(), source, mode: "replay" }, null, 2) + "\n");
await rm(framesDir, { recursive: true, force: true });
console.log(`${preview ? "Previewed" : "Wrote"} ${target} (${duration.toFixed(1)} s, ${frames.length} frames)`);
process.exit(0);
