// A local OpenAI-compatible model for container checks, started inside the app
// container: plain http is only accepted for loopback model addresses. It only
// answers the disposable test key, so a reply also proves the key was decrypted.
import { createServer } from "node:http";

const mockReply = "Mock reply from the container check.";
let failedOnce = false,
  visitorFailedOnce = false,
  slowedOnce = false;
createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (req.headers.authorization !== "Bearer disposable-test-model-key") {
    res.writeHead(401, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "wrong key" } }));
  }
  const usage = { prompt_tokens: 9, completion_tokens: 7, total_tokens: 16 };
  // Says whether the photo really arrived, and can act as a model that refuses photos.
  const latest = JSON.parse(raw).messages.at(-1).content,
    photo = Array.isArray(latest) && latest.some((p) => p.type === "image_url" && p.image_url.url.startsWith("data:image/")),
    words = JSON.stringify(latest);
  if (photo && words.includes("TEXT-ONLY-MODEL")) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "image_url is not supported by this model" } }));
  }
  if (words.includes("VISITOR-FAIL-ONCE") && !visitorFailedOnce) {
    visitorFailedOnce = true;
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "mock failure" } }));
  }
  const content = JSON.stringify({ reply: photo ? "Mock saw a photo." : words.includes("cannot view images") ? "Mock was told it cannot see the photo." : mockReply });
  // Lets a check see a failed reply and its retry: the first such request fails.
  if (raw.includes("FAIL-ONCE") && !failedOnce) {
    failedOnce = true;
    res.writeHead(500, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "mock failure" } }));
  }
  if (raw.includes("TAKE-YOUR-TIME") && !slowedOnce) {
    slowedOnce = true;
    await new Promise((ok) => setTimeout(ok, 4000));
  }
  if (!JSON.parse(raw).stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ choices: [{ message: { content } }], usage }));
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (let i = 0; i < content.length; i += 8) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(i, i + 8) } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage })}\n\n`);
  res.end("data: [DONE]\n\n");
}).listen(8080, "127.0.0.1");
