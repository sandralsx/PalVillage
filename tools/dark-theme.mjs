// Generates client/dark.css from client/styles.css (MEDIA-I18N-DESIGN.md §1).
// Every rule that sets a colour gets a matching rule under
// :root[data-theme="dark"] with the lightness of each colour inverted and its
// hue kept. Run `node tools/dark-theme.mjs` after changing styles.css;
// appearance.test.mjs fails while dark.css is out of date.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../client/", import.meta.url);
const prefix = ':root[data-theme="dark"]';

// Properties whose values can hold a colour. All of a rule's declarations of
// these are copied, so the cascade between dark rules matches the light one.
const colorProps = /^(--.*|color|background(-color|-image)?|border(-(top|right|bottom|left|block|inline)(-start|-end)?)?(-color)?|outline(-color)?|box-shadow|text-shadow|fill|stroke|caret-color|text-decoration(-color)?|accent-color|column-rule(-color)?)$/;
// The home scene is artwork: walls, light and props keep their colours and the
// whole scene is dimmed instead (see the manual rules below).
const keepSelectors = /home-scene|home-identity|home-top|live-pill|room-prop|\.prop-|scene-|invite-poster|referral-poster/;
const colorPattern = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)|\b(white|black)\b/g;

const clamp = (n, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, n));
function parseColor(text) {
  if (text === "white") return [255, 255, 255, 1];
  if (text === "black") return [0, 0, 0, 1];
  if (text[0] === "#") {
    let h = text.slice(1);
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    if (h.length !== 6 && h.length !== 8) return null;
    const n = (i) => parseInt(h.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
  }
  const m = text.match(/^(rgba?|hsla?)\(([^)]*)\)$/);
  if (!m) return null;
  const parts = m[2].split(/[\s,/]+/).filter(Boolean);
  const alpha = parts[3] === undefined ? 1 : parts[3].endsWith("%") ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
  if (m[1].startsWith("rgb")) return [...parts.slice(0, 3).map((p) => (p.endsWith("%") ? (parseFloat(p) * 255) / 100 : parseFloat(p))), alpha];
  const [r, g, b] = hslToRgb(parseFloat(parts[0]) / 360, parseFloat(parts[1]) / 100, parseFloat(parts[2]) / 100);
  return [r, g, b, alpha];
}
function rgbToHsl(r, g, b) {
  (r /= 255), (g /= 255), (b /= 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min, s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}
function hslToRgb(h, s, l) {
  if (!s) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  const f = (t) => {
    t = (t + 1) % 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255];
}
const hex = (n) => Math.round(clamp(n, 0, 255)).toString(16).padStart(2, "0");

// White becomes a near-black surface, near-black text becomes a soft white,
// mid-tone accents stay mid-tone. Saturation is eased so pastels do not glow.
export function darkColor(text) {
  const c = parseColor(text);
  if (!c) return text;
  const [h, s, l] = rgbToHsl(c[0], c[1], c[2]);
  const nl = 0.115 + 0.835 * Math.pow(1 - l, 0.8);
  const ns = l > 0.85 ? s * 0.3 : l > 0.6 ? s * 0.6 : s * 0.85;
  const [r, g, b] = hslToRgb(h, ns, nl);
  return "#" + hex(r) + hex(g) + hex(b) + (c[3] < 1 ? hex(c[3] * 255) : "");
}
const mapValue = (prop, value) =>
  value.replace(colorPattern, (m) => {
    const c = parseColor(m),
      l = c ? rgbToHsl(c[0], c[1], c[2])[2] : 1;
    // Shadows stay dark; only light glows are flipped.
    if (/shadow/.test(prop) && l < 0.5) return m;
    // So do see-through dark scrims, such as a dialog's backdrop.
    if (c && c[3] >= 0.25 && c[3] < 1 && l < 0.3) return m;
    return darkColor(m);
  });

// Splits on a separator outside parentheses and strings.
function splitTop(text, sep) {
  const out = [];
  let depth = 0, quote = "", start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i - 1] !== "\\") quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === sep && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}
function prefixSelector(sel) {
  sel = sel.trim();
  if (sel.startsWith(":root")) return prefix + sel.slice(5);
  if (/^html\b/.test(sel)) return 'html[data-theme="dark"]' + sel.slice(4);
  return `${prefix} ${sel}`;
}
function darkRule(selector, body) {
  const selectors = splitTop(selector, ",").map((s) => s.trim()).filter(Boolean);
  if (selectors.every((s) => keepSelectors.test(s))) return "";
  const decls = splitTop(body, ";")
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => {
      const i = d.indexOf(":");
      return i < 0 ? null : [d.slice(0, i).trim(), d.slice(i + 1).trim()];
    })
    .filter((d) => d && colorProps.test(d[0]));
  if (!decls.some(([, v]) => v.match(colorPattern))) return "";
  const kept = decls.filter(([p, v]) => !p.startsWith("--") || v.match(colorPattern));
  return `${selectors.filter((s) => !keepSelectors.test(s)).map(prefixSelector).join(",\n")} {\n${kept.map(([p, v]) => `  ${p}: ${mapValue(p, v)};`).join("\n")}\n}\n`;
}
// Walks the stylesheet; @media and @supports blocks are kept around their rules.
function convert(css) {
  css = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let out = "", i = 0;
  while (i < css.length) {
    const open = css.indexOf("{", i);
    if (open < 0) break;
    const head = css.slice(i, open).trim();
    let depth = 1, j = open + 1;
    while (j < css.length && depth) {
      if (css[j] === "{") depth++;
      else if (css[j] === "}") depth--;
      j++;
    }
    const body = css.slice(open + 1, j - 1);
    if (/^@(media|supports)/.test(head)) {
      const inner = convert(body);
      if (inner.trim()) out += `${head} {\n${inner}}\n`;
    } else if (!head.startsWith("@")) out += darkRule(head, body);
    i = j;
  }
  return out;
}

// Things the automatic pass cannot know.
const manual = `${prefix} {
  --bg: #121314;
  color-scheme: dark;
}
${prefix} .home-scene {
  filter: brightness(0.8) saturate(0.9);
}
${prefix} img.nav-icon,
${prefix} img[src$="palvillage-wordmark.svg"] {
  filter: invert(1) hue-rotate(180deg);
}
`;

export function generate(css = readFileSync(new URL("styles.css", root), "utf8")) {
  return `/* Generated by tools/dark-theme.mjs from styles.css. Do not edit by hand. */\n${convert(css)}${manual}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(new URL("dark.css", root), generate());
  console.log("Wrote client/dark.css");
}
