// Server messages people can see: errors from fail(…) and notification texts.
import { readFileSync, readdirSync } from "node:fs";
import { literals, runs } from "./i18n-report.mjs";
export function serverStrings() {
  const set = new Set();
  const dir = new URL("../", import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".mjs") && !f.includes(".test."))) {
    const src = readFileSync(new URL(file, dir), "utf8");
    for (const parts of literals(src)) {
      for (const run of runs(parts)) {
        // Sentences and titles: start with a capital, contain a space.
        if (/^[A-Z{][^]*\s/.test(run) && !/SELECT|INSERT|UPDATE|DELETE|CREATE|PRAGMA|^\{0\}$|You are |Return one JSON|JSON object/.test(run)) set.add(run);
      }
    }
  }
  return [...set].sort();
}
if (process.argv[1] === new URL(import.meta.url).pathname) console.log(serverStrings().join("\n"));
