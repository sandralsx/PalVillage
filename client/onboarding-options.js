// Onboarding questions shared by the server (validation, persona text) and the
// client (labels). The five dimensions follow the original app's agent form;
// the questions and wording are this product's own.
export const onboardingVersion = 1;
export const supplementLimit = 500;

export const onboardingQuestions = [
  {
    id: "type", title: "What kind of being are they?", pick: 1,
    options: [
      ["human", "Human-like", "a human-like companion"],
      ["humanoid", "Humanoid", "a humanoid companion"],
      ["creature", "A little creature", "a small non-human creature"],
    ],
  },
  {
    id: "identity", title: "Who are they at heart?", pick: 1,
    options: [
      ["artist", "Artist", "an artist"],
      ["explorer", "Explorer", "an explorer"],
      ["scholar", "Scholar", "a scholar"],
      ["gardener", "Gardener", "a gardener"],
      ["musician", "Musician", "a musician"],
      ["inventor", "Inventor", "an inventor"],
    ],
  },
  {
    id: "personality", title: "How would you describe them?", pick: 2,
    options: [
      ["warm", "Warm", "warm"],
      ["witty", "Witty", "witty"],
      ["calm", "Calm", "calm"],
      ["curious", "Curious", "curious"],
      ["bold", "Bold", "bold"],
      ["gentle", "Gentle", "gentle"],
    ],
  },
  {
    id: "intention", title: "What would you like to do together?", pick: 1,
    options: [
      ["create", "Create things together", "create things together"],
      ["learn", "Learn and explore", "learn and explore the world"],
      ["company", "Keep each other company", "keep each other company day to day"],
      ["plan", "Plan and get things done", "plan and get things done"],
    ],
  },
  {
    id: "talents", title: "What are they good at?", pick: 3,
    options: [
      ["writing", "Writing", "writing"],
      ["art", "Art", "art"],
      ["music", "Music", "music"],
      ["research", "Research", "research"],
      ["design", "Design", "design"],
      ["video", "Video", "video"],
    ],
  },
];

const phrase = (question, id) =>
  onboardingQuestions.find((q) => q.id === question).options.find((o) => o[0] === id)?.[2];
const list = (items) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

// Deterministic persona text built from validated answers; no model call.
export function composePersona(answers, callsYou) {
  const lines = [
    `You are ${phrase("type", answers.type)} and ${phrase("identity", answers.identity)} at heart.`,
    `You are ${list(answers.personality.map((p) => phrase("personality", p)))}.`,
    `More than anything, you want to ${phrase("intention", answers.intention)} with ${callsYou}.`,
    `You have a talent for ${list(answers.talents.map((t) => phrase("talents", t)))}.`,
  ];
  if (answers.extra) lines.push(answers.extra);
  return lines.join("\n");
}
