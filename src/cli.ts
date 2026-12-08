#!/usr/bin/env -S node --experimental-strip-types
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { createCliAgentRunner, type AgentKind } from "./agent-adapter.ts";
import { loadInput } from "./input-loader.ts";
import type { MergePolicy, Task } from "./lifecycle.ts";
import {
  runSandForge,
  type QualityGateCommands,
  type RunSandForgeResult,
} from "./orchestrator.ts";
import { createDockerSandboxProvider } from "./sandbox.ts";
import { gitWorktreeAdapter } from "./worktree.ts";

export interface CliOptions {
  target: string;
  mergePolicy: MergePolicy;
  agent: AgentKind;
  model?: string;
  image: string;
  gates: QualityGateCommands;
}

const VALID_AGENTS: ReadonlySet<AgentKind> = new Set([
  "claude",
  "codex",
  "antigravity",
]);

const USAGE =
  "Usage: sandforge <prompt|prd-file|github-issue-url> [--auto-merge] [--agent claude|codex|antigravity] [--model <name>] [--image <docker-image>] [--lint <cmd>] [--typecheck <cmd>] [--test <cmd>]";

export function parseCliArgs(argv: string[]): CliOptions {
  let target: string | undefined;
  let mergePolicy: MergePolicy = "human_review";
  let agent: AgentKind = "claude";
  let model: string | undefined;
  let image = "sandforge:latest";
  const gates: QualityGateCommands = {
    lint: "npm run lint",
    typecheck: "npm run typecheck",
    tddTests: "npm test",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--auto-merge") {
      mergePolicy = "auto_merge";
    } else if (arg === "--agent" && argv[i + 1]) {
      const candidate = argv[++i]! as AgentKind;
      if (!VALID_AGENTS.has(candidate)) {
        throw new Error(`Unknown agent "${candidate}". Expected one of: claude, codex, antigravity.`);
      }
      agent = candidate;
    } else if (arg === "--model" && argv[i + 1]) {
      model = argv[++i]!;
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

  return { target, mergePolicy, agent, model, image, gates };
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

function resolveHostAgentContainerConfig(kind: AgentKind): {
  mounts: string[];
  env: Record<string, string>;
} {
  const home = homedir();
  const mounts: string[] = [];
  const env: Record<string, string> = {};

  if (kind === "antigravity") {
    const agyBin = join(home, ".local", "bin", "agy");
    const geminiDir = join(home, ".gemini");
    if (existsSync(agyBin)) mounts.push(`${agyBin}:/usr/local/bin/agy:ro`);
    if (existsSync(geminiDir)) mounts.push(`${geminiDir}:/root/.gemini`);
  } else if (kind === "claude") {
    const claudeDir = join(home, ".claude");
    if (existsSync(claudeDir)) mounts.push(`${claudeDir}:/root/.claude`);
    if (process.env.ANTHROPIC_API_KEY) {
      env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
    }
  } else if (kind === "codex") {
    const codexDir = join(home, ".codex");
    if (existsSync(codexDir)) mounts.push(`${codexDir}:/root/.codex`);
    if (process.env.OPENAI_API_KEY) {
      env.OPENAI_API_KEY = process.env.OPENAI_API_KEY;
    }
  }

  return { mounts, env };
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const input = await loadInput(opts.target);
  const agent = createCliAgentRunner(opts.agent, opts.model);
  const { mounts, env } = resolveHostAgentContainerConfig(opts.agent);

  const result = await runSandForge(
    {
      repoDir: process.cwd(),
      input,
      mergePolicy: opts.mergePolicy,
      gates: opts.gates,
      branch: `sandforge/run-${Date.now()}`,
    },
    {
      worktree: gitWorktreeAdapter,
      sandbox: createDockerSandboxProvider({ image: opts.image, mounts, env }),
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
