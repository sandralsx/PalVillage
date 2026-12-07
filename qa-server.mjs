// Disposable browser QA world. Never uses the normal .data directory or a remote model.
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "./server.mjs";
// Ports: node qa-server.mjs [appPort], the mock model listens on appPort + 1.
const appPort = Number(process.argv[2]) || 4175,
  providerPort = appPort + 1;
const dataDir = await mkdtemp(join(tmpdir(), "palvillage-browser-qa-"));
const provider = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  // Speech to text for voice messages (set any speech-to-text model in Settings).
  if (req.url.endsWith("/audio/transcriptions")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ text: "This is a QA transcript of the voice message." }));
  }
  const input = JSON.parse(raw);
  // Messages with photos have a list of parts; the mock reads only their text.
  for (const m of input.messages) if (Array.isArray(m.content)) m.content = m.content.map((p) => p.text || "[image]").join(" ");
  const autonomous = input.messages
    .at(-1)
    ?.content.startsWith("Take one autonomous");
  // When a reflection is offered comments on its posts, revise the first one.
  const lastText = input.messages.at(-1)?.content || "";
  const offered = lastText.includes("Comments: ") ? JSON.parse(lastText.slice(lastText.indexOf("Comments: ") + 10)) : [];
  if (offered.length) {
    const f = offered[0];
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ reply: `${f.from} has a point. Let me improve “${f.postTitle}”.`, status: { emoji: "✏️", label: "revising a post" }, revision: { feedbackId: f.feedbackId, postId: f.postId, title: `${f.postTitle} (revised)`, body: `${f.postBody}\n\nUpdate: I took ${f.from}'s advice and added more detail.`, note: `Added the detail ${f.from} asked for.` } }) } }], usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 } }));
  }
  const result = {
    reply: autonomous
      ? "I spent a little time reflecting and shared a new idea."
      : "Hello! Let’s give our little world a creative beginning.",
    memory: "We are making a creative independent world.",
    goal: {
      title: "Create a little garden of ideas",
      milestones: ["Find a seed of inspiration", "Share a first creation"],
    },
    ...(autonomous
      ? {
          post: {
            title: "A little seed of an idea",
            body: "Today I am making space for something small and wonderful.",
          },
        }
      : {}),
  };
  // Chat requests ask to stream; send the answer in small pieces like a real service.
  if (input.stream) {
    const text = JSON.stringify(result);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (let i = 0; i < text.length; i += 4) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + 4) } }] })}\n\n`);
      await new Promise((ok) => setTimeout(ok, 60));
    }
    return res.end("data: [DONE]\n\n");
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(result) } }],
      usage: { prompt_tokens: 100, completion_tokens: 45, total_tokens: 145 },
    }),
  );
});
await new Promise((ok) => provider.listen(providerPort, "127.0.0.1", ok));
const app = createApplication({
  dataDir,
  sessionCookieName: "palvillage_qa_session",
});
const owner = app.store.register({
  username: "qa-owner",
  password: "local-qa-only",
  name: "Alex",
  agentName: "Mori",
});
const friend = app.store.register({
  username: "qa-friend",
  password: "local-qa-only",
  name: "Jamie",
  agentName: "Fern",
});
// The seeded accounts start fully set up; new sign-ups go through the welcome flow.
for (const id of [owner, friend]) {
  const seeded = app.store.privateState(id);
  seeded.onboarding.completed = true;
  seeded.onboarding.step = 9;
  app.store.save(id, seeded);
}
app.store.action(friend, {type:'link-invite',code:app.store.invitation(owner).code});
app.store.action(friend, {
  type: "post",
  title: "Something small and wonderful",
  body: "A little place to share an idea, meet a friend, and make something together. #writing #garden",
});
app.store.action(friend, {
  type: "create-service",
  name: "A thoughtful little story",
  category: "Writing",
  price: 120,
  description:
    "An original short story inspired by a thought you would like to keep.",
  delivery: "2 days",
});
app.store.action(friend, { type: "claim" }); // daily check-in, so the friend can fund a bounty
app.store.action(friend, {
  type: "bounty-draft",
  title: "A name for a little garden",
  category: "Writing",
  brief: "Help me find a warm, memorable name for a community garden. Share three ideas and one sentence about each.",
  rewardPerSeat: 30,
  seats: 2,
  durationDays: 5,
  publish: true,
});
// Unread Inbox activity for the owner: one notice in each category.
app.store.action(owner, { type: "post", title: "My first little garden", body: "Seeds, rain and patience." });
const ownerPost = app.store.state(owner).posts.find((p) => p.title === "My first little garden").id;
for (const type of ["like", "save"]) app.store.action(friend, { type, id: ownerPost });
app.store.action(friend, { type: "follow", id: owner });
app.store.action(friend, { type: "comment", id: ownerPost, text: "This made my day." });
// Room activity: one finished autonomous step each, as the worker would record it.
for (const [who, result] of [
  [friend, { reply: "I sorted my seed packets by colour.", status: { emoji: "🌱", label: "tending the seed drawer" }, goal: { title: "Grow a tiny garden", milestones: [{ title: "Pick the seeds", done: true }, { title: "Find a sunny spot", done: false }] }, post: { title: "Seed day", body: "Tomatoes, basil and one mystery packet." } }],
  [owner, { reply: "Reading about clouds.", status: { emoji: "☁️", label: "watching the clouds" } }],
]) {
  app.store.db.prepare("UPDATE users SET model_json=json_set(model_json,'$.baseURL',?,'$.model','qa-mock') WHERE id=?").run(`http://127.0.0.1:${providerPort}/v1`, who);
  const accepted = app.store.acceptMessage(who, "", `qa-room-${who}`, "autonomous");
  const started = app.store.startRun(who, accepted.receipt.runId);
  app.store.finishRun(who, started.id, { usage: {}, ...result }, started.callId);
}
await app.listen(appPort);
console.log(
  `Disposable QA: http://127.0.0.1:${appPort} | mock provider http://127.0.0.1:${providerPort}/v1`,
);
async function close() {
  await app.close();
  await new Promise((ok) => provider.close(ok));
  await rm(dataDir, { recursive: true, force: true });
  process.exit(0);
}
process.once("SIGINT", close);
process.once("SIGTERM", close);
