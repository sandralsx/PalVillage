// Lists English interface text in the client that has no translation yet
// (MEDIA-I18N-DESIGN.md §2). `node tools/i18n-report.mjs [locale] [--all]`.
// Text runs are read from string and template literals: tags split runs,
// ${…} that render text become {0}, {1}…, and ${…} that render markup split.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const sources = ["app.js", "invite.js", "onboarding-options.js", "room-props.js"];

// Returns the literal strings in JS source, with template expressions marked.
export function literals(src) {
  const out = [];
  let i = 0;
  const prevSignificant = (k) => {
    while (k >= 0 && /\s/.test(src[k])) k--;
    return src[k] ?? "";
  };
  function readTemplate() {
    // src[i] === "`"
    i++;
    let text = "";
    const parts = [];
    while (i < src.length && src[i] !== "`") {
      if (src[i] === "\\") {
        text += src.slice(i, i + 2);
        i += 2;
      } else if (src[i] === "$" && src[i + 1] === "{") {
        const start = i + 2;
        i = skipExpression(start);
        parts.push(text, { expr: src.slice(start, i - 1) });
        text = "";
      } else text += src[i++];
    }
    i++;
    parts.push(text);
    out.push(parts);
  }
  function readQuoted(q) {
    let text = "";
    i++;
    while (i < src.length && src[i] !== q) {
      if (src[i] === "\\") {
        text += src.slice(i, i + 2);
        i += 2;
      } else text += src[i++];
    }
    i++;
    out.push([text]);
  }
  // Skips a ${…} expression, reading nested literals; returns index after "}".
  function skipExpression(k) {
    let depth = 1;
    i = k;
    while (i < src.length && depth) {
      const ch = src[i];
      if (ch === "`") readTemplate();
      else if (ch === '"' || ch === "'") readQuoted(ch);
      else if (ch === "{") depth++, i++;
      else if (ch === "}") depth--, i++;
      else if (ch === "/" && src[i + 1] === "/") i = src.indexOf("\n", i);
      else if (ch === "/" && /[(,=:[!&|?{};]/.test(prevSignificant(i - 1))) skipRegex();
      else i++;
    }
    return i;
  }
  function skipRegex() {
    i++;
    let cls = false;
    while (i < src.length) {
      const ch = src[i];
      if (ch === "\\") i += 2;
      else if (ch === "[") cls = true, i++;
      else if (ch === "]") cls = false, i++;
      else if (ch === "/" && !cls) {
        i++;
        break;
      } else i++;
    }
  }
  while (i < src.length) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "/") i = src.indexOf("\n", i) < 0 ? src.length : src.indexOf("\n", i);
    else if (ch === "/" && src[i + 1] === "*") i = src.indexOf("*/", i) + 2;
    else if (ch === "`") readTemplate();
    else if (ch === '"' || ch === "'") readQuoted(ch);
    else if (ch === "/" && /[(,=:[!&|?{};]|^$/.test(prevSignificant(i - 1))) skipRegex();
    else i++;
  }
  return out;
}

// An expression renders markup when it calls a markup helper or holds a tag.
const markupExpr = /^\s*(icon|button|avatar|image|empty|unreadBadge|richText|postCard|pendingBubble|propsMarkup|navIcon|[a-z]+Markup|[a-z]+Card|[a-z]+List|[a-z]+Row|[a-z]+Html)\s*\(|<|\.join\(/;
const decode = (s) => s.replace(/\\n/g, "\n").replace(/\\(["'`\\$])/g, "$1").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

// Text runs as they would appear in one DOM text node or attribute.
export function runs(parts) {
  let n = 0,
    joined = "";
  for (const part of parts)
    joined += typeof part === "object" ? (markupExpr.test(part.expr) ? "\u0001" : `{${n++}}`) : part;
  const found = [];
  // Attribute values that people read are runs of their own.
  for (const m of joined.matchAll(/\b(?:placeholder|aria-label|title|alt)="([^"\u0001]*)"/g)) found.push(m[1]);
  // A literal that starts inside a tag (class="${x} y">Text) skips to its end.
  if (/^[^<]*=\s*"[^<]*>/.test(joined)) joined = joined.slice(joined.indexOf(">") + 1);
  joined = joined.replace(/\s[a-z-]+="[^"]*"/g, " ");
  for (const piece of joined.split(/<[A-Za-z\/!][^>]*>?|\u0001/)) found.push(piece);
  return found
    .map((t) => decode(t).replace(/\s+/g, " ").trim())
    .filter((t) => /[A-Za-z]{2,}/.test(t.replace(/\{\d+\}/g, " ")) && !/^[a-z-]+="|="|^\{\d+\}$|^[#.?]|^\d+px$|^\d-digit$|^[A-Z][a-z]+(-[A-Z][a-z]+)+$|^[A-Z][a-z]+Error$/.test(t))
    .map((t) => {
      let k = 0;
      const seen = new Map();
      return t.replace(/\{(\d+)\}/g, (m, d) => `{${seen.has(d) ? seen.get(d) : (seen.set(d, k), k++)}}`);
    });
}

const looksLikeCode = (s) =>
  /^[a-z][a-zA-Z0-9]*([-_.][a-zA-Z0-9]+)+$/.test(s) || /^[a-z]+[A-Z][a-zA-Z]*$/.test(s) || /^(GET|POST|PUT|DELETE) \//.test(s) || /\s=\s|=>|;\s*(const|let|return|if)\b|\(\)|^\.|^#\/|^\/|\.(png|svg|js|css)\b|^[a-z-]+:|^data-|^[a-z]+(-[a-z]+)+( [a-z]+(-[a-z]+)*)*$/.test(s) || /^[a-z_]+$/.test(s);

export function englishStrings() {
  const set = new Set();
  for (const file of sources) {
    const src = readFileSync(new URL(`../client/${file}`, import.meta.url), "utf8");
    for (const parts of literals(src)) for (const run of runs(parts)) if (!looksLikeCode(run)) set.add(run);
  }
  return [...set].sort();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const locale = process.argv.slice(2).find((a) => !a.startsWith("--")) || "zh-CN";
  const { createTranslator } = await import("../client/i18n-core.js");
  const dict = (await import(`../client/locales/${locale}.js`)).default;
  const tr = createTranslator(dict);
  const all = englishStrings();
  const missing = all.filter((s) => !tr.has(s));
  if (process.argv.includes("--all")) console.log(all.join("\n"));
  else console.log(missing.join("\n"));
  console.error(`${all.length - missing.length}/${all.length} translated for ${locale}`);
}
