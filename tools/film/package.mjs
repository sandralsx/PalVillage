// Puts the films, homepage, engineering notes, talks and screenshots in one
// folder that works offline and on any machine.
//   node tools/film/package.mjs [--out <dir>]
// Run record.mjs main, talent and backup first; their output is read from output/film.
// It only ever replaces a folder it made itself (it holds the marker file).
import { mkdir, copyFile, readFile, writeFile, rm, rename, readdir, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve, dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url)),
  root = resolve(here, "../.."),
  film = join(root, "output/film"),
  docs = join(root, "docs/demo"),
  marker = ".a-living-world-package";
const args = process.argv.slice(2);
const out = resolve(args.includes("--out") ? args[args.indexOf("--out") + 1] : join(root, "../../deliverables/a-living-world-demo"));
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

// Never the source tree or a folder that contains it; never someone else's folder.
if (out === root || !relative(out, root).startsWith("..")) fail(`Refusing ${out}: it is the source repository or contains it.`);
if (existsSync(out) && (await readdir(out)).length && !existsSync(join(out, marker))) fail(`Refusing ${out}: it is not empty and was not made by this script (no ${marker}).`);

// Everything the package needs, checked before anything is changed.
const names = { main: "main", talent: "talent", backup: "full-run" };
const shots = { remember: "main-03-remember", create: "main-04-create", feedback: "main-05-feedback", change: "main-06-change", trace: "main-07-trace", "talent-plan": "talent-03-plan", "talent-revise": "talent-04-revise", "full-run-fail": "backup-05-fail", collections: "talent-05-keep" };
const loop = [["loop-remember", "main-03-remember", "860:592:900:180"], ["loop-create", "main-04-create", "860:592:900:330"], ["loop-feedback", "main-05-feedback", "860:592:900:250"], ["loop-change", "main-07-trace", "620:426:935:250"]];
const frames = [["main-07-trace", "films/poster-product.jpg"], ["talent-03-plan", "screenshots/talent-plan-frame.jpg"], ["backup-05-fail", "screenshots/full-run-frame.jpg"]];
const docFiles = ["PRESENTATION.md", "RUNBOOK.md", "TALK-PRODUCT-3MIN.md", "TALK-TECH-8MIN.md", "RECORDING-CHECKLIST.md", "VERIFICATION-D1.md", "VERIFICATION-D2.md", "VERIFICATION-D3.md", "VERIFICATION-D4.md", "ENGINEERING.md", "architecture.svg", "D2-TASK.md", "D4-TASK.md"];
const needed = [
  ...Object.keys(names).flatMap((f) => [`${f}.mp4`, `${f}.json`, `${f}.zh.srt`, `${f}.en.srt`].map((n) => join(film, n))),
  ...[...Object.values(shots), "main-01-title", ...loop.map((l) => l[1]), ...frames.map((f) => f[0])].map((s) => join(film, "shots", `${s}.png`)),
  ...docFiles.map((f) => join(docs, f)),
  join(docs, "screens-d2"),
  join(docs, "site/index.html"),
  join(docs, "site/START-HERE.md"),
  join(root, "client/assets/characters/fox.png"),
];
const missing = needed.filter((f) => !existsSync(f));
if (missing.length) fail(`Missing inputs (record the films first):\n  ${missing.map((f) => relative(root, f)).join("\n  ")}`);

// Built next to the target, then swapped in.
const build = `${out}.building-${process.pid}`;
await rm(build, { recursive: true, force: true });
for (const dir of ["films", "screenshots/frames", "docs"]) await mkdir(join(build, dir), { recursive: true });
const ffmpeg = (...a) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...a]);

const filmInfo = {};
for (const [from, to] of Object.entries(names)) {
  const base = join(build, "films", `A-Living-World-${to}`);
  await copyFile(join(film, `${from}.mp4`), `${base}.mp4`);
  const info = JSON.parse(await readFile(join(film, `${from}.json`), "utf8"));
  filmInfo[to] = { seconds: info.seconds, recordedAt: info.recordedAt, recordedFrom: info.source || "not noted (recorded before record.mjs kept the commit)" };
  await copyFile(join(film, `${from}.json`), `${base}.json`);
  for (const lang of ["zh", "en"]) {
    const srt = await readFile(join(film, `${from}.${lang}.srt`), "utf8");
    await writeFile(`${base}.${lang}.srt`, srt);
    // Players that want WebVTT: a header, and dots in the times.
    await writeFile(`${base}.${lang}.vtt`, "WEBVTT\n\n" + srt.replace(/(\d\d:\d\d:\d\d),(\d\d\d)/g, "$1.$2"));
  }
}
ffmpeg("-i", join(film, "shots/main-01-title.png"), "-q:v", "2", join(build, "films/poster.jpg"));
// Key screenshots show just the app window; whole frames are under frames/.
for (const [to, from] of Object.entries(shots)) ffmpeg("-i", join(film, "shots", `${from}.png`), "-vf", "crop=1216:800:600:112", join(build, "screenshots", `${to}.png`));
// The homepage's loop cards: close-ups (w:h:x:y in the 1920×1080 frame).
for (const [to, from, crop] of loop) ffmpeg("-i", join(film, "shots", `${from}.png`), "-vf", `crop=${crop}`, join(build, "screenshots", `${to}.png`));
for (const [from, to] of frames) ffmpeg("-i", join(film, "shots", `${from}.png`), "-q:v", "2", join(build, to));
await copyFile(join(root, "client/assets/characters/fox.png"), join(build, "screenshots/fox.png"));
for (const name of (await readdir(join(film, "shots"))).filter((n) => /^(main|talent|backup)-.*\.png$/.test(n))) await copyFile(join(film, "shots", name), join(build, "screenshots/frames", name));

// The docs keep their own folder layout, so their links work in the package too.
await copyFile(join(docs, "site/index.html"), join(build, "index.html"));
await copyFile(join(docs, "site/START-HERE.md"), join(build, "START-HERE.md"));
for (const f of docFiles) await copyFile(join(docs, f), join(build, "docs", f));
await cp(join(docs, "screens-d2"), join(build, "docs/screens-d2"), { recursive: true });

const git = (...a) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();
await writeFile(join(build, "manifest.json"), JSON.stringify({ title: "A Living World — demo package", packagedAt: new Date().toISOString(), packagedFrom: { commit: git("rev-parse", "--short", "HEAD"), uncommittedChanges: git("status", "--porcelain", "--untracked-files=no") !== "" }, films: filmInfo, mode: "replay", narration: false }, null, 2) + "\n");
await writeFile(join(build, marker), "Made by tools/film/package.mjs. Running it again replaces this folder.\n");

// Every local link in the package must resolve inside it.
async function files(dir) {
  const list = [];
  for (const e of await readdir(dir, { withFileTypes: true })) list.push(...(e.isDirectory() ? await files(join(dir, e.name)) : [join(dir, e.name)]));
  return list;
}
const broken = [];
for (const file of (await files(build)).filter((f) => /\.(md|html)$/.test(f))) {
  const text = await readFile(file, "utf8");
  const links = file.endsWith(".html") ? [...text.matchAll(/(?:src|href|poster)="([^"]+)"/g)].map((m) => m[1]) : [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  for (const link of links) {
    if (/^(https?:|mailto:|#|data:)/.test(link)) continue;
    const target = resolve(dirname(file), decodeURIComponent(link.split("#")[0]));
    if (!target.startsWith(build + sep) || !existsSync(target)) broken.push(`${relative(build, file)} → ${link}`);
  }
}
if (broken.length) {
  await rm(build, { recursive: true, force: true });
  fail(`Broken links in the package (nothing was replaced):\n  ${broken.join("\n  ")}`);
}

if (existsSync(out)) await rm(out, { recursive: true, force: true });
await rename(build, out);
const size = execFileSync("du", ["-sh", out], { encoding: "utf8" }).split("\t")[0];
console.log(`Package in ${out} (${size}), links checked.`);
