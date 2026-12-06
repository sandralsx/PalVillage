// A photo belongs to the post, group or visitor conversation it was chosen for, however
// late its upload comes back. Uploads are held in the browser and released by each step,
// so nothing here depends on timing. Used by browser-check.mjs.
import assert from "node:assert/strict";

// Holds matching requests until a step lets them go.
async function hold(page, pattern) {
  const held = [];
  await page.route(pattern, (route) => held.push(route));
  const next = async (n = 1) => {
    const deadline = Date.now() + 10000;
    while (held.length < n) {
      if (Date.now() > deadline) throw new Error(`no upload reached the server (${held.length} of ${n})`);
      await page.waitForTimeout(25);
    }
  };
  const settle = () => page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => setTimeout(ok))));
  const finish = async (answer) => {
    const route = held.shift();
    const done = page.waitForResponse((r) => r.request() === route.request());
    await answer(route);
    const response = await done;
    await response.finished();
    await settle();
    return response;
  };
  return {
    next,
    release: () => finish((route) => route.continue()),
    refuse: () => finish((route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { message: "Held upload refused." } }) })),
    stop: () => page.unroute(pattern),
  };
}

export async function uploadRaces({ browser, person, signIn, go, png, password, shot, visitor, visitorLogin, other, otherLogin, agentA, agentB }) {
  const page = visitor.page,
    file = { name: "race.png", mimeType: "image/png", buffer: png },
    hi = (agent) => `#/say-hi/${encodeURIComponent(agent)}`;
  // Everything wrong is listed at once, so one failure does not hide the next.
  const wrong = [];
  const expect = (label, got, want) => {
    try { assert.deepEqual(got, want); } catch { wrong.push(`${label}: got ${JSON.stringify(got)}`); }
  };
  const thumbs = (p = page, box = "#main #compose-media") => p.locator(`${box} .compose-thumb`).count();
  const state = (p = page) => p.evaluate(() => fetch("/api/state").then((r) => r.json()));
  const thread = async (agent) => (await state()).visitorThreads.find((t) => t.agentId === agent);
  const openHi = async (p, agent) => {
    await go(p, hi(agent));
    await p.waitForSelector("#visitor-files:not([disabled])", { timeout: 30000 });
  };
  const quiet = (agent) => page.waitForFunction((a) => fetch("/api/state").then((r) => r.json()).then((s) => !s.visitorThreads.find((t) => t.agentId === a)?.messages.some((m) => m.status === "pending")), agent, { polling: 300, timeout: 30000 });
  const say = async (agent, text) => {
    const sent = page.waitForRequest((r) => r.method() === "POST" && r.url().includes("/visitor-thread/messages"));
    await page.fill("#visitor-message", text);
    await page.click('form[data-form="visitor-message"] button.send-button');
    const body = (await sent).postDataJSON();
    await page.waitForSelector(`.message.outgoing:has-text("${text}")`);
    await quiet(agent);
    return body;
  };
  const uploads = await hold(page, "**/api/uploads*");
  try {
    await steps();
  } catch (error) {
    wrong.push(`stopped early: ${error.message.split("\n")[0]}`);
  }
  assert.deepEqual(wrong, [], "late uploads stay with their own draft");

  async function steps() {
  // A redraw while the file chooser is open must not lose the choice. Another session of the
  // same person changes their state, which redraws this page.
  await openHi(page, agentA);
  const before = await page.evaluate(() => (window.__messages = document.querySelector(".messages")) && true);
  const chooser = page.waitForEvent("filechooser");
  await page.click('label[title="Add a photo"]');
  const picker = await chooser;
  const elsewhere = await person(browser, "Same person elsewhere", {});
  await signIn(elsewhere, visitorLogin);
  await elsewhere.page.evaluate(() => fetch("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "level-seen" }) }));
  await page.waitForFunction(() => document.querySelector(".messages") !== window.__messages, null, { timeout: 15000 }).catch(() => wrong.push("the page did not redraw"));
  await elsewhere.context.close();
  await picker.setFiles(file);
  await uploads.next().then(() => uploads.release(), () => wrong.push("a photo chosen during a redraw was lost"));
  expect("the photo chosen during a redraw shows", await page.locator("#compose-media .compose-thumb img").count(), before ? 1 : 0);
  await page.click('#compose-media [data-action="remove-image"]').catch(() => {});

  // Chosen for A, still uploading when the person moves to B.
  await openHi(page, agentA);
  await page.setInputFiles("#visitor-files", file);
  await uploads.next();
  assert.equal(await page.locator("#compose-media .uploading").count(), 1);
  await openHi(page, agentB);
  const late = await (await uploads.release()).json();
  expect("B shows no photo chosen for A", await thumbs(), 0);
  await shot(visitor, "upload-race-other-conversation");
  const words = await say(agentB, "Only words for B");
  expect("sending in B carries no photo", words.media ?? [], []);
  expect("B's thread has no photo", (await thread(agentB)).messages.at(-2)?.media ?? (await thread(agentB)).messages.at(-1).media, []);
  const ownerSees = JSON.stringify(await state(other.page));
  expect("B's owner cannot learn the photo", ownerSees.includes(late.id), false);
  expect("B's owner cannot read the photo", await other.page.evaluate((id) => fetch(`/api/media/${id}`).then((r) => r.status), late.id), 404);

  // Moved away and back: the old upload does not come back as a draft.
  await openHi(page, agentA);
  await page.setInputFiles("#visitor-files", file);
  await uploads.next();
  await openHi(page, agentB);
  await openHi(page, agentA);
  await uploads.release();
  expect("back in A, the abandoned upload is not a draft", await thumbs(), 0);
  // A new choice there works.
  await page.setInputFiles("#visitor-files", file);
  await uploads.next();
  await uploads.release();
  expect("a new photo in A shows", await page.locator("#compose-media .compose-thumb img").count(), 1);
  await page.click('#compose-media [data-action="remove-image"]');
  expect("and can be removed", await thumbs(), 0);

  // A late failure says nothing in the other conversation.
  await page.setInputFiles("#visitor-files", file);
  await uploads.next();
  await openHi(page, agentB);
  await page.evaluate(() => document.querySelector("#toast").classList.remove("visible"));
  await uploads.refuse();
  expect("a late failure shows no message in B", await page.evaluate(() => document.querySelector("#toast").classList.contains("visible")), false);
  expect("a late failure leaves B's draft alone", await thumbs(), 0);

  // B has its own upload under way when A's comes back. Only B's counts.
  await openHi(page, agentA);
  await page.setInputFiles("#visitor-files", file);
  await uploads.next();
  await openHi(page, agentB);
  await page.setInputFiles("#visitor-files", file);
  await uploads.next(2);
  await uploads.release();
  expect("A's late upload does not fill B's slot", [await thumbs(), await page.locator("#compose-media .uploading").count()], [1, 1]);
  const own = await (await uploads.release()).json();
  expect("B shows only its own photo", await page.locator("#compose-media .compose-thumb img").count(), 1);
  const mine = await say(agentB, "My own photo for B");
  expect("B sends only its own photo", mine.media, [own.id]);

  // A message sent in B finishes after the person moved to A: A's draft is left alone.
  const sending = await hold(page, "**/visitor-thread/messages");
  await page.fill("#visitor-message", "Sent, then moved on");
  await page.click('form[data-form="visitor-message"] button.send-button');
  await sending.next();
  await openHi(page, agentA);
  await page.setInputFiles("#visitor-files", file);
  await uploads.next();
  await uploads.release();
  await page.fill("#visitor-message", "Still writing to A");
  await sending.release();
  await sending.stop();
  expect("A's words survive B's send finishing", await page.inputValue("#visitor-message"), "Still writing to A");
  expect("A's photo survives B's send finishing", await thumbs(), 1);
  await page.click('#compose-media [data-action="remove-image"]');
  await page.fill("#visitor-message", "");
  await quiet(agentB);

  // Two groups.
  const makeGroup = async (name) => {
    const before = new Set((await state()).groups.map((g) => g.id));
    await page.evaluate((n) => fetch("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "group-create", name: n }) }), name);
    return (await state()).groups.find((g) => !before.has(g.id)).id;
  };
  const one = await makeGroup("Race one"),
    two = await makeGroup("Race two");
  const openGroup = async (id) => {
    await go(page, `#/group/${id}`);
    await page.waitForSelector(`form[data-form="group-send"]`);
    await page.waitForFunction((g) => location.hash === `#/group/${g}` && document.querySelector("#group-files"), id);
  };
  await openGroup(one);
  await page.setInputFiles("#group-files", file);
  await uploads.next();
  await openGroup(two);
  await uploads.release();
  expect("the second group shows no photo chosen for the first", await thumbs(), 0);
  await page.fill("#group-text", "Only words in two");
  await page.click('form[data-form="group-send"] button.send-button');
  await page.waitForSelector('.group-msg:has-text("Only words in two")');
  const inTwo = await page.evaluate((g) => fetch(`/api/groups/${g}`).then((r) => r.json()), two);
  expect("the second group's message carries no photo", inTwo.messages.at(-1).media, []);

  // A post started on a group page: each draft keeps to its own box.
  await openGroup(one);
  await page.setInputFiles("#group-files", file);
  await uploads.next();
  await page.click('[data-action="compose"]');
  await page.waitForSelector("#sheet #compose-files");
  await uploads.release();
  expect("the group's photo stays in the group's draft", [await thumbs(), await thumbs(page, "#sheet #compose-media")], [1, 0]);
  await page.setInputFiles("#sheet #compose-files", file);
  await uploads.next();
  await uploads.release();
  expect("the post's photo stays in the post's draft", [await thumbs(), await thumbs(page, "#sheet #compose-media")], [1, 1]);
  // Closing the post and starting again drops an upload still under way.
  await page.setInputFiles("#sheet #compose-files", file);
  await uploads.next();
  await page.click('#sheet [data-action="close"]');
  await page.click('[data-action="compose"]');
  await page.waitForSelector("#sheet #compose-files");
  await uploads.release();
  expect("a new post starts empty", await thumbs(page, "#sheet #compose-media"), 0);
  await page.click('#sheet [data-action="close"]');
  await uploads.stop();

  // The session runs out while a photo uploads in a group, and another member signs in
  // on the same page and opens that group.
  const otherId = (await state(other.page)).profile.id;
  const both = await page.evaluate((id) => fetch("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "group-create", name: "Race shared", invitees: [id] }) }).then((r) => r.json()), otherId);
  const sharedGroup = both.groups.find((g) => g.name === "Race shared").id;
  const invite = (await state(other.page)).groupInvites.find((i) => i.groupId === sharedGroup);
  expect("the other person joins", await other.page.evaluate((id) => fetch("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "group-invite-respond", id, decision: "accept" }) }).then((r) => r.status), invite.id), 200);
  const shared = await person(browser, "Shared browser", {});
  await signIn(shared, visitorLogin);
  const sharedUploads = await hold(shared.page, "**/api/uploads*");
  await go(shared.page, `#/group/${sharedGroup}`);
  await shared.page.waitForSelector("#group-files");
  await shared.page.setInputFiles("#group-files", file);
  await sharedUploads.next();
  // The group's next refresh finds the session gone and shows the sign-in page.
  await shared.context.clearCookies();
  await shared.page.waitForSelector("#username");
  await shared.page.fill("#username", otherLogin);
  await shared.page.fill("#password", password);
  await shared.page.click('form[data-form="auth"] button.primary');
  await shared.page.waitForSelector("#main:not(.auth-layout)");
  await go(shared.page, `#/group/${sharedGroup}`);
  await shared.page.waitForSelector("#group-files");
  await sharedUploads.release();
  await sharedUploads.stop();
  expect("the next account sees none of the last one's photos", await thumbs(shared.page), 0);
  await shared.context.close();

  // The note is there for someone who accepted the notice long ago.
  await openHi(page, agentA);
  expect("the composer says where photos go", /sent to .+'s model service/.test(await page.textContent(".visitor-photo-note").catch(() => "")), true);
  }
}
