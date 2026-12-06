// Translation lookup shared by the browser (i18n.js) and tools/tests.
// Keys are the English text. "{name}" in a key matches any text; the matched
// text is reused in the translation, itself translated when it is a known
// phrase (so "{n} {members}" can reuse "members").
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const placeholder = /\{[A-Za-z0-9_]+\}/g,
  hasPlaceholder = /\{[A-Za-z0-9_]+\}/;
// "Say hi to {name}" and "Say hi to {0}" have the same shape.
const shape = (text) => text.replace(placeholder, "\u0000");

export function createTranslator(dict) {
  const exact = new Map(),
    patterns = [];
  for (const [key, value] of Object.entries(dict)) {
    if (!hasPlaceholder.test(key)) {
      exact.set(key, value);
      continue;
    }
    const names = [];
    const source = key
      .split(/(\{[A-Za-z0-9_]+\})/)
      .map((piece) => {
        const m = piece.match(/^\{([A-Za-z0-9_]+)\}$/);
        if (!m) return escapeRe(piece);
        names.push(m[1]);
        return "([\\s\\S]+?)";
      })
      .join("");
    const literal = shape(key).split("\u0000");
    patterns.push({
      re: new RegExp(`^${source}$`),
      names,
      value,
      shape: shape(key),
      // Cheap checks before running the expression.
      head: literal[0],
      tail: literal.at(-1),
      weight: literal.join("").length,
    });
  }
  // Longer literal text first, so the most specific pattern wins.
  patterns.sort((a, b) => b.weight - a.weight);
  const shapes = new Set(patterns.map((p) => p.shape));

  function lookup(text) {
    if (exact.has(text)) return exact.get(text);
    for (const p of patterns) {
      if (!text.startsWith(p.head) || !text.endsWith(p.tail) || text.length < p.weight) continue;
      const m = text.match(p.re);
      if (!m) continue;
      const values = Object.fromEntries(p.names.map((name, i) => [name, m[i + 1]]));
      return p.value.replace(placeholder, (all) => {
        const v = values[all.slice(1, -1)];
        if (v === undefined) return all;
        const word = v.trim();
        return exact.has(word) ? v.replace(word, exact.get(word)) : v;
      });
    }
    return null;
  }
  // A phrase from the source (with {0}, {1}… where values go) has a translation.
  const has = (text) => exact.has(text) || shapes.has(shape(text)) || (!hasPlaceholder.test(text) && lookup(text) != null);
  return { lookup, has, size: exact.size + patterns.length };
}
