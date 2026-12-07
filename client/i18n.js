// Interface language (MEDIA-I18N-DESIGN.md §2). The client renders English;
// text nodes and readable attributes whose whole text is a known phrase are
// replaced as they enter the page. Anything inside translate="no" (people's
// own words: chats, posts, names) is left alone.
import { createTranslator } from "./i18n-core.js";
import zhCN from "./locales/zh-CN.js";

export const locales = [
  { id: "en", name: "English" },
  { id: "zh-CN", name: "简体中文" },
];
const dictionaries = { "zh-CN": zhCN };
const key = "palvillage:locale";
const read = () => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
export const browserLocale = () => (/^zh/i.test(navigator.languages?.[0] || navigator.language || "") ? "zh-CN" : "en");
export const locale = locales.some((l) => l.id === read()) ? read() : browserLocale();
export const localeChosen = () => !!read();
const translator = dictionaries[locale] ? createTranslator(dictionaries[locale]) : null;

// Changing language reloads the page, so every screen is rendered again from English.
export function setLocale(id) {
  if (!locales.some((l) => l.id === id)) return;
  try {
    localStorage.setItem(key, id);
  } catch {}
  location.reload();
}

const fill = (text, vars) => (vars ? text.replace(/\{([A-Za-z0-9_]+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : text);
// For text built in code (toasts, confirm dialogs): t("Sent {n} credits.", {n}).
export function t(text, vars) {
  const english = fill(text, vars);
  if (!translator) return english;
  const exact = translator.lookup(text);
  return exact != null && vars ? fill(exact, vars) : translator.lookup(english) ?? english;
}

// Keeps leading and trailing spaces, so "Settings " next to an icon stays spaced.
function translated(value) {
  const trimmed = value.trim();
  if (!trimmed || !/[A-Za-z]{2}/.test(trimmed)) return null;
  const out = translator.lookup(trimmed.replace(/\s+/g, " "));
  return out == null ? null : value.replace(trimmed, out);
}
const attributes = ["placeholder", "aria-label", "title", "alt"];
const skipTags = new Set(["SCRIPT", "STYLE", "TEXTAREA", "CODE", "PRE"]);
const excluded = (el) => !!el?.closest?.('[translate="no"], [contenteditable="true"]');

// Writing a node fires the observer again, so only real changes are written
// and text this module wrote is not looked at twice.
const done = new WeakMap();
function translateText(node) {
  const parent = node.parentElement;
  if (!parent || done.get(node) === node.nodeValue || skipTags.has(parent.tagName) || excluded(parent)) return;
  const out = translated(node.nodeValue);
  if (out != null && out !== node.nodeValue) node.nodeValue = out;
  done.set(node, node.nodeValue);
}
function translateAttributes(el) {
  if (excluded(el)) return;
  for (const name of attributes) {
    const value = el.getAttribute(name);
    if (!value) continue;
    const out = translated(value);
    if (out != null && out !== value) el.setAttribute(name, out);
  }
  if (el.tagName === "INPUT" && /^(button|submit)$/i.test(el.type) && el.value) {
    const out = translated(el.value);
    if (out != null && out !== el.value) el.value = out;
  }
}
export function translateTree(root) {
  if (!translator || !root) return;
  if (root.nodeType === Node.TEXT_NODE) return translateText(root);
  if (root.nodeType !== Node.ELEMENT_NODE) return;
  if (excluded(root)) return;
  // A textarea's placeholder is interface text; what is typed inside is not.
  translateAttributes(root);
  if (skipTags.has(root.tagName)) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => {
      if (n.nodeType !== Node.ELEMENT_NODE) return NodeFilter.FILTER_ACCEPT;
      if (n.getAttribute("translate") === "no") return NodeFilter.FILTER_REJECT;
      if (skipTags.has(n.tagName)) {
        translateAttributes(n);
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) translateText(n);
    else translateAttributes(n);
  }
}

// Translates whatever the app renders, before the browser paints it.
export function startTranslating() {
  document.documentElement.lang = locale === "zh-CN" ? "zh-CN" : "en";
  if (!translator) return;
  document.title = t(document.title);
  translateTree(document.body);
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "childList") r.addedNodes.forEach(translateTree);
      else if (r.type === "characterData") translateText(r.target);
      else if (r.type === "attributes") translateAttributes(r.target);
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: attributes });
}

// Dates and numbers in the chosen language.
export const intlLocale = locale === "zh-CN" ? "zh-CN" : undefined;
