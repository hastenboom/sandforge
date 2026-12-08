#!/usr/bin/env -S node --experimental-strip-types
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { loadInput } from "./input-loader.ts";
import type { MergePolicy, Task } from "./lifecycle.ts";
import {
  runSandForge,
  type AgentRunner,
  type QualityGateCommands,
  type RunSandForgeResult,
} from "./orchestrator.ts";
import { createDockerSandboxProvider } from "./sandbox.ts";
import { gitWorktreeAdapter } from "./worktree.ts";

export interface CliOptions {
  target: string;
  mergePolicy: MergePolicy;
  image: string;
  gates: QualityGateCommands;
}

const USAGE =
  "Usage: sandforge <prompt|prd-file|github-issue-url> [--auto-merge] [--image <docker-image>] [--lint <cmd>] [--typecheck <cmd>] [--test <cmd>]";

export function parseCliArgs(argv: string[]): CliOptions {
  let target: string | undefined;
  let mergePolicy: MergePolicy = "human_review";
  let image = "node:22-bookworm";
  const gates: QualityGateCommands = {
    lint: "npm run lint",
    typecheck: "npm run typecheck",
    tddTests: "npm test",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--auto-merge") {
      mergePolicy = "auto_merge";
    } else if (arg === "--image" && argv[i + 1]) {
      image = argv[++i]!;
    } else if (arg === "--lint" && argv[i + 1]) {
      gates.lint = argv[++i]!;
    } else if (arg === "--typecheck" && argv[i + 1]) {
      gates.typecheck = argv[++i]!;
    } else if (arg === "--test" && argv[i + 1]) {
      gates.tddTests = argv[++i]!;
    } else if (!arg.startsWith("-") && !target) {
      target = arg;
    } else {
      throw new Error(`Unknown or incomplete option: ${arg}\n${USAGE}`);
    }
  }

  if (!target) {
    throw new Error(USAGE);
  }

  return { target, mergePolicy, image, gates };
}

export function formatRunReport(result: RunSandForgeResult): string {
  if (result.status === "blocked") {
    return `Blocked by prompt-injection guard: ${(result.findings ?? []).join(", ")}`;
  }

  const lines = result.state.tasks.map((t) => {
    const base = `- Task ${t.id} (${t.title}): ${t.status}`;
    return t.report ? `${base}\n  Report: ${t.report}` : base;
  });

  return [
    `SandForge run finished (${result.state.container.status}, worktree ${result.state.worktree.status}).`,
    ...lines,
  ].join("\n");
}

async function promptHumanReview(task: Task): Promise<"merge" | "discard"> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question(
      `Task ${task.id} (${task.title}) passed all gates. Merge into main? [y/N] `,
    );
    return answer.trim().toLowerCase().startsWith("y") ? "merge" : "discard";
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const input = await loadInput(opts.target);

  // Placeholder until a concrete AI agent adapter (e.g. Claude Code / Codex) is wired
  const agent: AgentRunner = {
    async decompose(raw) {
      return [{ id: "A", title: raw.label }];
    },
    async implementTask() {},
    async fixTask() {},
  };

  const result = await runSandForge(
    {
      repoDir: process.cwd(),
      input,
      mergePolicy: opts.mergePolicy,
      gates: opts.gates,
    },
    {
      worktree: gitWorktreeAdapter,
      sandbox: createDockerSandboxProvider({ image: opts.image }),
      agent,
      onReviewTask:
        opts.mergePolicy === "human_review" ? promptHumanReview : undefined,
    },
  );

  console.log(formatRunReport(result));
  if (result.status === "blocked") {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);

if (isEntrypoint) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
