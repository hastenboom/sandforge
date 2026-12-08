import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktree, mergeBranch, removeWorktree } from "./worktree.ts";

function initTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "sandforge-wt-test-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# test\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

test("creates an isolated git worktree, merges its commit to main, and cleans up", () => {
  const repoDir = initTempRepo();
  const worktreeDir = join(repoDir, ".sandforge", "worktrees", "run-1");

  try {
    createWorktree({ repoDir, branch: "sandforge/run-1", worktreeDir });
    assert.equal(existsSync(worktreeDir), true);

    writeFileSync(join(worktreeDir, "feature.txt"), "hello sandforge\n");
    execFileSync("git", ["add", "feature.txt"], { cwd: worktreeDir });
    execFileSync("git", ["commit", "-m", "feat: add feature"], { cwd: worktreeDir });

    // Main repo should not have feature.txt yet
    assert.equal(existsSync(join(repoDir, "feature.txt")), false);

    mergeBranch({ repoDir, branch: "sandforge/run-1" });
    assert.equal(readFileSync(join(repoDir, "feature.txt"), "utf8"), "hello sandforge\n");

    removeWorktree({ repoDir, worktreeDir, branch: "sandforge/run-1" });
    assert.equal(existsSync(worktreeDir), false);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
