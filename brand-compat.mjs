// Upgrade-only identifiers. New pages, cookies and data use PalVillage names.
export const legacyDefaultPalName = "Your iLander";
export const legacyDemoMarker = ".ilands-demo";
const previousSessionNames = new Map([
  ["palvillage_session", "island_session"],
  ["palvillage_demo_session", "island_demo_session"],
  ["palvillage_qa_session", "island_qa_session"],
]);

export function readSessionCookie(header, currentName) {
  const cookies = new Map(String(header || "").split(";").map((part) => {
    const split = part.indexOf("=");
    return [part.slice(0, split).trim(), part.slice(split + 1)];
  }));
  for (const name of [currentName, previousSessionNames.get(currentName)]) {
    if (name && cookies.get(name)) return { token: cookies.get(name), legacy: name !== currentName };
  }
  return { token: "", legacy: false };
}
