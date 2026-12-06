// Builds the M3-B2 preview screenshots in a disposable QA world (temp data, local mock model).
// The app is not changed: the new room art and preview.css are put into the page by the browser.
//   node output/m3b2-preview/make-preview.mjs
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url)), repo = join(here, "..", "..");
const { chromium } = createRequire(join(repo, "deploy/verify/package.json"))("playwright");
const shots = join(here, "shots");
mkdirSync(shots, { recursive: true });
const port = 4323, base = `http://127.0.0.1:${port}`;
const server = spawn("node", ["qa-server.mjs", String(port)], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
await new Promise((ok) => server.stdout.on("data", (d) => String(d).includes("Disposable QA") && ok()));
const room = readFileSync(join(here, "room.svg")), css = readFileSync(join(here, "preview.css"), "utf8");
// Props for the pose trial, drawn in the same soft style as the room.
const props = {
  cushion: '<svg viewBox="0 0 200 60"><defs><radialGradient id="c1" cx=".45" cy=".3" r=".8"><stop offset="0" stop-color="#f4d9a8"/><stop offset=".7" stop-color="#d9a868"/><stop offset="1" stop-color="#b98a4d"/></radialGradient></defs><ellipse cx="100" cy="50" rx="96" ry="9" fill="#2b1b10" opacity=".25"/><path d="M8 36c0-18 40-26 92-26s92 8 92 26c0 12-40 18-92 18S8 48 8 36z" fill="url(#c1)"/><path d="M40 24c20-6 100-6 120 0" stroke="#fff" stroke-opacity=".35" stroke-width="4" fill="none" stroke-linecap="round"/></svg>',
  blanket: '<svg viewBox="0 0 200 110"><defs><linearGradient id="b1" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#a9bd93"/><stop offset="1" stop-color="#7f9670"/></linearGradient><filter id="b2"><feTurbulence type="fractalNoise" baseFrequency=".05 .8" numOctaves="2" seed="3"/><feColorMatrix values="0 0 0 0 .3 0 0 0 0 .2 0 0 0 0 .15 0 0 0 .45 0"/><feComposite in2="SourceGraphic" operator="in"/></filter></defs><path d="M10 30c30-22 150-26 180-4 8 28 8 56 2 80H8C2 80 4 52 10 30z" fill="url(#b1)"/><path d="M10 30c30-22 150-26 180-4 8 28 8 56 2 80H8C2 80 4 52 10 30z" fill="#000" filter="url(#b2)"/><g stroke="#fff" stroke-opacity=".3" stroke-width="2" fill="none"><path d="M14 48c50-8 120-8 174 0M12 70c54-8 124-8 178 0M10 92c56-6 124-6 182 0"/></g><path d="M18 30c40-16 120-18 168-4" stroke="#fff" stroke-opacity=".4" stroke-width="5" fill="none" stroke-linecap="round"/></svg>',
  mug: '<svg viewBox="0 0 60 60"><ellipse cx="28" cy="56" rx="24" ry="3.5" fill="#2b1b10" opacity=".3"/><path d="M8 18h38v28c0 6-6 10-12 10H20c-6 0-12-4-12-10z" fill="#f2e7d6"/><path d="M46 24c10 0 10 16 0 16" stroke="#e2d4bd" stroke-width="5" fill="none"/><ellipse cx="27" cy="18" rx="19" ry="4" fill="#9b6a43"/><path d="M14 24v20" stroke="#fff" stroke-opacity=".6" stroke-width="3" stroke-linecap="round"/><path d="M22 12c-3-4 3-6 0-10M32 12c-3-4 3-6 0-10" stroke="#fff" stroke-opacity=".7" stroke-width="2" fill="none" stroke-linecap="round"/></svg>',
  book: '<svg viewBox="0 0 160 70"><path d="M8 20c26-10 52-10 72 2 20-12 46-12 72-2v42c-26-8-52-8-72 4-20-12-46-12-72-4z" fill="#fbf5ea"/><path d="M80 22v44" stroke="#c9b89c" stroke-width="2"/><g stroke="#b9a78a" stroke-width="1.5" opacity=".7"><path d="M20 30c16-4 32-4 48 2M20 40c16-4 32-4 48 2M92 32c16-6 32-6 48-2M92 42c16-6 32-6 48-2"/></g><path d="M8 62c26-8 52-8 72 4 20-12 46-12 72-4v4c-26-6-52-6-72 4-20-10-46-10-72-4z" fill="#c97a63"/><path d="M118 8l26 40" stroke="#e6b65a" stroke-width="6" stroke-linecap="round"/><path d="M144 48l3 6" stroke="#5a3a22" stroke-width="4" stroke-linecap="round"/></svg>',
};
const browser = await chromium.launch();
async function open(width, height, after) {
  const context = await browser.newContext({ locale: "en-US", viewport: { width, height }, ...(width < 600 ? { isMobile: true, hasTouch: true } : {}) });
  const page = await context.newPage();
  if (after) await page.route("**/assets/scene/room.svg", (r) => r.fulfill({ status: 200, contentType: "image/svg+xml", body: room }));
  // The page only loads its own style sheet, so the preview rules ride along with it.
  if (after) await page.route("**/styles.css", async (r) => { const res = await r.fetch(); r.fulfill({ response: res, body: (await res.text()) + "\n" + css }); });
  await page.goto(base);
  await page.fill("#username", "qa-owner");
  await page.fill("#password", "local-qa-only");
  await page.click('form[data-form="auth"] button.primary');
  await page.waitForSelector(".home-scene .scene-character");
  return { context, page };
}
const settle = (page) => page.evaluate(() => Promise.all([...document.images].map((i) => (i.complete ? 0 : new Promise((ok) => (i.onload = i.onerror = ok)))))).then(() => page.waitForTimeout(900));
// Sets light, mood and character on the scene that is on screen, as the app would.
const setScene = (page, { light, mood, character, pose }, propsSvg) =>
  page.evaluate(({ light, mood, character, pose, propsSvg }) => {
    const s = document.querySelector("section.home-scene");
    if (light) s.className = s.className.replace(/light-\w+/, `light-${light}`);
    if (mood) s.className = s.className.replace(/mood-\w+/, `mood-${mood}`);
    const img = s.querySelector(".scene-character");
    if (character) img.src = character;
    const fig = s.querySelector(".character");
    fig.querySelectorAll(".pose-prop").forEach((p) => p.remove());
    const add = (name) => fig.insertAdjacentHTML("beforeend", `<span class="pose-prop pose-${name}">${propsSvg[name]}</span>`);
    if (pose === "sleep") (add("cushion"), add("blanket"));
    if (pose === "resting") (add("cushion"), add("mug"));
    if (pose === "busy") add("book");
  }, { light, mood, character, pose, propsSvg });
try {
  for (const after of [false, true]) {
    const tag = after ? "after" : "before";
    // Desktop Home.
    let { context, page } = await open(1280, 900, after);
    await settle(page);
    await page.screenshot({ path: join(shots, `home-desktop-${tag}.png`) });
    await setScene(page, { light: "night", mood: "idle" }, props);
    await settle(page);
    await page.locator("section.home-scene").screenshot({ path: join(shots, `scene-night-${tag}.png`) });
    await setScene(page, { light: "day", mood: "idle" }, props);
    await settle(page);
    await page.locator("section.home-scene").screenshot({ path: join(shots, `scene-day-${tag}.png`) });
    if (after) {
      for (const mood of ["idle", "busy", "sleep", "resting"]) {
        await setScene(page, { light: mood === "sleep" ? "night" : "day", mood, pose: mood }, props);
        await settle(page);
        await page.locator("section.home-scene").screenshot({ path: join(shots, `pose-${mood}.png`) });
      }
      for (const c of ["fox", "rabbit", "red-panda", "otter"]) {
        await setScene(page, { light: "afternoon", mood: "idle", character: `/assets/characters/${c}.png`, pose: "idle" }, props);
        await settle(page);
        await page.locator("section.home-scene").screenshot({ path: join(shots, `character-${c}.png`) });
      }
    }
    // The room page.
    const agent = await page.evaluate(() => fetch("/api/state").then((r) => r.json()).then((s) => s.profile.agentId));
    await page.evaluate((a) => (location.hash = `#/room/${a}`), agent);
    await page.waitForSelector(".room-stage .scene-character");
    await settle(page);
    await page.screenshot({ path: join(shots, `room-desktop-${tag}.png`) });
    await context.close();
    // Phone Home.
    ({ context, page } = await open(390, 844, after));
    await setScene(page, { light: "night", mood: "idle" }, props);
    await settle(page);
    await page.screenshot({ path: join(shots, `home-phone-night-${tag}.png`) });
    await setScene(page, { light: "day", mood: "idle" }, props);
    await settle(page);
    await page.screenshot({ path: join(shots, `home-phone-day-${tag}.png`) });
    await context.close();
  }
  console.log("preview screenshots in", shots);
} finally {
  await browser.close();
  server.kill();
}
