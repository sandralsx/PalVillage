// Room props for Home dressing, drawn for this project (no original art).
// Positions live in styles.css (.prop-<name>); the page CSP forbids inline styles.
export const roomProps = {
  plant: {
    label: "Leafy plant",
    svg: '<svg viewBox="0 0 80 110"><path d="M40 70C30 50 12 46 8 30c14 2 26 12 32 30" fill="#8fb27e"/><path d="M40 68c6-22 22-32 34-34-2 16-16 28-32 38" fill="#7da36d"/><path d="M40 72c-2-26 6-46 14-58 4 16 0 40-12 58" fill="#a3c493"/><path d="M22 72h36l-5 34H27z" fill="#d9a77f"/><path d="M20 70h40v7H20z" fill="#c8916a"/></svg>',
  },
  lamp: {
    label: "Reading lamp",
    svg: '<svg viewBox="0 0 60 130"><ellipse cx="30" cy="22" rx="26" ry="8" fill="#fff3c9" opacity=".7" class="glow"/><path d="M12 30h36L40 6H20z" fill="#f2d48a"/><path d="M29 30h2v86h-2z" fill="#6f6a60"/><ellipse cx="30" cy="120" rx="16" ry="5" fill="#6f6a60"/></svg>',
  },
  shelf: {
    label: "Bookshelf",
    svg: '<svg viewBox="0 0 100 60"><path d="M4 26h92v4H4zM4 54h92v4H4z" fill="#b4875f"/><path d="M10 6h8v20h-8z" fill="#d07b6e"/><path d="M19 9h7v17h-7z" fill="#7aa0b8"/><path d="M27 4h6v22h-6z" fill="#e3c56d"/><path d="M36 12l6-1 4 15-6 1z" fill="#9cb28a"/><path d="M60 14h14v12H60z" fill="#e8dccb"/><circle cx="84" cy="20" r="6" fill="#8fb27e"/><path d="M12 36h7v18h-7zM21 38h6v16h-6z" fill="#a98bc0"/><path d="M50 40h22v14H50z" fill="#d9a77f"/></svg>',
  },
  rug: {
    label: "Round rug",
    behind: true,
    svg: '<svg viewBox="0 0 240 50"><ellipse cx="120" cy="25" rx="118" ry="23" fill="#e9c9a8"/><ellipse cx="120" cy="25" rx="96" ry="17" fill="none" stroke="#d9a77f" stroke-width="3" stroke-dasharray="8 6"/><ellipse cx="120" cy="25" rx="60" ry="10" fill="#f3dcc2"/></svg>',
  },
  frame: {
    label: "Picture frame",
    svg: '<svg viewBox="0 0 70 60"><path d="M2 2h66v56H2z" fill="#c8916a"/><path d="M8 8h54v44H8z" fill="#dfeef3"/><path d="M8 52l18-20 12 12 8-8 16 16z" fill="#8fb27e"/><circle cx="48" cy="20" r="6" fill="#f2d48a"/></svg>',
  },
  catbed: {
    label: "Cosy cat bed",
    svg: '<svg viewBox="0 0 100 50"><path d="M4 30c0-14 92-14 92 0v10c0 6-92 6-92 0z" fill="#c9a5c8"/><ellipse cx="50" cy="30" rx="38" ry="8" fill="#f1e2ee"/><path d="M34 28c4-10 26-12 32-2 2 4-30 6-32 2z" fill="#e6b27c"/><path d="M38 22l2-6 4 5zM56 21l4-5 1 6z" fill="#e6b27c"/></svg>',
  },
  lights: {
    label: "String lights",
    svg: '<svg viewBox="0 0 260 40"><path d="M2 6c40 30 90 30 128 4 40 26 90 26 128-4" fill="none" stroke="#7a756b" stroke-width="1.5"/><g class="twinkle"><circle cx="22" cy="17" r="4" fill="#f6d77c"/><circle cx="52" cy="26" r="4" fill="#f3a9a0"/><circle cx="84" cy="27" r="4" fill="#a8d0e6"/><circle cx="112" cy="18" r="4" fill="#f6d77c"/><circle cx="150" cy="19" r="4" fill="#b8d8a6"/><circle cx="180" cy="27" r="4" fill="#f3a9a0"/><circle cx="210" cy="26" r="4" fill="#f6d77c"/><circle cx="238" cy="17" r="4" fill="#a8d0e6"/></g></svg>',
  },
  record: {
    label: "Record player",
    svg: '<svg viewBox="0 0 90 60"><path d="M4 26h82v30H4z" fill="#b4875f"/><path d="M4 20h82v8H4z" fill="#d9a77f"/><ellipse cx="38" cy="20" rx="26" ry="5" fill="#3e3a36" class="spin"/><circle cx="38" cy="20" r="3" fill="#d07b6e"/><path d="M70 10l-12 12" stroke="#6f6a60" stroke-width="3"/><circle cx="70" cy="10" r="4" fill="#6f6a60"/></svg>',
  },
};
export const wallpaperLabels = { linen: "Linen", sage: "Sage", blush: "Blush", sky: "Sky", dusk: "Dusk" };
export const lightingLabels = { auto: "Follow the time", day: "Day", afternoon: "Afternoon", evening: "Evening", night: "Night" };
// The light that "auto" follows, by the server's hour.
export const lightAt = (hour) => (hour >= 7 && hour < 15 ? "day" : hour >= 15 && hour < 18 ? "afternoon" : hour >= 18 && hour < 21 ? "evening" : "night");
