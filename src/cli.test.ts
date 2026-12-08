import test from "node:test";
import assert from "node:assert/strict";
import { parseCliArgs } from "./cli.ts";

test("parseCliArgs parses target, --auto-merge, --image, and gate flags", () => {
  const parsed = parseCliArgs([
    "basic_ideas.md",
    "--auto-merge",
    "--image",
    "node:22-alpine",
    "--test",
    "npm test",
  ]);

  assert.equal(parsed.target, "basic_ideas.md");
  assert.equal(parsed.mergePolicy, "auto_merge");
  assert.equal(parsed.image, "node:22-alpine");
  assert.equal(parsed.gates.tddTests, "npm test");
});

test("parseCliArgs throws when no target is provided", () => {
  assert.throws(() => parseCliArgs([]), /Usage:/);
});
