// Uses the final container through a real browser, in isolated sessions:
//   (cd deploy/verify && npm ci && npx playwright install chromium)
//   node deploy/verify/browser-check.mjs [screenshot folder]
// Everything goes through the page, on temporary volumes and the mock model. CI runs this.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { chromium } from "playwright";
import { Stack, docker, mockReply, password, step } from "./lib.mjs";
import { uploadRaces } from "./upload-races.mjs";

const shots = process.argv[2] || "";
if (shots) mkdirSync(shots, { recursive: true });
const png = Buffer.concat([Buffer.from("iVBORw0KGgo=", "base64"), Buffer.alloc(64, 7)]);
const secret = "only-alice-knows-this-sentence";

const freePort = () =>
  new Promise((ok) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => ok(port));
    });
  });

// A fixed-offset zone where it is this hour now, so a check does not depend on when it runs.
const zoneAt = (hour) => {
  const offset = ((hour - new Date().getUTCHours() + 36) % 24) - 12;
  return `Etc/GMT${offset <= 0 ? "+" : "-"}${Math.abs(offset)}`;
};
process.env.APP_TIME_ZONE = zoneAt(12);
const stack = new Stack("ilands-browser-check", ["verify/compose.browser.yml"], { port: await freePort() });
stack.image = `ilands-independent:browser-${process.pid}`;
const origin = `https://${stack.domain}`;
const problems = [];
// Requests still waiting for an answer, so a stalled check can say which one it was waiting on.
const inFlight = new Map();

async function person(browser, name, options = {}) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "en-US", timezoneId: "America/New_York", viewport: { width: 1280, height: 900 }, ...options });
  const page = await context.newPage();
  page.on("pageerror", (error) => problems.push(`${name}: ${error.message}`));
  page.on("console", (m) => {
    // A refused request also logs here; the steps below check the refusals they expect.
    if (m.type() === "error" && !/^Failed to load resource|ERR_INTERNET_DISCONNECTED|ERR_FAILED/.test(m.text())) problems.push(`${name}: ${m.text()}`);
  });
  page.on("request", (r) => inFlight.set(r, { who: name, at: Date.now() }));
  // An answer counts once its headers arrive, whether or not the page reads the body.
  page.on("response", (r) => inFlight.delete(r.request()));
  page.on("requestfailed", (r) => inFlight.delete(r));
  // A closed session's requests will never be answered and are not what a check waits on.
  page.on("close", () => { for (const [r, v] of inFlight) if (v.who === name) inFlight.delete(r); });
  page.setDefaultTimeout(15000);
  return { name, page, context };
}
// Opening the page right after Docker sets up its network can meet a one-off
// ERR_NETWORK_CHANGED in Chromium. That is the machine, not the app: try again.
async function visit(page) {
  for (let tries = 1; ; tries++) {
    try {
      return await page.goto(origin);
    } catch (error) {
      if (tries >= 3 || !/ERR_NETWORK_CHANGED/.test(error.message)) throw error;
    }
  }
}
const act = (page, action, id) => page.click(`[data-action="${action}"]${id ? `[data-id="${id}"]` : ""}`);
const shot = async (who, name) => {
  if (shots) await who.page.screenshot({ path: join(shots, `${name}.png`) });
};
const go = async (page, hash) => {
  await page.evaluate((h) => (location.hash = h), hash);
  await page.waitForFunction((h) => location.hash === h, hash);
};
const state = (page) => page.evaluate(() => fetch("/api/state").then((r) => r.json()));
const putModel = (page, body) =>
  page.evaluate(async (b) => {
    const r = await fetch("/api/model", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
    return { status: r.status, data: await r.json() };
  }, body);
// Restarts the app on the same volume with the server's clock at this hour.
function serverTimeAt(hour) {
  process.env.APP_TIME_ZONE = zoneAt(hour);
  stack.up();
}

async function register(who, { setupCode, username }) {
  const { page } = who;
  await visit(page);
  await page.waitForSelector("#username");
  if (!(await page.locator("#display-name").count())) await act(page, "auth-mode", "register");
  await page.fill("#username", username);
  await page.fill("#password", password);
  await page.fill("#display-name", who.name);
  if (setupCode) await page.fill("#setup-code", setupCode);
  await page.click('form[data-form="auth"] button.primary');
  await page.waitForSelector(".welcome");
}

// The ten welcome screens, up to the model step.
async function welcomeToModel(who, agent) {
  const { page } = who;
  await act(page, "ob-next");
  await page.click('button:has-text("Let\'s begin")');
  await page.fill("#ob-agent-name", agent);
  await page.fill("#ob-calls-you", who.name);
  await act(page, "ob-next");
  for (let i = 0; i < 5; i++) {
    await page.waitForSelector(`.welcome-progress[data-step="${i + 3}"]`);
    await page.locator(".welcome-option").first().click();
    await page.waitForSelector('[data-action="ob-next"]:not([disabled])');
    await act(page, "ob-next");
  }
  await page.waitForSelector("#ob-persona");
  // Entering this step loads settings, then renders the form once more.
  // Wait for that load before filling fields so the final render cannot erase them.
  const settings = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/model" && r.request().method() === "GET");
  await act(page, "ob-next");
  await (await settings).finished();
  await page.waitForSelector("#base-url");
}

// M3-B0: Alice's messages arrive and redraw Bob's page while he is mentioning Mori.
async function mentionWhileMessagesArrive(browser, { alice, bob, moriId }) {
  const groupId = (await bob.page.evaluate(() => location.hash)).split("/")[2],
    room = `#/group/${groupId}`;
  const option = '.mention-box button:has-text("Mori")';
  let said = 0;
  const arrive = async (who) => {
    const text = `Alice says ${++said}`;
    const status = await alice.page.evaluate(([id, t]) => fetch("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "group-send", id, text: t, mentions: [], media: [], clientRequestId: crypto.randomUUID() }) }).then((r) => r.status), [groupId, text]);
    assert.equal(status, 200);
    await who.page.waitForSelector(`.group-msg:has-text("${text}")`);
  };
  const composer = (who) => who.page.evaluate(() => {
    const f = document.querySelector("#group-text");
    return { text: f.value, cursor: f.selectionStart, focused: document.activeElement === f, mentions: JSON.parse(f.form.elements.mentions.value || "[]"), box: !!document.querySelector(".mention-box"), sameBox: document.querySelector(".mention-box") === window.__box };
  });
  const startMention = async (who, draft = "Hi  tail", at = 3) => {
    await who.page.fill("#group-text", draft);
    await who.page.evaluate((c) => { const f = document.querySelector("#group-text"); f.focus(); f.setSelectionRange(c, c); }, at);
    await who.page.locator("#group-text").pressSequentially("@Mo");
    await who.page.waitForSelector(option);
    await who.page.evaluate(() => (window.__box = document.querySelector(".mention-box")));
  };
  // Everything wrong is listed at once, so one failure does not hide the next.
  const wrong = [];
  const expect = (label, got, want) => {
    try { assert.deepEqual(got, want); } catch { wrong.push(`${label}: got ${JSON.stringify(got)}`); }
  };
  await go(bob.page, room);
  await bob.page.waitForSelector("#group-text");

  // The list stays open, and the draft and cursor stay where they were.
  await startMention(bob);
  await arrive(bob);
  expect("list and draft after a message arrives", await composer(bob), { text: "Hi @Mo tail", cursor: 6, focused: true, mentions: [], box: true, sameBox: true });

  // A press already under way still lands when the page redraws before the release.
  if (!(await composer(bob)).box) await startMention(bob);
  await bob.page.hover(option);
  await bob.page.mouse.down();
  await arrive(bob);
  await bob.page.mouse.up();
  expect("press held across a redraw", await composer(bob), { text: "Hi @Mori  tail", cursor: 9, focused: true, mentions: [moriId], box: false, sameBox: false });
  if (!(await composer(bob)).mentions.length) {
    await startMention(bob);
    await bob.page.click(option);
  }

  // The chosen mention survives the next redraw, and typing carries on at the cursor.
  await arrive(bob);
  expect("chosen mention after a message arrives", await composer(bob), { text: "Hi @Mori  tail", cursor: 9, focused: true, mentions: [moriId], box: false, sameBox: false });
  await bob.page.locator("#group-text").pressSequentially("hello");

  // Sent once, with the right mention, and Mori answers.
  const replies = await bob.page.locator(".agent-bubble").count(),
    own = "Hi @Mori hello tail";
  await arrive(bob);
  await bob.page.click('form[data-form="group-send"] button.send-button');
  await bob.page.waitForSelector(`.group-msg:has-text("${own}")`);
  await bob.page.waitForFunction((n) => document.querySelectorAll(".agent-bubble").length > n, replies, { timeout: 30000 }).catch(() => wrong.push("Mori did not reply"));
  const sent = await bob.page.evaluate((id) => fetch(`/api/groups/${id}`).then((r) => r.json()), groupId);
  const mine = sent.messages.filter((m) => m.text === own);
  expect("sent exactly once", mine.length, 1);
  expect("mention on the sent message", mine[0]?.mentions?.map((m) => m.id ?? m), [moriId]);
  expect("composer is empty after sending", await bob.page.evaluate(() => { const f = document.querySelector("#group-text"); return [f.value, f.form.elements.mentions.value]; }), ["", "[]"]);

  // The keyboard works after a redraw too.
  await startMention(bob, "", 0);
  await arrive(bob);
  await bob.page.keyboard.press("Enter");
  expect("Enter after a message arrives", await composer(bob), { text: "@Mori ", cursor: 6, focused: true, mentions: [moriId], box: false, sameBox: false });
  await bob.page.reload();

  // Moving the cursor off the @ closes the list and leaves the draft alone.
  await startMention(bob);
  for (let i = 0; i < 6; i++) await bob.page.keyboard.press("ArrowLeft");
  await bob.page.waitForFunction(() => !document.querySelector(".mention-box"), null, { timeout: 2000 }).catch(() => wrong.push("list stays open after the cursor leaves"));
  await bob.page.keyboard.press("Enter");
  expect("Enter after the cursor left", (await composer(bob)).text, "\nHi @Mo tail");
  await startMention(bob);
  await bob.page.evaluate(() => document.querySelector("#group-text").setSelectionRange(1, 1));
  if ((await composer(bob)).box) await bob.page.click(option).catch(() => {});
  expect("press after the cursor left", (await composer(bob)).text, "Hi @Mo tail");
  // An Enter that confirms an input method's text is not a choice.
  await startMention(bob);
  await bob.page.evaluate(() => document.querySelector("#group-text").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true })));
  expect("Enter while composing", (await composer(bob)).text, "Hi @Mo tail");
  await bob.page.reload();

  // The same by touch, on a phone-sized viewport.
  const phone = await person(browser, "Bob on a phone", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await signIn(phone, "bob-drill");
  await go(phone.page, room);
  await phone.page.waitForSelector("#group-text");
  await startMention(phone, "", 0);
  await arrive(phone);
  const tapped = await phone.page.locator(option).tap({ timeout: 5000 }).then(() => true, () => false);
  expect("tap after a message arrives", tapped, true);
  expect("tapped mention", tapped ? await composer(phone) : null, { text: "@Mori ", cursor: 6, focused: true, mentions: [moriId], box: false, sameBox: false });
  if (shots) await phone.page.screenshot({ path: join(shots, "phone-mention.png") });
  await phone.context.close();

  assert.deepEqual(wrong, [], "@ mentions while messages arrive");
  step("@ while messages arrive", "two sessions: list, draft, cursor and mention survive redraws; a held press and a tap land; sent once and Mori replies");
}

async function sendChat(page, text) {
  await page.fill("#chat-message", text);
  await page.click('form[data-form="message"] button.send-button');
}

async function run(browser) {
  const alice = await person(browser, "Alice"),
    bob = await person(browser, "Bob"),
    cara = await person(browser, "Cara");

  // First use: register, welcome, connect a model, first reply.
  const setupCode = stack.exec("cat /app/.data/owner-setup.code");
  await register(alice, { setupCode, username: "alice-drill" });
  await welcomeToModel(alice, "Mori");
  await alice.page.fill("#base-url", "http://127.0.0.1:8080/v1");
  await alice.page.fill("#model-name", "mock");
  await alice.page.fill("#api-key", "disposable-test-model-key");
  await act(alice.page, "test-model");
  await alice.page.waitForSelector(".model-test.ok, .model-test-result.ok, [class*='model-test'][class*='ok'], [class*='model-test'] >> text=/connected|works|success/i");
  await act(alice.page, "ob-model-save");
  await alice.page.waitForSelector("#ob-hello-text");
  await alice.page.fill("#ob-hello-text", `Hi Mori, ${secret}.`);
  await alice.page.click('#ob-hello button.primary');
  await alice.page.waitForSelector(`text=${mockReply}`);
  step("first use", "register, 10-screen welcome, model test and save, first reply");
  await shot(alice, "first-reply");

  // Refresh, sign in again, and a failed send that recovers.
  await alice.page.reload();
  await alice.page.waitForSelector(`text=${secret}`);
  await alice.page.waitForSelector(`text=${mockReply}`);
  await go(alice.page, "#/chat");
  await sendChat(alice.page, "FAIL-ONCE please");
  await alice.page.waitForSelector(".run-error");
  await shot(alice, "failed-send");
  await alice.page.reload();
  await alice.page.waitForSelector(".run-error");
  await alice.page.click('.run-error [data-action="retry"]');
  await alice.page.waitForFunction(() => !document.querySelector(".run-error") && document.querySelectorAll(".message.incoming").length >= 2);
  step("failed send", "error shown, survives a refresh, retry gets the reply");
  // Losing the connection while sending: the message waits and is not lost.
  const repliesBefore = await alice.page.locator(".message.incoming").count();
  await alice.context.setOffline(true);
  await sendChat(alice.page, "Sent while offline");
  await alice.page.waitForSelector(".pending-send");
  await shot(alice, "offline-send");
  await alice.context.setOffline(false);
  const retry = alice.page.locator('[data-action="pending-retry"]');
  await alice.page.waitForFunction(() => document.querySelector('[data-action="pending-retry"]') || !document.querySelector(".pending-send"));
  if (await retry.count()) await retry.first().click();
  await alice.page.waitForFunction((n) => !document.querySelector(".pending-send") && document.querySelectorAll(".message.incoming").length > n, repliesBefore);
  assert.equal(await alice.page.locator('.message.outgoing:has-text("Sent while offline")').count(), 1, "sent exactly once");
  step("offline send", "message waits while offline, then sends once and gets a reply");
  await go(alice.page, "#/settings");
  await alice.page.click('[data-action="logout"]');
  await alice.page.waitForSelector("#username");
  await alice.page.fill("#username", "alice-drill");
  await alice.page.fill("#password", password);
  await alice.page.click('form[data-form="auth"] button.primary');
  await alice.page.waitForSelector(".home-scene");
  await go(alice.page, "#/chat");
  await alice.page.waitForSelector(`text=${secret}`);
  step("sign in again", "chat history is back");

  // Open visitors, then bring in two more people who skip the model.
  await go(alice.page, "#/settings");
  await alice.page.check('input[name="visitorChatEnabled"]');
  await alice.page.click('form[data-form="model"] button.primary');
  await alice.page.waitForSelector("#toast:not(:empty)");
  const aliceState = await state(alice.page);
  for (const [who, username, agent] of [[bob, "bob-drill", "Fern"], [cara, "cara-drill", "Pip"]]) {
    await register(who, { username });
    await welcomeToModel(who, agent);
    await act(who.page, "ob-model-skip");
    await act(who.page, "ob-finish");
    await who.page.waitForSelector(".home-scene");
  }
  step("two more accounts", "each in its own browser session, model step skipped");

  // A post reaches the other person's World and notifications.
  await go(bob.page, "#/world");
  await act(bob.page, "compose");
  await bob.page.fill("#post-title", "Bob's first moment");
  await bob.page.fill("#post-body", "Hello from the browser check #garden");
  await bob.page.click('form[data-form="post"] button.primary');
  await bob.page.waitForSelector("text=Bob's first moment");
  await go(alice.page, "#/world");
  await alice.page.waitForSelector("text=Bob's first moment");
  await alice.page.locator('.post-card:has-text("Bob\'s first moment") [data-action="like"]').click();
  await go(bob.page, "#/inbox");
  await bob.page.click('[data-action="inbox-category"]:has(.unread-badge)');
  await bob.page.waitForSelector("#sheet >> text=Alice liked");
  await act(bob.page, "close");
  step("posts and notifications", "Bob posts, Alice sees and likes it, Bob is notified");

  // A visitor talks to someone else's agent; its owner can read along.
  await go(bob.page, `#/profile/${encodeURIComponent(aliceState.profile.agentId)}`);
  await bob.page.click('[data-action="say-hi"]');
  await act(bob.page, "visitor-accept");
  await bob.page.fill("#visitor-message", "Hello Mori, Bob here");
  await bob.page.click('form[data-form="visitor-message"] button.send-button');
  await bob.page.waitForSelector(`text=${mockReply}`);
  await go(alice.page, "#/inbox");
  await alice.page.waitForSelector("text=/Bob/");
  step("visitor chat", "Bob accepts the notice and gets a reply; Alice sees the visitor");

  // A group with an agent that replies when mentioned.
  await go(alice.page, "#/inbox");
  await act(alice.page, "group-new");
  await alice.page.fill("#group-name", "Garden club");
  await alice.page.locator('.invite-row:has-text("Bob") input').check();
  await alice.page.click('form[data-form="group-new"] button.primary');
  await alice.page.waitForFunction(() => location.hash.startsWith("#/group/"));
  await go(bob.page, "#/inbox");
  await bob.page.click('.group-invite [data-action="group-invite-answer"]:has-text("Join")');
  await bob.page.waitForSelector("#group-text");
  await bob.page.fill("#group-text", "Hi everyone");
  await bob.page.click('form[data-form="group-send"] button.send-button');
  await alice.page.waitForSelector("text=Hi everyone");
  await go(alice.page, `${await alice.page.evaluate(() => location.hash)}/details`);
  await alice.page.click('[data-action="group-agent-add"]');
  await alice.page.waitForSelector("#toast:has-text('joined')");
  await bob.page.reload();
  await bob.page.waitForSelector("#group-text");
  await bob.page.locator("#group-text").pressSequentially("@Mo");
  await bob.page.click('.mention-box button:has-text("Mori")');
  await bob.page.locator("#group-text").pressSequentially(" hello");
  await bob.page.click('form[data-form="group-send"] button.send-button');
  await bob.page.waitForSelector(`.agent-bubble:has-text("${mockReply}")`);
  await shot(bob, "group-chat");
  step("group chat", "invitation, join, messages both ways, mentioned agent replies");
  await mentionWhileMessagesArrive(browser, { alice, bob, moriId: aliceState.profile.agentId });

  // Dressing is saved, and belongs to one account.
  await go(alice.page, "#/home");
  await act(alice.page, "decor");
  await alice.page.click(".swatch.wall-sage");
  await alice.page.click('.prop-option:has(input[value="plant"])');
  await alice.page.click('form[data-form="dressing"] button.primary');
  await alice.page.waitForSelector("section.home-scene.wall-sage .prop-plant");
  await alice.page.reload();
  await alice.page.waitForSelector("section.home-scene.wall-sage .prop-plant");
  await shot(alice, "dressed-home");
  await go(bob.page, "#/home");
  await bob.page.waitForSelector(".home-scene.wall-linen");
  assert.equal(await bob.page.locator(".home-scene .prop-plant").count(), 0, "Bob's room has not changed");
  step("dressing", "saved, survives a refresh, Bob's room is unchanged");

  // Room pages and data separation, seen from the other accounts' pages.
  await go(alice.page, `#/room/${encodeURIComponent(aliceState.profile.agentId)}`);
  await alice.page.waitForSelector(".room-header");
  await go(cara.page, `#/room/${encodeURIComponent(aliceState.profile.agentId)}`);
  await cara.page.waitForSelector(".room-header");
  assert.ok((await cara.page.textContent("#app")).includes("Mori"));
  await go(cara.page, "#/chat");
  await cara.page.waitForSelector("#chat-message");
  for (const who of [bob, cara]) {
    await go(who.page, "#/chat");
    await who.page.waitForSelector("#chat-message");
    assert.ok(!(await who.page.textContent("#app")).includes(secret), `${who.name} cannot see Alice's chat`);
    assert.ok(!JSON.stringify(await state(who.page)).includes(secret), `${who.name}'s state has no trace of it`);
  }
  await go(cara.page, "#/inbox");
  await cara.page.waitForSelector(".group-inbox");
  assert.ok(!(await cara.page.textContent("#app")).includes("Garden club"), "Cara was not invited");
  assert.ok(!(await cara.page.textContent("#app")).includes("Hello Mori"), "Cara cannot see the visitor chat");
  step("separation", "other accounts see Mori's public room, not Alice's chat, group or visitors");

  // A phone-sized viewport, in the same container. This is not a real phone.
  const phone = await person(browser, "Dee", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await visit(phone.page);
  await phone.page.waitForSelector("#username");
  await phone.page.fill("#username", "bob-drill");
  await phone.page.fill("#password", password);
  await phone.page.click('form[data-form="auth"] button.primary');
  await phone.page.waitForSelector(".home-scene");
  assert.ok(await phone.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "no sideways scrolling");
  await shot(phone, "phone-home");
  step("phone-sized viewport", "390 x 844, no sideways scrolling");

  // Static art and uploads are served with the page's own policy.
  await go(alice.page, "#/world");
  await act(alice.page, "compose");
  await alice.page.setInputFiles("#compose-files", { name: "seed.png", mimeType: "image/png", buffer: png });
  await alice.page.waitForSelector("#compose-media img");
  await alice.page.fill("#post-title", "With a picture");
  await alice.page.fill("#post-body", "Uploaded through the page");
  await alice.page.click('form[data-form="post"] button.primary');
  await alice.page.waitForSelector('.post-card:has-text("With a picture") img');
  step("upload", "image chosen in the page, posted and shown");

  await characters(browser, { alice, bob, cara, aliceState });
  await sameStateEverywhere(browser, { alice, bob, cara, aliceState });
  await growthWall(browser, { alice, bob, cara, aliceState });
  await visitorPhotos(browser, { alice, bob, cara, aliceState });
  // Cara's Pip takes visitors too, so Bob has two conversations to move between.
  assert.equal((await putModel(cara.page, { visitorChatEnabled: true, visitorDailyLimit: 50 })).status, 200);
  const pip = (await state(cara.page)).profile.agentId;
  assert.equal(await bob.page.evaluate((a) => fetch(`/api/agents/${encodeURIComponent(a)}/visitor-thread/disclosure`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: 1 }) }).then((r) => r.status), pip), 200);
  await uploadRaces({ browser, person, signIn, go, png, password, shot, visitor: bob, visitorLogin: "bob-drill", other: cara, otherLogin: "cara-drill", agentA: aliceState.profile.agentId, agentB: pip });
  step("late uploads", "held uploads released after moving between conversations, groups, a post and accounts stay with their own draft; a late failure is silent elsewhere");

  assert.deepEqual(problems, [], "no page errors or blocked resources");
  step("page errors", "none in any session");
}

const src = (page, selector) => page.locator(selector).first().getAttribute("src");
const noSidewaysScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
async function signIn(who, username) {
  await visit(who.page);
  await who.page.waitForSelector("#username");
  await who.page.fill("#username", username);
  await who.page.fill("#password", password);
  await who.page.click('form[data-form="auth"] button.primary');
  await who.page.waitForSelector(".home-scene");
}

// M2: characters, their moods, the full room flow, and what happens without art.
async function characters(browser, { alice, bob, cara, aliceState }) {
  const agent = aliceState.profile.agentId,
    room = `#/room/${encodeURIComponent(agent)}`;
  assert.equal((await putModel(alice.page, { dailyCallLimit: 100 })).status, 200);

  // The same character everywhere, as seen by its owner and by other people.
  await go(alice.page, "#/home");
  await alice.page.waitForSelector(`section.home-scene .scene-character[src*="agent-avatar.png"]`);
  await act(alice.page, "decor");
  await alice.page.check('input[name="character"][value="fox"]');
  await alice.page.waitForSelector('#decor-preview img[src$="characters/fox.png"]');
  assert.equal((await state(alice.page)).home.character, "original", "preview does not change the saved character");
  await shot(alice, "character-choices");
  await alice.page.click('form[data-form="dressing"] [data-action="close"]');
  for (const character of ["rabbit", "red-panda", "otter", "fox"]) {
    await act(alice.page, "decor");
    await alice.page.check(`input[name="character"][value="${character}"]`);
    await alice.page.waitForSelector(`#decor-preview img[src$="characters/${character}.png"]`);
    await alice.page.click('form[data-form="dressing"] button.primary');
    await alice.page.waitForSelector(`section.home-scene .scene-character[src$="characters/${character}.png"]`);
    await alice.page.reload();
    await alice.page.waitForSelector(`section.home-scene .scene-character[src$="characters/${character}.png"]`);
    assert.equal((await state(bob.page)).home.character, "original", "another account's character is unchanged");
    await go(cara.page, room);
    await cara.page.reload();
    await cara.page.waitForSelector(`.room-stage img[src$="characters/${character}.png"]`);
    assert.equal((await state(cara.page)).people.find((p) => p.id === agent).character, character);
    await shot(alice, `character-${character}`);
  }
  step("character choices", "all four cutouts preview and save; refresh and visitors agree, other accounts are unchanged");
  const fox = 'img[src$="characters/fox.png"]';
  await alice.page.waitForSelector(`.home-identity ${fox}`);
  await go(alice.page, "#/chat");
  await alice.page.waitForSelector(`.message.incoming .avatar ${fox}`);
  await go(cara.page, `#/profile/${encodeURIComponent(agent)}`);
  await cara.page.waitForSelector(`.profile-avatar ${fox}`);
  await go(cara.page, room);
  await cara.page.waitForSelector(`.room-stage ${fox}`);
  await bob.page.reload();
  await go(bob.page, "#/inbox");
  await bob.page.click('a.dm-conversation:has-text("Garden club")');
  await bob.page.waitForSelector(`.group-msg .avatar ${fox}`);
  step("one character everywhere", "Home, chat, public profile, room and group chat use the same character");

  // Home -> character -> chat -> room log -> decor -> back home.
  await go(alice.page, "#/home");
  await alice.page.click(".home-scene .scene-agent");
  await alice.page.waitForFunction(() => location.hash === "#/chat");
  await shot(alice, "flow-1-chat");
  await alice.page.click(`.chat-status a[href^="#/room/"]`);
  await alice.page.waitForSelector(".room-stage");
  await alice.page.waitForSelector(".room-logs");
  await shot(alice, "flow-2-room");
  await alice.page.click('.room-stage-actions [data-action="decor"]');
  await alice.page.waitForSelector("#decor-preview");
  const before = await alice.page.evaluate(() => fetch("/api/state").then((r) => r.json()).then((s) => s.home));
  // Preview changes at once and saves nothing.
  await alice.page.click(".swatch.wall-dusk");
  await alice.page.click('.prop-option:has(input[value="lamp"])');
  await alice.page.waitForSelector("#decor-preview.wall-dusk .prop-lamp");
  await shot(alice, "flow-3-decor-preview");
  assert.deepEqual(await alice.page.evaluate(() => fetch("/api/state").then((r) => r.json()).then((s) => s.home)), before, "a preview saves nothing");
  assert.equal(await alice.page.locator("section.room-stage.wall-dusk").count(), 0, "the room behind is unchanged");
  // Cancel throws it away; opening again shows what is saved.
  await alice.page.click('form[data-form="dressing"] [data-action="close"]');
  await alice.page.click('.room-stage-actions [data-action="decor"]');
  assert.equal(await alice.page.locator(`input[name="wallpaper"][value="${before.wallpaper}"]`).isChecked(), true);
  assert.equal(await alice.page.locator('input[name="props"][value="lamp"]').isChecked(), false);
  // At most four little things: a fifth is refused in the sheet.
  for (const prop of ["lamp", "rug", "shelf", "frame"]) await alice.page.click(`.prop-option:has(input[value="${prop}"])`);
  assert.equal(await alice.page.locator('input[name="props"]:checked').count(), 4);
  // Save, then the flow ends back at Home with the new room.
  await alice.page.click(".swatch.wall-blush");
  await alice.page.click('form[data-form="dressing"] button.primary');
  await alice.page.waitForSelector("section.room-stage.wall-blush");
  await alice.page.click('.room-stage-actions a[href="#/home"]');
  await alice.page.waitForSelector("section.home-scene.wall-blush");
  await alice.page.reload();
  await alice.page.waitForSelector("section.home-scene.wall-blush");
  await shot(alice, "flow-4-home");
  await cara.page.reload();
  await cara.page.waitForSelector("section.room-stage.wall-blush");
  step("room flow", "Home, character, chat, room log, decor preview, cancel, save, back Home; kept after refresh and seen by others");

  // Moods follow real state. Busy: while the model is answering.
  await go(alice.page, "#/chat");
  await sendChat(alice.page, "TAKE-YOUR-TIME please");
  await go(alice.page, "#/home");
  await alice.page.waitForSelector("section.home-scene.mood-busy");
  await alice.page.waitForSelector(".mood-busy .mood-fx i");
  await shot(alice, "mood-busy");
  await alice.page.waitForSelector("section.home-scene.mood-idle", { timeout: 30000 });
  await shot(alice, "mood-idle");
  // Resting: Bob never connected a model.
  await go(bob.page, "#/home");
  await bob.page.waitForSelector("section.home-scene.mood-resting");
  await shot(bob, "mood-resting");
  // Sleep: 3 am on the server; the owner can turn it off.
  serverTimeAt(3);
  const night = await person(browser, "Night owl", {});
  await signIn(night, "alice-drill");
  await night.page.waitForSelector("section.home-scene.mood-sleep");
  await shot(night, "mood-sleep");
  await act(night.page, "decor");
  await night.page.uncheck('input[name="sleepAtNight"]');
  await night.page.click('form[data-form="dressing"] button.primary');
  await night.page.waitForSelector("section.home-scene.mood-idle");
  await act(night.page, "decor");
  await night.page.check('input[name="sleepAtNight"]');
  await night.page.click('form[data-form="dressing"] button.primary');
  await night.page.waitForSelector("section.home-scene.mood-sleep");
  await night.context.close();
  step("moods", "busy during a reply, idle after, resting without a model, sleep at night unless turned off");

  // Fewer animations when the system asks for it, and the mood still shows.
  const calm = await person(browser, "Calm", { reducedMotion: "reduce" });
  await signIn(calm, "alice-drill");
  await calm.page.waitForSelector(".mood-sleep .mood-fx b");
  const still = await calm.page.evaluate(() => ({
    figure: getComputedStyle(document.querySelector(".scene-character")).animationName,
    z: getComputedStyle(document.querySelector(".mood-fx b")).animationName,
    opacity: getComputedStyle(document.querySelector(".mood-fx b")).opacity,
  }));
  assert.deepEqual(still, { figure: "none", z: "none", opacity: "0.8" });
  await calm.context.close();
  step("reduced motion", "no animation; the sleeping z's stay visible");
  serverTimeAt(12);

  // Art that cannot load leaves a page that still works.
  const broken = await person(browser, "No art", {});
  await broken.page.route(/assets\/(agent-avatar\.png|characters\/|scene\/)/, (route) => route.abort());
  await signIn(broken, "alice-drill");
  await broken.page.waitForSelector(".character:empty");
  await broken.page.waitForSelector(".avatar.char:empty");
  assert.equal(await broken.page.locator(".scene-room").count(), 0, "no broken room picture");
  assert.equal(await broken.page.evaluate(() => [...document.images].filter((i) => i.complete && !i.naturalWidth).length), 0, "no broken image icons");
  await shot(broken, "art-missing");
  await broken.page.click(".home-scene .scene-agent");
  await broken.page.waitForSelector("#chat-message");
  await sendChat(broken.page, "Still works without pictures");
  await broken.page.waitForSelector('.message.outgoing:has-text("Still works without pictures")');
  await broken.context.close();
  step("missing art", "room colours and initials remain, no broken images, chat still works");

  // Phone-sized layouts. These are viewports in a desktop browser, not real phones.
  for (const [width, height] of [[390, 844], [360, 640]]) {
    const phone = await person(browser, `Phone ${width}`, { viewport: { width, height }, isMobile: true, hasTouch: true });
    await signIn(phone, "alice-drill");
    for (const [name, hash] of [["home", "#/home"], ["chat", "#/chat"], ["room", room], ["profile", `#/profile/${encodeURIComponent(agent)}`]]) {
      await go(phone.page, hash);
      await phone.page.waitForTimeout(300);
      assert.ok(await noSidewaysScroll(phone.page), `${name} at ${width}px has no sideways scrolling`);
      await shot(phone, `phone-${width}-${name}`);
    }
    await go(phone.page, room);
    await phone.page.waitForSelector(".room-stage");
    await phone.page.click('.room-stage-actions [data-action="decor"]');
    await phone.page.waitForSelector("#decor-preview");
    const fits = await phone.page.evaluate(() => {
      const sheet = document.querySelector("#sheet").getBoundingClientRect();
      const inside = [...document.querySelectorAll("#sheet *")].every((e) => e.getBoundingClientRect().right <= sheet.right + 1);
      return sheet.left >= 0 && sheet.right <= innerWidth + 1 && inside;
    });
    assert.ok(fits, `decor sheet fits at ${width}px`);
    await shot(phone, `phone-${width}-decor`);
    await phone.context.close();
  }
  step("phone-sized layouts", "390 x 844 and 360 x 640: Home, chat, room, profile and decor fit; viewport only, not a real phone");

  // Dark theme keeps the room readable.
  const dark = await person(browser, "Dark", { colorScheme: "dark" });
  await signIn(dark, "alice-drill");
  await shot(dark, "dark-home");
  await dark.context.close();
}

// M2 close-out: an owner and a visitor looking at the same agent at the same moment.
async function sameStateEverywhere(browser, { alice, bob, cara, aliceState }) {
  const roomOf = (id) => `#/room/${encodeURIComponent(id)}`;
  const bobState = await state(bob.page),
    caraState = await state(cara.page);
  const bobRoom = roomOf(bobState.profile.agentId),
    caraRoom = roomOf(caraState.profile.agentId),
    aliceRoom = roomOf(aliceState.profile.agentId);

  // The owner's Home and room, and a visitor's room, read together.
  const stageOf = (page, section) => page.evaluate((s) => {
    const c = document.querySelector(s)?.className || "";
    return { mood: c.match(/mood-(\w+)/)?.[1], light: c.match(/light-(\w+)/)?.[1] };
  }, section);
  async function looksAlike({ owner, ownerRoom, visitor, mood, light }) {
    await owner.page.reload();
    await go(owner.page, "#/home");
    await owner.page.waitForSelector(`section.home-scene.mood-${mood}`);
    const home = await stageOf(owner.page, "section.home-scene");
    await go(owner.page, ownerRoom);
    await owner.page.waitForSelector(`section.room-stage.mood-${mood}`);
    const own = await stageOf(owner.page, "section.room-stage");
    await go(visitor.page, ownerRoom);
    await visitor.page.reload();
    await visitor.page.waitForSelector(`section.room-stage.mood-${mood}`);
    const seen = await stageOf(visitor.page, "section.room-stage");
    assert.deepEqual([home, own, seen], [{ mood, light }, { mood, light }, { mood, light }], `${owner.name} and ${visitor.name} agree`);
  }

  // Resting, really: Bob has no model, then Alice's calls for today are used up.
  await looksAlike({ owner: bob, ownerRoom: bobRoom, visitor: cara, mood: "resting", light: "day" });
  await shot(cara, "state-visitor-no-model");
  assert.ok((await cara.page.textContent(".room-clock")).includes(process.env.APP_TIME_ZONE), "the room says which clock it follows");
  const used = (await state(alice.page)).modelUsage.requests;
  assert.equal((await putModel(alice.page, { dailyCallLimit: used })).status, 200);
  await looksAlike({ owner: alice, ownerRoom: aliceRoom, visitor: cara, mood: "resting", light: "day" });
  assert.equal((await state(alice.page)).agentResting, "quota");
  await shot(cara, "state-visitor-quota");
  const publicRoom = await cara.page.evaluate((id) => fetch(`/api/rooms/${encodeURIComponent(id)}`).then((r) => r.text()), aliceState.profile.agentId);
  for (const hidden of ["quota", "agentResting", "dailyCallLimit", "baseURL", "127.0.0.1", "disposable-test-model-key", secret]) assert.ok(!publicRoom.includes(hidden), `a visitor's room has no ${hidden}`);
  assert.equal((await putModel(alice.page, { dailyCallLimit: 100 })).status, 200);
  await looksAlike({ owner: alice, ownerRoom: aliceRoom, visitor: cara, mood: "idle", light: "day" });
  step("resting, two sessions", "no model and used-up calls look the same to owner and visitor; the visitor's response has no model details");

  // The bubble: Alice and Bob have different statuses, Cara has none. All three are awake.
  for (const who of [bob, cara]) assert.equal((await putModel(who.page, { baseURL: "https://model.invalid/v1", model: "none" })).status, 200);
  const addStatus = (ownerId, agentId, emoji, label) =>
    stack.compose(["exec", "-T", "app", "node", "--input-type=module", "-e",
      `import { DatabaseSync } from "node:sqlite";
       new DatabaseSync("/app/.data/world.sqlite").prepare("INSERT INTO agent_logs VALUES(?,?,?,?,?,?,?,?)").run(crypto.randomUUID(), ${JSON.stringify(agentId)}, ${JSON.stringify(ownerId)}, null, "status", "public", ${JSON.stringify(JSON.stringify({ emoji, label }))}, new Date().toISOString());`]);
  addStatus(aliceState.profile.id, aliceState.profile.agentId, "🍵", "Mori is steeping tea");
  addStatus(bobState.profile.id, bobState.profile.agentId, "🌿", "Fern is tending seeds");
  const poke = async (who, hash) => {
    await go(who.page, hash);
    await who.page.reload();
    await who.page.waitForSelector("section.room-stage.mood-idle");
    await who.page.click('.room-stage [data-action="poke-agent"]');
    // It has really appeared, not just received its text.
    await who.page.waitForFunction(() => getComputedStyle(document.querySelector("#agent-speech")).opacity === "1");
    return who.page.textContent("#agent-speech");
  };
  assert.equal(await poke(alice, bobRoom), "🌿 Fern is tending seeds", "Alice in Bob's room sees Bob's status");
  // Someone else's action pushes new state and redraws Alice's page; the bubble stays.
  await alice.page.evaluate(() => (window.__stage = document.querySelector(".room-stage")));
  await bob.page.evaluate(() => fetch("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "level-seen" }) }));
  await alice.page.waitForFunction(() => document.querySelector(".room-stage") !== window.__stage, null, { timeout: 2000 });
  assert.deepEqual(await alice.page.evaluate(() => { const b = document.querySelector("#agent-speech"); return [b.textContent, b.classList.contains("show")]; }), ["🌿 Fern is tending seeds", true], "the bubble survives a redraw");
  await shot(alice, "state-bubble-other-status");
  assert.equal(await poke(bob, aliceRoom), "🍵 Mori is steeping tea", "Bob in Alice's room sees Alice's status");
  assert.equal(await poke(alice, caraRoom), "Hi! Thanks for stopping by.", "no status: a greeting for a visitor");
  await shot(alice, "state-bubble-greeting");
  assert.equal(await poke(cara, caraRoom), "Hi, Cara!", "the owner is greeted by name");
  assert.equal(await poke(alice, aliceRoom), "🍵 Mori is steeping tea");
  step("room bubble", "a visitor sees the room's own status, or a visitor's greeting when it has none");

  // One clock: browsers far apart, with their own clocks in the small hours, agree with the server.
  const owner = await person(browser, "Owner in Tokyo", { timezoneId: "Asia/Tokyo" }),
    visitor = await person(browser, "Visitor in Los Angeles", { timezoneId: "America/Los_Angeles" });
  await owner.page.clock.setFixedTime(new Date("2026-11-03T17:00:00Z")); // 2 am in Tokyo.
  await visitor.page.clock.setFixedTime(new Date("2026-11-03T10:00:00Z")); // 2 am in Los Angeles.
  await signIn(owner, "alice-drill");
  await signIn(visitor, "cara-drill");
  const pair = { owner, ownerRoom: aliceRoom, visitor };
  await looksAlike({ ...pair, mood: "idle", light: "day" });
  // The refresh that follows the clock leaves a page alone while nothing changes.
  const pageStays = (who) => who.page.evaluate(() => {
    window.__figure = document.querySelector(".scene-character");
    window.__arrivals = 0;
    document.addEventListener("animationstart", (e) => { if (e.animationName === "arrive") window.__arrivals++; });
    const strip = document.querySelector(".calendar-strip");
    strip.scrollLeft = 0;
    return strip.scrollLeft;
  });
  const hasStayed = (who) => who.page.evaluate(() => ({ same: window.__figure === document.querySelector(".scene-character"), arrivals: window.__arrivals, left: document.querySelector(".calendar-strip").scrollLeft }));
  // The arrival of the page just loaded is not a replay.
  await visitor.page.waitForFunction(() => { const c = document.querySelector(".scene-character"); return c.complete && !c.getAnimations().some((a) => a.animationName === "arrive"); });
  await pageStays(visitor);
  await owner.page.waitForTimeout(31000);
  // Another session's action may push new state and redraw the page; what must not happen is
  // that the person sees it: no replayed arrival, and the calendar stays where they left it.
  const quietly = await hasStayed(visitor);
  assert.deepEqual([quietly.arrivals, quietly.left], [0, 0], "a refresh does not replay the arrival or move the calendar");
  // A real change redraws, but keeps the visitor's place and does not replay the arrival.
  await act(owner.page, "decor");
  await owner.page.click(".swatch.wall-sage");
  await owner.page.click('form[data-form="dressing"] button.primary');
  await visitor.page.waitForSelector("section.room-stage.wall-sage", { timeout: 65000 });
  const redrawn = await hasStayed(visitor);
  assert.deepEqual([redrawn.arrivals, redrawn.left], [0, 0], "a redraw keeps the calendar and does not replay the arrival");
  await shot(visitor, "clock-server-noon-visitor");
  for (const [hour, mood, light] of [[21, "idle", "night"], [23, "sleep", "night"], [0, "sleep", "night"], [7, "idle", "day"]]) {
    serverTimeAt(hour);
    await looksAlike({ ...pair, mood, light });
    if (hour === 0) {
      await shot(owner, "clock-after-midnight-owner");
      await shot(visitor, "clock-after-midnight-visitor");
    }
  }
  // The clock moves on with no reload at all.
  serverTimeAt(0);
  await visitor.page.waitForSelector("section.room-stage.mood-sleep.light-night", { timeout: 40000 });
  await owner.page.waitForSelector("section.room-stage.mood-sleep.light-night", { timeout: 40000 });
  // Night sleep turned off: awake for everyone, and the light still follows the clock.
  await go(owner.page, "#/home");
  await owner.page.reload();
  await act(owner.page, "decor");
  await owner.page.waitForSelector(`#sheet >> text=${process.env.APP_TIME_ZONE}`);
  await owner.page.uncheck('input[name="sleepAtNight"]');
  await owner.page.click('form[data-form="dressing"] button.primary');
  await owner.page.waitForSelector("#sheet", { state: "hidden" });
  await looksAlike({ ...pair, mood: "idle", light: "night" });
  await go(owner.page, "#/home");
  await act(owner.page, "decor");
  await owner.page.check('input[name="sleepAtNight"]');
  await owner.page.click('form[data-form="dressing"] button.primary');
  await owner.page.waitForSelector("#sheet", { state: "hidden" });
  await looksAlike({ ...pair, mood: "sleep", light: "night" });
  serverTimeAt(12);
  await looksAlike({ ...pair, mood: "idle", light: "day" });
  await owner.context.close();
  await visitor.context.close();
  step("one clock", "Tokyo and Los Angeles browsers agree at 21:00, 23:00, 00:00, 07:00 and 12:00 server time, with night sleep on and off");
}

// M3-B1: a visitor's photo, seen from the visitor, the owner and someone not in the conversation.
async function visitorPhotos(browser, { alice, bob, cara, aliceState }) {
  const agent = aliceState.profile.agentId,
    hi = `#/say-hi/${encodeURIComponent(agent)}`;
  const ownerBalance = (await state(alice.page)).balance;
  // Each photo below uses a real reply, and a failed try counts too.
  assert.equal((await putModel(alice.page, { visitorDailyLimit: 50 })).status, 200);
  const dataUrl = await bob.page.evaluate(() => {
    const c = Object.assign(document.createElement("canvas"), { width: 240, height: 160 }),
      g = c.getContext("2d"),
      fill = g.createLinearGradient(0, 0, 240, 160);
    fill.addColorStop(0, "#9caa83");
    fill.addColorStop(1, "#f2d48a");
    g.fillStyle = fill;
    g.fillRect(0, 0, 240, 160);
    return c.toDataURL("image/png");
  });
  const picture = { name: "garden.png", mimeType: "image/png", buffer: Buffer.from(dataUrl.split(",")[1], "base64") };
  const choose = async (who) => {
    await who.page.setInputFiles("#visitor-files", picture);
    await who.page.waitForSelector("#compose-media .compose-thumb img");
  };
  const send = async (who, text) => {
    await who.page.fill("#visitor-message", text);
    await who.page.click('form[data-form="visitor-message"] button.send-button');
    await who.page.waitForSelector(`.message.outgoing:has-text("${text}")`);
  };
  const thread = async () => (await state(bob.page)).visitorThreads.find((t) => t.agentId === agent);
  const settled = () => bob.page.waitForFunction((a) => fetch("/api/state").then((r) => r.json()).then((s) => !s.visitorThreads.find((t) => t.agentId === a).messages.some((m) => m.status === "pending")), agent, { polling: 500, timeout: 30000 });
  const status = (page, id) => page.evaluate((m) => fetch(`/api/media/${m}`).then((r) => r.status), id);

  // Choose, preview, remove, choose again, send.
  await go(bob.page, hi);
  await bob.page.waitForSelector("#visitor-files");
  assert.match(await bob.page.textContent(".chat-status"), /can read this conversation and see your photos/);
  await choose(bob);
  await bob.page.click('#compose-media [data-action="remove-image"]');
  assert.equal(await bob.page.locator("#compose-media .compose-thumb").count(), 0, "removed before sending");
  await choose(bob);
  await shot(bob, "visitor-photo-preview");
  await send(bob, "Here is my garden");
  await bob.page.waitForSelector("text=Mock saw a photo.", { timeout: 30000 });
  await bob.page.waitForFunction(() => { const i = document.querySelector(".message.outgoing .thread-photo img"); return i?.complete && i.naturalWidth > 0; });
  assert.equal(await bob.page.locator("#compose-media .compose-thumb").count(), 0, "the composer is empty after sending");
  await shot(bob, "visitor-photo-sent");
  let t = await thread();
  const first = t.messages.find((m) => m.text === "Here is my garden");
  assert.equal(first.media.length, 1);
  assert.equal(t.messages.filter((m) => m.text === "Here is my garden").length, 1, "sent once");
  const id = first.media[0];
  step("visitor photo", "choose, preview, remove, send; the mock model confirms the photo was in the request");

  // History, and who can read it.
  await bob.page.reload();
  await bob.page.waitForFunction(() => document.querySelector(".message.outgoing .thread-photo img")?.naturalWidth > 0);
  await go(alice.page, `#/dm/${encodeURIComponent(t.id)}`);
  await alice.page.reload();
  await alice.page.waitForFunction(() => document.querySelector(".owner-review .thread-photo img")?.naturalWidth > 0);
  await shot(alice, "visitor-photo-owner");
  assert.equal(await status(bob.page, id), 200);
  assert.equal(await status(alice.page, id), 200);
  assert.equal(await status(cara.page, id), 404, "someone not in the conversation cannot read it");
  assert.ok(!JSON.stringify(await state(cara.page)).includes(id), "nor learn its id");
  const taken = await cara.page.evaluate(async ([a, m]) => {
    const post = (path, body) => fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.status);
    return [await post(`/api/agents/${encodeURIComponent(a)}/visitor-thread/disclosure`, { version: 1 }), await post(`/api/agents/${encodeURIComponent(a)}/visitor-thread/messages`, { text: "mine now", media: [m], clientRequestId: "someone-elses-photo" }), await post("/api/action", { type: "post", title: "Stolen", body: "x", media: [m] })];
  }, [agent, id]);
  assert.deepEqual(taken, [200, 400, 400], "another account cannot send or post this photo");
  step("photo access", "visitor and owner can read it after a refresh; a third account gets 404 and cannot reuse the id");

  // A failed reply keeps the photo, survives a refresh, and retrying is one message.
  await go(bob.page, hi);
  await bob.page.waitForSelector("#visitor-files");
  await choose(bob);
  await send(bob, "VISITOR-FAIL-ONCE with a photo");
  await bob.page.waitForSelector(".run-error");
  await bob.page.reload();
  await bob.page.waitForSelector('.run-error [data-action="visitor-retry"]');
  await shot(bob, "visitor-photo-failed");
  await bob.page.click('.run-error [data-action="visitor-retry"]');
  await bob.page.waitForFunction(() => !document.querySelector(".run-error"));
  await settled();
  t = await thread();
  const retried = t.messages.filter((m) => m.text === "VISITOR-FAIL-ONCE with a photo");
  assert.equal(retried.length, 1, "one message after retrying");
  assert.equal(retried[0].media.length, 1);
  step("failed photo", "the error survives a refresh; retrying sends one message and keeps the photo");

  // A model that cannot see photos: the reply is honest and the message says so.
  await bob.page.waitForSelector("#visitor-files:not([disabled])");
  await choose(bob);
  await send(bob, "TEXT-ONLY-MODEL look");
  await bob.page.waitForSelector("text=Mock was told it cannot see the photo.", { timeout: 30000 });
  await bob.page.waitForSelector(".thread-photo-note:has-text('The model could not see this photo.')");
  await shot(bob, "visitor-photo-model-refused");
  await alice.page.reload();
  await alice.page.waitForSelector(".owner-review .thread-photo-note");
  step("model without vision", "asked again without the photo, told it cannot see it; both people see that note");

  // The visitor takes the first photo back: gone for everyone, the words stay.
  await settled();
  await bob.page.click(`[data-action="visitor-remove-photo"][data-id="${first.id}"]`);
  await bob.page.waitForFunction((m) => fetch(`/api/media/${m}`).then((r) => r.status === 404), id, { polling: 500 });
  assert.equal(await status(alice.page, id), 404);
  await alice.page.reload();
  await alice.page.waitForSelector('.owner-review:has-text("Here is my garden")');
  assert.equal((await state(alice.page)).agentThreads.find((x) => x.id === t.id).messages.find((m) => m.id === first.id).media.length, 0);
  step("photo removed", "the visitor takes a photo back; the file is gone for both, the words stay");

  // Phone-sized, and what the photos did not change.
  const phone = await person(browser, "Bob phone", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }),
    ownerPhone = await person(browser, "Alice phone", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await signIn(phone, "bob-drill");
  await signIn(ownerPhone, "alice-drill");
  await go(phone.page, hi);
  await phone.page.waitForSelector("#visitor-files");
  await choose(phone);
  await phone.page.waitForTimeout(300);
  assert.ok(await noSidewaysScroll(phone.page));
  await shot(phone, "phone-390-visitor-photo");
  await go(ownerPhone.page, `#/dm/${encodeURIComponent(t.id)}`);
  await ownerPhone.page.waitForSelector(".owner-review .thread-photo img");
  assert.ok(await noSidewaysScroll(ownerPhone.page));
  await shot(ownerPhone, "phone-390-visitor-photo-owner");
  await phone.context.close();
  await ownerPhone.context.close();
  step("phone-sized photos", "390 x 844: composer and the owner's view fit; viewport only, not a real phone");

  // The credits are named for what they are, and stayed the same.
  await go(alice.page, "#/home");
  await alice.page.waitForSelector('.wallet-card:has-text("Your credits")');
  await go(alice.page, "#/wallet");
  await alice.page.waitForSelector("text=They don't pay for model calls");
  await shot(alice, "credits-note");
  assert.equal((await state(alice.page)).balance, ownerBalance, "photos and replies did not touch the owner's credits");
  step("credits wording", "named as credits, separate from model costs; the balance is unchanged");
}

// M3-A: badge details and the wall, with an owner and a visitor in separate sessions.
async function growthWall(browser, { alice, bob, cara, aliceState }) {
  const agent = aliceState.profile.agentId,
    profile = `#/profile/${encodeURIComponent(agent)}`;
  const wallOf = (page) => page.evaluate(() => [...document.querySelectorAll(".badge-wall .wall-slot")].map((s) => s.dataset.badge || null));
  const growth = async (who) => (await state(who.page)).growth;
  const slot = (who, i) => who.page.click(`.badge-wall.editing [data-action="wall-slot"][data-id="${i}"]`);
  const post = (page, body) =>
    page.evaluate(async (b) => {
      const r = await fetch("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
      return { status: r.status, data: await r.json() };
    }, body);
  const quiet = (who) => who.page.waitForFunction(() => fetch("/api/state").then((r) => r.json()).then((s) => !s.runs.some((r) => ["accepted", "queued", "running", "pending"].includes(r.status))), null, { polling: 500, timeout: 30000 });

  // Real activity earns what the wall needs: Mori replies in the group until it is a Team Player.
  await go(bob.page, "#/inbox");
  await bob.page.click('a.dm-conversation:has-text("Garden club")');
  for (let i = 0; i < 6 && !(await growth(alice)).badges.find((b) => b.id === "team_player").earnedAt; i++) {
    await bob.page.waitForSelector("#group-text");
    const replies = await bob.page.locator(".agent-bubble").count();
    await bob.page.locator("#group-text").pressSequentially("@Mo");
    await bob.page.click('.mention-box button:has-text("Mori")');
    await bob.page.locator("#group-text").pressSequentially(` again ${i}`);
    await bob.page.click('form[data-form="group-send"] button.send-button');
    await bob.page.waitForFunction((n) => document.querySelectorAll(".agent-bubble").length > n, replies, { timeout: 30000 });
  }
  // Each reply to Alice is worth 2 XP, which reaches level 2 for the reward check.
  await go(alice.page, "#/chat");
  for (let i = 0; i < 10 && (await growth(alice)).level < 2; i++) {
    await alice.page.waitForSelector('form[data-form="message"] button.send-button:not([disabled])');
    await sendChat(alice.page, `Another hello ${i}`);
    await alice.page.waitForSelector(`.message.outgoing:has-text("Another hello ${i}")`);
    await quiet(alice);
    await alice.page.reload();
  }
  const earned = await growth(alice);
  const order = earned.badges.filter((b) => b.earnedAt).sort((a, b) => a.earnedAt.localeCompare(b.earnedAt)).map((b) => b.id);
  assert.deepEqual([...order].sort(), ["first_words", "team_player"], "the badges come from real activity");
  assert.ok(earned.level >= 2);
  step("earning", "real replies earn First Words, Team Player and level 2");

  // No layout saved yet: the default, the same for the owner and for a visitor.
  const fallback = [...order, ...Array(10).fill(null)];
  await go(alice.page, "#/level");
  await alice.page.waitForSelector(".badge-wall");
  assert.equal(earned.wall.custom, false);
  assert.deepEqual(await wallOf(alice.page), fallback);
  await go(cara.page, profile);
  await cara.page.reload();
  await cara.page.waitForSelector(".profile-wall .badge-wall");
  assert.deepEqual(await wallOf(cara.page), fallback);
  await shot(alice, "wall-default-owner");
  step("default wall", "an account with no saved layout shows its badges in the order earned, to everyone");

  // Details: condition, progress and time; a visitor gets the same for what was earned.
  await alice.page.click('.badge-grid [data-action="badge-detail"][data-id="first_words"]');
  await alice.page.waitForSelector("#sheet .badge-detail.earned");
  assert.match(await alice.page.textContent("#sheet"), /First Words[^]*Reply to its owner for the first time[^]*1\/1[^]*Earned/);
  await shot(alice, "badge-detail-earned");
  await act(alice.page, "close");
  await alice.page.click('.badge-grid [data-action="badge-detail"][data-id="storyteller"]');
  await alice.page.waitForSelector("#sheet .badge-detail.locked");
  assert.match(await alice.page.textContent("#sheet"), /Storyteller[^]*Share 5 public posts[^]*0\/5[^]*Not earned yet/);
  await shot(alice, "badge-detail-locked");
  await act(alice.page, "close");
  await cara.page.click('.profile-wall [data-badge="team_player"]');
  await cara.page.waitForSelector("#sheet .badge-detail.earned");
  assert.match(await cara.page.textContent("#sheet"), /Team Player[^]*5\/5[^]*Earned/);
  await act(cara.page, "close");
  step("badge details", "condition, progress and earned time; locked badges show progress so far");

  // Arranging is a preview until Save; Cancel throws it away.
  await act(alice.page, "wall-arrange");
  await slot(alice, 0);
  await slot(alice, 5);
  assert.equal((await wallOf(alice.page))[5], order[0]);
  assert.deepEqual((await growth(alice)).wall.slots, fallback, "nothing is saved before Save");
  await act(alice.page, "wall-cancel");
  assert.deepEqual(await wallOf(alice.page), fallback);

  // Move one, take one off and put it back elsewhere. Only earned badges are on offer.
  await act(alice.page, "wall-arrange");
  await slot(alice, 0);
  await slot(alice, 5);
  await slot(alice, 1);
  await act(alice.page, "wall-remove");
  await alice.page.waitForSelector(`.wall-tray [data-badge="${order[1]}"]`);
  assert.deepEqual(await alice.page.locator(".wall-tray [data-badge]").evaluateAll((all) => all.map((b) => b.dataset.badge)), [order[1]], "the tray has earned badges only");
  await shot(alice, "wall-arranging");
  await alice.page.click(`.wall-tray [data-badge="${order[1]}"]`);
  await slot(alice, 11);
  const arranged = Array(12).fill(null);
  arranged[5] = order[0];
  arranged[11] = order[1];
  await act(alice.page, "wall-save");
  await alice.page.waitForSelector("#toast:has-text('badge wall is saved')");
  assert.deepEqual(await wallOf(alice.page), arranged);
  await shot(alice, "wall-saved-owner");

  // Kept after a refresh and after signing in again; a separate session and a visitor agree.
  await alice.page.reload();
  await alice.page.waitForSelector(".badge-wall");
  assert.deepEqual(await wallOf(alice.page), arranged, "kept after a refresh");
  await go(alice.page, "#/settings");
  await alice.page.click('[data-action="logout"]');
  await alice.page.waitForSelector("#username");
  await alice.page.fill("#username", "alice-drill");
  await alice.page.fill("#password", password);
  await alice.page.click('form[data-form="auth"] button.primary');
  await alice.page.waitForSelector(".home-scene");
  await go(alice.page, "#/level");
  await alice.page.waitForSelector(".badge-wall");
  assert.deepEqual(await wallOf(alice.page), arranged, "kept after signing in again");
  await cara.page.reload();
  await cara.page.waitForSelector(".profile-wall .badge-wall");
  assert.deepEqual(await wallOf(cara.page), arranged, "the visitor sees the saved layout");
  const elsewhere = await person(browser, "Alice elsewhere", { timezoneId: "Asia/Tokyo" });
  await signIn(elsewhere, "alice-drill");
  await go(elsewhere.page, "#/level");
  await elsewhere.page.waitForSelector(".badge-wall");
  assert.deepEqual(await wallOf(elsewhere.page), arranged, "another session sees the saved layout");
  await elsewhere.context.close();
  await shot(cara, "wall-saved-visitor");
  step("wall saved", "kept after refresh and sign-in; another session and a visitor see the same layout");

  // Visitors are read-only, on the page and at the server.
  assert.equal(await cara.page.locator('[data-action="wall-arrange"], [data-action="wall-slot"], [data-action="wall-save"], [data-action="wall-reset"]').count(), 0);
  const refused = await post(cara.page, { type: "badge-wall-save", slots: arranged, id: aliceState.profile.id });
  assert.equal(refused.status, 409, "a visitor cannot place someone else's badges");
  assert.equal(refused.data.error.code, "badge_not_earned");
  for (const target of [{ ownerId: aliceState.profile.id }, { agentId: agent }]) assert.equal((await post(cara.page, { type: "badge-wall-reset", ...target })).status, 400, "a client cannot name the owner");
  assert.equal((await post(cara.page, { type: "badge-wall-reset", id: aliceState.profile.id })).status, 200, "this only ever resets the visitor's own wall");
  const unearned = [...arranged];
  unearned[0] = "storyteller";
  const notYet = await post(alice.page, { type: "badge-wall-save", slots: unearned });
  assert.equal(notYet.status, 409, "a badge not earned yet cannot be placed");
  assert.equal(notYet.data.error.code, "badge_not_earned");
  assert.deepEqual((await growth(alice)).wall.slots, arranged, "the wall has not changed");
  step("refusals", "a visitor cannot change the wall; a badge not earned yet cannot be placed, even by a direct request");

  // Rewards: once, however many times it is asked for, also at the same moment.
  await alice.page.reload();
  await alice.page.waitForSelector('[data-action="claim-reward"][data-id="2"]');
  const before = await state(alice.page);
  const claims = await alice.page.evaluate(() => Promise.all([1, 2, 3].map(() => fetch("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "claim-level-reward", level: 2 }) }).then((r) => r.status))));
  assert.deepEqual([...claims].sort(), [200, 409, 409], "only one of three requests at once is paid");
  await alice.page.reload();
  await alice.page.waitForSelector('.reward-list li.claimed');
  assert.equal(await alice.page.locator('[data-action="claim-reward"][data-id="2"]').count(), 0);
  assert.equal((await post(alice.page, { type: "claim-level-reward", level: 2 })).status, 409);
  const paid = await state(alice.page);
  assert.equal(paid.balance, before.balance + 40);
  assert.equal(paid.ledger.filter((l) => l.type === "level_reward").length, 1);
  assert.deepEqual([paid.growth.xp, paid.growth.level], [before.growth.xp, before.growth.level], "XP is untouched");
  step("rewards", "three requests at once and one more later pay 40 credits once");

  // Phone-sized viewports: the wall, arranging by tap, a badge's details, and a visitor's view.
  for (const [width, height] of [[390, 844], [360, 640]]) {
    const phone = await person(browser, `Wall ${width}`, { viewport: { width, height }, isMobile: true, hasTouch: true }),
      guest = await person(browser, `Guest ${width}`, { viewport: { width, height }, isMobile: true, hasTouch: true });
    await signIn(phone, "alice-drill");
    await signIn(guest, "cara-drill");
    await go(phone.page, "#/level");
    await phone.page.evaluate((c) => document.querySelector(c).scrollIntoView({ block: "center" }), ".badge-wall");
    assert.ok(await noSidewaysScroll(phone.page), `level page at ${width}px`);
    assert.ok(await phone.page.evaluate(() => [...document.querySelectorAll(".badge-wall .wall-slot")].every((s) => s.getBoundingClientRect().height >= 44 && s.getBoundingClientRect().width >= 44)), `wall spots are big enough to tap at ${width}px`);
    await shot(phone, `phone-${width}-wall`);
    await act(phone.page, "wall-arrange");
    await slot(phone, 5);
    await slot(phone, 2);
    await phone.page.evaluate((c) => document.querySelector(c).scrollIntoView({ block: "center" }), ".wall-buttons");
    assert.equal((await wallOf(phone.page))[2], arranged[5], "moved by tap");
    assert.ok(await noSidewaysScroll(phone.page), `arranging at ${width}px`);
    await shot(phone, `phone-${width}-wall-arranging`);
    await act(phone.page, "wall-cancel");
    await phone.page.click(`.badge-wall [data-badge="${arranged[5]}"]`);
    await phone.page.waitForSelector("#sheet .badge-detail.earned");
    await shot(phone, `phone-${width}-badge-detail`);
    await act(phone.page, "close");
    await go(guest.page, profile);
    await guest.page.evaluate((c) => document.querySelector(c).scrollIntoView({ block: "center" }), ".profile-wall");
    assert.deepEqual(await wallOf(guest.page), arranged);
    assert.ok(await noSidewaysScroll(guest.page), `visitor's view at ${width}px`);
    await shot(guest, `phone-${width}-wall-visitor`);
    await phone.context.close();
    await guest.context.close();
  }
  step("phone-sized wall", "390 x 844 and 360 x 640: wall, arranging by tap, details and the visitor's view fit; viewport only, not a real phone");

  // Reset goes back to the default for everyone.
  await act(alice.page, "wall-arrange");
  await act(alice.page, "wall-reset");
  await alice.page.waitForSelector("#toast:has-text('default layout')");
  assert.deepEqual(await wallOf(alice.page), fallback);
  assert.equal((await growth(alice)).wall.custom, false);
  await cara.page.reload();
  await cara.page.waitForSelector(".profile-wall .badge-wall");
  assert.deepEqual(await wallOf(cara.page), fallback);
  step("wall reset", "back to the default for the owner and the visitor");

  // Chinese and the dark theme.
  const zh = await person(browser, "Chinese dark", { locale: "zh-CN", colorScheme: "dark", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await signIn(zh, "alice-drill");
  await go(zh.page, "#/level");
  await zh.page.waitForSelector(".wall-heading >> text=徽章墙");
  await zh.page.evaluate((c) => document.querySelector(c).scrollIntoView({ block: "center" }), ".badge-wall");
  assert.match(await zh.page.textContent(".badge-wall"), /第一句话/);
  await shot(zh, "phone-390-wall-zh-dark");
  await zh.context.close();
  step("Chinese and dark", "the wall reads in Chinese on the dark theme");
}

let browser;
try {
  stack.compose(["build", "app"]);
  stack.up();
  step("final image running", `${stack.image} behind Caddy at ${origin}`);
  browser = await chromium.launch();
  await run(browser);
  console.log("BROWSER CHECK PASSED");
} catch (error) {
  console.error(stack.compose(["logs", "--tail", "40", "app", "caddy"], { allowFail: true }).stdout);
  const waiting = [...inFlight].filter(([r]) => !/\/api\/events$/.test(r.url())).map(([r, { who, at }]) => `${who}: ${r.method()} ${new URL(r.url()).pathname} waiting ${Math.round((Date.now() - at) / 1000)}s`);
  console.error("Requests without an answer:", waiting.length ? waiting : "none");
  if (problems.length) console.error("Page problems:", problems);
  // What each open page showed when the check stopped, also where no screenshots are kept (CI).
  for (const [i, page] of (browser?.contexts() || []).flatMap((c) => c.pages()).entries())
    console.error(`page ${i}:`, JSON.stringify(await page.evaluate(() => ({ hash: location.hash, heading: document.querySelector("h1, h2")?.textContent?.trim().slice(0, 80), step: document.querySelector(".welcome-progress")?.dataset.step, error: [...document.querySelectorAll(".form-error, .run-error")].map((e) => e.textContent.trim()).filter(Boolean).join(" | ").slice(0, 200), toast: document.querySelector("#toast.visible")?.textContent.slice(0, 200) })).catch((e) => e.message)));
  // What each open page looked like when the check stopped.
  if (shots) for (const [i, page] of (browser?.contexts() || []).flatMap((c) => c.pages()).entries()) await page.screenshot({ path: join(shots, `failed-${i}.png`) }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  stack.down();
  try { docker("image", "rm", "-f", stack.image); } catch { /* It may not have been built. */ }
}
