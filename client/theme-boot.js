// Runs before the stylesheets paint, so a dark page never flashes white.
// Appearance and language are per device, like the original app (evidence/phase15).
(function () {
  // Upgrade existing device preferences before the first paint.
  try {
    [
      ["ilands:appearance", "palvillage:appearance"],
      ["ilands:locale", "palvillage:locale"],
      ["ilands.pendingInviteCode.v1", "palvillage.pendingInviteCode.v1"],
    ].forEach(function (keys) {
      var saved = localStorage.getItem(keys[0]);
      if (saved !== null) {
        if (localStorage.getItem(keys[1]) === null) localStorage.setItem(keys[1], saved);
        localStorage.removeItem(keys[0]);
      }
    });
  } catch (e) {}
  var read = function (key) {
    try {
      return localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  };
  var root = document.documentElement,
    media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  function apply() {
    var choice = read("palvillage:appearance") || "system",
      theme = choice === "dark" || choice === "light" ? choice : media && media.matches ? "dark" : "light";
    root.setAttribute("data-theme", theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#121314" : "#fafaf8");
  }
  apply();
  window.palvillageApplyTheme = apply;
  if (media && media.addEventListener) media.addEventListener("change", apply);
  var lang = read("palvillage:locale");
  if (!lang) lang = /^zh/i.test((navigator.languages && navigator.languages[0]) || navigator.language || "") ? "zh-CN" : "en";
  root.setAttribute("lang", lang === "zh-CN" ? "zh-CN" : "en");
})();
