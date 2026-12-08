import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface WorktreeSpec {
  repoDir: string;
  branch: string;
  worktreeDir: string;
}

export interface MergeBranchOptions {
  repoDir: string;
  branch: string;
}

export interface CommitWorktreeOptions {
  worktreeDir: string;
  message: string;
}

export interface WorktreeAdapter {
  createWorktree(spec: WorktreeSpec): void;
  commitWorktree?(opts: CommitWorktreeOptions): void;
  mergeBranch(opts: MergeBranchOptions): void;
  removeWorktree(spec: WorktreeSpec): void;
}

/**
 * Creates a new branch and isolated Git worktree at `worktreeDir`.
 */
export function createWorktree(spec: WorktreeSpec): void {
  mkdirSync(dirname(spec.worktreeDir), { recursive: true });
  execFileSync(
    "git",
    ["worktree", "add", "-b", spec.branch, spec.worktreeDir],
    { cwd: spec.repoDir, stdio: "pipe" },
  );
}

export function commitWorktree(opts: CommitWorktreeOptions): void {
  execFileSync("git", ["add", "-A"], { cwd: opts.worktreeDir, stdio: "pipe" });
  const status = execFileSync("git", ["status", "--porcelain"], {
    cwd: opts.worktreeDir,
    encoding: "utf8",
  });
  if (status.trim()) {
    execFileSync("git", ["commit", "-m", opts.message], {
      cwd: opts.worktreeDir,
      stdio: "pipe",
    });
  }
}

/**
 * Merges `branch` into the current checked-out branch of `repoDir`.
 */
export function mergeBranch(opts: MergeBranchOptions): void {
  execFileSync("git", ["merge", "--no-ff", "--no-edit", opts.branch], {
    cwd: opts.repoDir,
    stdio: "pipe",
  });
}

/**
 * Removes the Git worktree and deletes its temporary branch.
 */
export function removeWorktree(spec: WorktreeSpec): void {
  try {
    execFileSync("git", ["worktree", "remove", "--force", spec.worktreeDir], {
      cwd: spec.repoDir,
      stdio: "pipe",
    });
  } catch {
    // Worktree directory may not exist if creation failed early
  }
  try {
    execFileSync("git", ["branch", "-D", spec.branch], {
      cwd: spec.repoDir,
      stdio: "pipe",
    });
  } catch {
    // Branch may not exist in an unborn repo or if creation failed early
  }
}

export const gitWorktreeAdapter: WorktreeAdapter = {
  createWorktree,
  commitWorktree,
  mergeBranch,
  removeWorktree,
};
