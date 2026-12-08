export function readSessionCookie(header, currentName) {
  for (const part of String(header || "").split(";")) {
    const split = part.indexOf("=");
    if (split > 0 && part.slice(0, split).trim() === currentName)
      return part.slice(split + 1);
  }
  return "";
}
