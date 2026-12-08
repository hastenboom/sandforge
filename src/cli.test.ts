import test from "node:test";
import assert from "node:assert/strict";
import { formatTaskTable, parseCliArgs } from "./cli.ts";
import { createTask } from "./lifecycle.ts";

test("parseCliArgs parses target, --auto-merge, --agent, --image, and gate flags", () => {
  const parsed = parseCliArgs([
    "basic_ideas.md",
    "--auto-merge",
    "--agent",
    "antigravity",
    "--image",
    "node:22-alpine",
    "--test",
    "npm test",
  ]);

  assert.equal(parsed.target, "basic_ideas.md");
  assert.equal(parsed.mergePolicy, "auto_merge");
  assert.equal(parsed.agent, "antigravity");
  assert.equal(parsed.image, "node:22-alpine");
  assert.equal(parsed.gates.tddTests, "npm test");
});

test("parseCliArgs reads defaults from env and lets CLI flags override them", () => {
  const parsed = parseCliArgs(["basic_ideas.md"], {
    SANDFORGE_AGENT: "antigravity",
    SANDFORGE_MODEL: "Gemini 4 Hydrogen (Medium)",
    SANDFORGE_MERGE_POLICY: "auto_merge",
    SANDFORGE_LINT: "true",
  });

  assert.equal(parsed.agent, "antigravity");
  assert.equal(parsed.model, "Gemini 4 Hydrogen (Medium)");
  assert.equal(parsed.mergePolicy, "auto_merge");
  assert.equal(parsed.gates.lint, "true");
});

test("parseCliArgs defaults --agent to claude and rejects unknown agents", () => {
  const parsed = parseCliArgs(["basic_ideas.md"], {});
  assert.equal(parsed.agent, "claude");
  assert.throws(() => parseCliArgs(["basic_ideas.md", "--agent", "unknown"]), /Unknown agent/);
});

test("parseCliArgs throws when no target is provided", () => {
  assert.throws(() => parseCliArgs([]), /Usage:/);
});

test("formatTaskTable renders green checkmarks for passing tasks and red X for failing tasks", () => {
  const passTask = {
    ...createTask({ id: "A", title: "Sum function" }),
    status: "merged" as const,
    gates: { lint: "pass" as const, typecheck: "pass" as const, tddTests: "pass" as const },
  };
  const failTask = {
    ...createTask({ id: "B", title: "Broken auth" }),
    status: "unfixable" as const,
    gates: { lint: "pass" as const, typecheck: "fail" as const, tddTests: "fail" as const },
    report: "Tests failed",
  };

  const table = formatTaskTable([passTask, failTask]);
  assert.match(table, /\x1b\[32m✓\x1b\[0m/);
  assert.match(table, /\x1b\[31m✗\x1b\[0m/);
  assert.match(table, /Sum function/);
  assert.match(table, /Task B report:/);
});
