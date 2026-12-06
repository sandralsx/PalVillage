// Builds the final image and uses it the way deploy/compose.yml runs it:
//   node deploy/verify/image-check.mjs
// Needs Docker with Compose and network access for base images. Removes its
// containers and volumes when done. CI runs this.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { Stack, chat, counts, docker, fingerprint, repoDir, seedWorld, step } from "./lib.mjs";

const stack = new Stack("ilands-image-check");
stack.image = `ilands-independent:check-${process.pid}`;
try {
  stack.compose(["build", "app"]);
  step("image built", stack.image);

  // Package contents: every runtime module in, nothing private or for testing.
  const listed = docker("run", "--rm", "--entrypoint", "sh", stack.image, "-c", "cd /app && ls -A && echo --- && ls -A .data | wc -l && find . -name '*.test.*' -o -name 'qa-*' -o -name '.env*' -o -name 'master.key' -o -name '*.sqlite*' | wc -l"),
    [names, tail] = listed.split("---"),
    files = names.trim().split(/\s+/),
    [dataFiles, unwanted] = tail.trim().split(/\s+/).map(Number),
    wanted = readdirSync(repoDir).filter((f) => f.endsWith(".mjs") && !f.includes(".test.") && !f.startsWith("qa-"));
  for (const f of [...wanted, "package.json", "client"]) assert.ok(files.includes(f), `${f} is in the image`);
  for (const f of ["deploy", "tools", "output", ".git", "README.md", "ROADMAP.md"]) assert.ok(!files.includes(f), `${f} is not in the image`);
  assert.equal(dataFiles, 0, "the image carries no data");
  assert.equal(unwanted, 0, "no tests, QA scripts, env files, keys or databases");
  step("image contents", `${wanted.length} runtime modules, no tests or private files`);

  stack.up();
  step("started", "app reported healthy, Caddy answers on HTTPS");

  // The running container: who it is and where it can write.
  const app = stack.compose(["ps", "-q", "app"]).stdout,
    inspected = JSON.parse(docker("inspect", app))[0];
  assert.equal(inspected.HostConfig.ReadonlyRootfs, true);
  assert.ok(Object.keys(inspected.HostConfig.Tmpfs || {}).includes("/tmp"));
  assert.equal(stack.exec("id -u"), "1000");
  assert.equal(stack.exec("id -un"), "node");
  assert.equal(stack.exec("cat /proc/1/status | awk '/^Uid:/ {print $2}'"), "1000", "the server process is not root");
  for (const path of ["/app/written", "/app/client/written", "/etc/written", "/var/tmp/written"]) assert.equal(stack.compose(["exec", "-T", "app", "touch", path], { allowFail: true }).status === 0, false, `${path} is read-only`);
  stack.exec("touch /tmp/written /app/.data/written && rm /tmp/written /app/.data/written");
  assert.equal(stack.exec("stat -c '%U %a' /app/.data"), "node 700");
  for (const secret of ["master.key", "owner-setup.code", "world.sqlite"]) assert.equal(stack.exec(`stat -c '%a' /app/.data/${secret}`), "600", `${secret} is private`);
  step("runtime limits", "uid 1000, read-only root, writable /tmp and data volume, private files 600");

  const home = await stack.api("/");
  assert.equal(home.status, 200);
  assert.match(home.headers["content-type"], /text\/html/);
  assert.equal((await stack.api("/app.js")).status, 200);
  assert.equal((await stack.api("/api/health")).data.ok, true);
  step("static files and health", "served through Caddy");

  const world = await seedWorld(stack, { label: "image" });
  const event = await stack.firstEvent(world.owner.cookie);
  assert.match(event.type, /text\/event-stream/);
  step("live updates", "first SSE event reached the client through Caddy");

  // Backup and the restore check, which needs the writable /tmp.
  const made = await stack.api("/api/admin/backup", { cookie: world.owner.cookie, body: {} });
  assert.equal(made.status, 201);
  assert.equal(made.data.backup.ok, true);
  const drill = await stack.api("/api/admin/restore-drill", { cookie: world.owner.cookie, body: {} });
  assert.equal(drill.data.ok, true, JSON.stringify(drill.data));
  assert.equal(drill.data.apiKeysChecked, 1);
  const cli = JSON.parse(stack.exec("node restore-check.mjs /app/.data/backups"));
  assert.equal(cli.ok, true);
  assert.equal(stack.exec("ls /tmp | wc -l"), "0", "the restore check cleans up after itself");
  step("backup and restore check", `${cli.tables} tables, ${cli.rows} rows, ${cli.apiKeysChecked} saved key decrypted`);

  const before = await fingerprint(stack, world);
  stack.compose(["restart", "app"]);
  stack.up();
  assert.deepEqual(await fingerprint(stack, world), before);
  await chat(stack, world.owner, "Still there after the restart?", "image-chat-restart");
  step("restart", `${counts(before)} kept; chat still works`);
  console.log("IMAGE CHECK PASSED");
} catch (error) {
  console.error(stack.compose(["logs", "--tail", "60", "app"], { allowFail: true }).stdout);
  throw error;
} finally {
  stack.down();
  try { docker("image", "rm", "-f", stack.image); } catch { /* It may not have been built. */ }
}
