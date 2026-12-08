import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInitialState, createTask } from "./lifecycle.ts";
import { formatHandoffMarkdown, writeHandoffFile } from "./handoff.ts";

test("formatHandoffMarkdown follows handoff skill structure and redacts secrets", () => {
  const state = createInitialState({
    mainCommits: ["initial-snapshot", "merge(A): Core API"],
    tasks: [
      { ...createTask({ id: "A", title: "Core API" }), status: "merged" },
      {
        ...createTask({ id: "B", title: "Auth" }),
        status: "unfixable",
        report: "Failed with sk-secret1234567890abcdef and password=123456",
      },
    ],
  });

  const md = formatHandoffMarkdown(
    { status: "completed", state },
    { repoDir: "/repo", now: new Date("2026-12-08T12:00:00.000Z") },
  );

  assert.match(md, /2026-12-08T12:00:00\.000Z/);
  assert.match(md, /may have moved on/i);
  assert.match(md, /## Suggested Skills/);
  assert.match(md, /diagnosing-bugs/);
  assert.match(md, /merge\(A\): Core API/);
  assert.ok(!md.includes("sk-secret1234567890abcdef"));
  assert.ok(!md.includes("123456"));
});

test("writeHandoffFile saves the handoff markdown into os.tmpdir", () => {
  const state = createInitialState();
  const filePath = writeHandoffFile(
    { status: "completed", state },
    { repoDir: "/repo" },
  );

  try {
    assert.ok(filePath.startsWith(os.tmpdir()));
    assert.equal(fs.existsSync(filePath), true);
    assert.ok(path.basename(filePath).startsWith("sandforge-handoff-"));
  } finally {
    fs.rmSync(filePath, { force: true });
  }
});
