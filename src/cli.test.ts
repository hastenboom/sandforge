import test from "node:test";
import assert from "node:assert/strict";
import { formatTaskTable, parseCliArgs } from "./cli.ts";
import { createTask } from "./lifecycle.ts";

test("parseCliArgs parses target, --auto-merge, --agent, --image, and --verify flags", () => {
  const parsed = parseCliArgs([
    "basic_ideas.md",
    "--auto-merge",
    "--agent",
    "antigravity",
    "--image",
    "node:22-alpine",
    "--verify",
    "fmt=npm run fmt",
    "--verify",
    "test=npm test",
  ]);

  assert.equal(parsed.target, "basic_ideas.md");
  assert.equal(parsed.mergePolicy, "auto_merge");
  assert.equal(parsed.agent, "antigravity");
  assert.equal(parsed.image, "node:22-alpine");
  assert.deepEqual(parsed.verifyGates, [
    { name: "fmt", command: "npm run fmt" },
    { name: "test", command: "npm test" },
  ]);
});

test("parseCliArgs reads defaults from env and lets CLI flags override them", () => {
  const parsed = parseCliArgs(["basic_ideas.md", "--test", "node --test"], {
    SANDFORGE_AGENT: "antigravity",
    SANDFORGE_MODEL: "Gemini 4 Hydrogen (Medium)",
    SANDFORGE_MERGE_POLICY: "auto_merge",
    SANDFORGE_VERIFY_GATES: "lint=true,tdd=npm test",
  });

  assert.equal(parsed.agent, "antigravity");
  assert.equal(parsed.model, "Gemini 4 Hydrogen (Medium)");
  assert.equal(parsed.mergePolicy, "auto_merge");
  assert.deepEqual(parsed.verifyGates, [
    { name: "lint", command: "true" },
    { name: "tdd", command: "node --test" },
  ]);
});

test("parseCliArgs defaults --agent to claude and rejects unknown agents", () => {
  const parsed = parseCliArgs(["basic_ideas.md"], {});
  assert.equal(parsed.agent, "claude");
  assert.throws(() => parseCliArgs(["basic_ideas.md", "--agent", "unknown"]), /Unknown agent/);
});

test("parseCliArgs throws when no target is provided", () => {
  assert.throws(() => parseCliArgs([]), /Usage:/);
});

test("formatTaskTable renders compact green checkmarks and red X marks", () => {
  const passTask = {
    ...createTask({ id: "A", title: "Sum function" }),
    status: "merged" as const,
    gates: { lint: "pass" as const, typecheck: "pass" as const, tdd: "pass" as const },
  };
  const failTask = {
    ...createTask({ id: "B", title: "Broken auth" }),
    status: "unfixable" as const,
    gates: { lint: "pass" as const, typecheck: "fail" as const, tdd: "fail" as const },
    report: "Tests failed",
  };

  const table = formatTaskTable([passTask, failTask]);
  assert.match(table, /\x1b\[32m✓\x1b\[0m/);
  assert.match(table, /\x1b\[31m✗\x1b\[0m/);
  assert.match(table, /Sum function/);
  assert.match(table, /Task B:/);
});
