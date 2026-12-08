import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadInput } from "./input-loader.ts";

test("loadInput treats plain text as a prompt", async () => {
  const result = await loadInput("Add a GET /health endpoint");

  assert.equal(result.kind, "prompt");
  assert.equal(result.content, "Add a GET /health endpoint");
  assert.equal(result.label, "Add a GET /health endpoint");
});

test("loadInput reads an existing local PRD or spec file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sandforge-prd-"));
  const filePath = path.join(dir, "auth-spec.md");
  fs.writeFileSync(filePath, "# Auth Spec\nSupport JWT tokens.\n");

  try {
    const result = await loadInput(filePath);
    assert.equal(result.kind, "prd");
    assert.equal(result.label, "auth-spec.md");
    assert.equal(result.content, "# Auth Spec\nSupport JWT tokens.\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadInput fetches a GitHub issue URL via the injected boundary", async () => {
  const result = await loadInput(
    "https://github.com/mattpocock/sandcastle/issues/42",
    {
      async fetchIssue(owner, repo, number) {
        assert.equal(owner, "mattpocock");
        assert.equal(repo, "sandcastle");
        assert.equal(number, "42");
        return {
          title: "Add user profile API",
          body: "Return name and email from GET /profile.",
        };
      },
    },
  );

  assert.equal(result.kind, "github_issue");
  assert.equal(result.label, "Issue #42: Add user profile API");
  assert.equal(
    result.content,
    "Add user profile API\n\nReturn name and email from GET /profile.",
  );
});
