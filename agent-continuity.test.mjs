import test from "node:test";
import assert from "node:assert/strict";
import { applyMemory, mergeMilestones } from "./store.mjs";

test("milestones keep identity and completion across replies", () => {
  const first = mergeMilestones([], [{ title: "Sketch the garden" }, { title: "Plant seeds" }]);
  assert.deepEqual(first.map((m) => [m.status, m.completed, m.completedAt]), [
    ["in_progress", false, null],
    ["in_progress", false, null],
  ]);
  const second = mergeMilestones(first, [{ title: "sketch the garden", done: true }, { title: "Plant seeds" }]);
  assert.equal(second[0].id, first[0].id, "a re-cased title is the same milestone");
  assert.equal(second[0].status, "completed");
  assert.ok(second[0].completedAt);
  // Unmarked steps keep their state; the completion time is not reset.
  const third = mergeMilestones(second, [{ title: "Sketch the garden" }, { title: "Plant seeds", done: true }, { title: "Share photos" }]);
  assert.equal(third[0].completedAt, second[0].completedAt);
  assert.deepEqual(third.map((m) => m.completed), [true, true, false]);
  // Completed steps the model stops listing are kept, unfinished ones are dropped.
  const revised = mergeMilestones(third, [{ title: "Write a guide" }]);
  assert.deepEqual(revised.map((m) => [m.title, m.completed]), [
    ["Sketch the garden", true],
    ["Plant seeds", true],
    ["Write a guide", false],
  ]);
  // Legacy milestones stored before this change still merge.
  const legacy = mergeMilestones([{ id: "old", title: "Old step", status: "in_progress" }], [{ title: "Old step", done: true }]);
  assert.equal(legacy[0].id, "old");
  assert.equal(legacy[0].completed, true);
});

test("memory merges additions, refuses destructive rewrites and keeps restorable versions", () => {
  const s = { agent: { memory: "" } };
  applyMemory(s, { memory: "Likes tea" }, "run-1");
  assert.equal(s.agent.memory, "Likes tea");
  assert.equal(s.agent.memoryHistory.length, 0, "an empty starting memory is not a version");
  applyMemory(s, { remember: ["Has a cat named Miso", "likes tea"] }, "run-2");
  assert.equal(s.agent.memory, "Likes tea\nHas a cat named Miso");
  assert.equal(s.agent.memoryHistory[0].memory, "Likes tea");
  const long = Array.from({ length: 12 }, (_, i) => `Important fact number ${i} about the companion`).join("\n");
  s.agent.memory = long;
  applyMemory(s, { memory: "Only one fact" }, "run-3");
  assert.ok(s.agent.memory.startsWith(long), "a rewrite that drops most of the memory is merged instead");
  assert.ok(s.agent.memory.endsWith("Only one fact"));
  applyMemory(s, { memory: long.replace("number 0", "number zero") }, "run-4");
  assert.ok(s.agent.memory.includes("number zero"), "a similar-length consolidation is accepted");
  const before = s.agent.memoryHistory.length;
  applyMemory(s, { remember: ["Important fact number 1 about the companion"] }, "run-5");
  assert.equal(s.agent.memoryHistory.length, before, "a no-op change adds no version");
  for (let i = 0; i < 15; i++) applyMemory(s, { remember: [`Fact ${i}`] }, `run-x${i}`);
  assert.equal(s.agent.memoryHistory.length, 10);
  applyMemory(s, { remember: ["x".repeat(3000), "y".repeat(3000)] });
  assert.ok(s.agent.memory.length <= 4000);
  assert.ok(s.agent.memory.endsWith("y".repeat(3000)), "the oldest lines give way to new ones");
});
