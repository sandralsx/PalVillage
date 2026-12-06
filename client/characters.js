// Shared by the room API and browser; saved IDs never contain file paths.
export const characters = [
  { id: "original", name: "Classic companion", file: "agent-avatar.png" },
  { id: "fox", name: "Fennec fox", file: "characters/fox.png" },
  { id: "rabbit", name: "Lop-eared rabbit", file: "characters/rabbit.png" },
  { id: "red-panda", name: "Red panda", file: "characters/red-panda.png" },
  { id: "otter", name: "River otter", file: "characters/otter.png" },
];

export const characterOf = (id) => characters.find((c) => c.id === id) || characters[0];
