import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generate, darkColor } from "./tools/dark-theme.mjs";
import { createTranslator } from "./client/i18n-core.js";
import zhCN from "./client/locales/zh-CN.js";
import { englishStrings } from "./tools/i18n-report.mjs";
import { serverStrings } from "./tools/server-strings.mjs";

const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
};

test("dark.css is generated from the current styles.css", () => {
  assert.equal(readFileSync(new URL("./client/dark.css", import.meta.url), "utf8"), generate(), "run: node tools/dark-theme.mjs");
});

test("dark colours keep text readable", () => {
  const bg = "#121314", card = darkColor("#fff");
  assert.ok(contrast(darkColor("#333437"), bg) >= 7, "body text");
  assert.ok(contrast(darkColor("#333437"), card) >= 7, "text on cards");
  assert.ok(contrast(darkColor("#858783"), bg) >= 4.5, "muted text");
  assert.ok(contrast(darkColor("#757d68"), darkColor("#eeefe8")) >= 4.5, "chat bubbles");
  assert.ok(luminance(card) < 0.05 && luminance(darkColor("#fafaf8")) < 0.05, "light surfaces become dark");
  const css = generate();
  assert.match(css, /:root\[data-theme="dark"\] \{\n  --bg: #121314;/);
  assert.doesNotMatch(css, /\.home-scene\.wall-linen:before \{/, "scene artwork keeps its colours");
});

test("Chinese translations match whole phrases and keep values", () => {
  const tr = createTranslator(zhCN);
  assert.equal(tr.lookup("Settings"), "设置");
  assert.equal(tr.lookup("Say hi to Mori"), "和 Mori 打招呼");
  assert.equal(tr.lookup("3 members · expires 10/26/2026"), "3 位成员 · 10/26/2026 到期", "a captured word is translated too");
  assert.equal(tr.lookup("Settings and more"), null, "only whole phrases");
  assert.equal(tr.lookup("2 unread Likes & saves"), "2 条未读 赞和收藏");
  // A translation is final: translating it again changes nothing (no ping-pong in the page).
  for (const value of Object.values(zhCN)) {
    const again = tr.lookup(value);
    assert.ok(again === null || again === value, `"${value}" would be translated again to "${again}"`);
  }
  for (const [key, value] of Object.entries(zhCN)) {
    assert.ok(typeof value === "string" && value.trim(), `empty translation for ${key}`);
    const names = (s) => new Set(s.match(/\{[A-Za-z0-9_]+\}/g) || []);
    for (const n of names(value)) assert.ok(names(key).has(n), `"${key}" → "${value}" uses ${n}`);
  }
});

test("almost all interface text has a Chinese translation", () => {
  const tr = createTranslator(zhCN);
  // Sentences people read (not selectors, MIME types or IDs).
  const readable = (s) => /^[A-Z✧✨✿☾✎🎁🔥📎+(]/.test(s) && /[a-z]{2}/.test(s) && !/^(POST|GET|PUT|Content-|Escape|Enter|Tab|NotAllowedError|AbortError)/.test(s);
  const client = englishStrings().filter(readable);
  const missing = client.filter((s) => !tr.has(s));
  assert.ok(missing.length / client.length < 0.03, `untranslated (${missing.length}/${client.length}):\n${missing.join("\n")}`);
  const errors = serverStrings().filter((s) => /^(This|You|Your|Only|Choose|Use|Please|The|A|Wait|Enter|Configure)\b/.test(s) && !/APP_ORIGIN|HOST|Usage:|QA:|JSON object|Take one|Return one|#writing|little garden|little story|made my day/.test(s));
  const serverMissing = errors.filter((s) => !tr.has(s));
  assert.ok(serverMissing.length / errors.length < 0.1, `server messages untranslated:\n${serverMissing.join("\n")}`);
});
