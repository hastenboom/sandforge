#!/usr/bin/env -S node --experimental-strip-types
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { createCliAgentRunner, type AgentKind } from "./agent-adapter.ts";
import { loadInput } from "./input-loader.ts";
import type { GateStatus, MergePolicy, Task } from "./lifecycle.ts";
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

const ANSI = {
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  dim: "\x1b[2m",
  reset: "\x1b[0m",
};

function colorizeGate(status: GateStatus): string {
  if (status === "pass") return `${ANSI.green}✓${ANSI.reset}`;
  if (status === "fail") return `${ANSI.red}✗${ANSI.reset}`;
  return `${ANSI.dim}-${ANSI.reset}`;
}

function colorizeTaskStatus(task: Task): string {
  const label = task.status.replace(/_/g, " ");
  if (task.status === "merged" || task.status === "ready_to_merge") {
    return `${ANSI.green}✓ ${label}${ANSI.reset}`;
  }
  if (task.status === "failed" || task.status === "unfixable") {
    return `${ANSI.red}✗ ${label}${ANSI.reset}`;
  }
  if (task.status === "discarded") {
    return `${ANSI.yellow}- ${label}${ANSI.reset}`;
  }
  return `${ANSI.dim}${label}${ANSI.reset}`;
}

function padVisible(text: string, width: number): string {
  const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
  return text + " ".repeat(Math.max(0, width - plain.length));
}

export function formatTaskTable(tasks: Task[]): string {
  if (tasks.length === 0) return "(no tasks)";

  const idW = Math.max(2, ...tasks.map((t) => t.id.length));
  const titleW = Math.min(44, Math.max(5, ...tasks.map((t) => t.title.length)));
  const gateW = 5;
  const statusW = 16;

  const sep = `+-${"-".repeat(idW)}-+-${"-".repeat(titleW)}-+-${"-".repeat(gateW)}-+-${"-".repeat(gateW)}-+-${"-".repeat(gateW)}-+-${"-".repeat(statusW)}-+`;
  const header = `| ${padVisible("ID", idW)} | ${padVisible("Task", titleW)} | ${padVisible("Lint", gateW)} | ${padVisible("Types", gateW)} | ${padVisible("TDD", gateW)} | ${padVisible("Status", statusW)} |`;

  const rows = tasks.map((t) => {
    const title =
      t.title.length > titleW ? `${t.title.slice(0, titleW - 1)}…` : t.title;
    return `| ${padVisible(t.id, idW)} | ${padVisible(title, titleW)} | ${padVisible(colorizeGate(t.gates.lint), gateW)} | ${padVisible(colorizeGate(t.gates.typecheck), gateW)} | ${padVisible(colorizeGate(t.gates.tddTests), gateW)} | ${padVisible(colorizeTaskStatus(t), statusW)} |`;
  });

  const reports = tasks
    .filter((t) => t.report)
    .map((t) => `${ANSI.red}✗ Task ${t.id} report:${ANSI.reset} ${t.report}`);

  return [sep, header, sep, ...rows, sep, ...reports].join("\n");
}

export function loadEnvDefaults(cwd = process.cwd()): void {
  const envPath = join(cwd, ".env");
  if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
    process.loadEnvFile(envPath);
  }
}

export function parseCliArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): CliOptions {
  let target: string | undefined;
  let mergePolicy: MergePolicy =
    env.SANDFORGE_MERGE_POLICY === "auto_merge" ? "auto_merge" : "human_review";

  const envAgent = env.SANDFORGE_AGENT as AgentKind | undefined;
  let agent: AgentKind =
    envAgent && VALID_AGENTS.has(envAgent) ? envAgent : "claude";
  let model: string | undefined = env.SANDFORGE_MODEL || undefined;
  let image = env.SANDFORGE_IMAGE || "sandforge:latest";
  const gates: QualityGateCommands = {
    lint: env.SANDFORGE_LINT || "npm run lint",
    typecheck: env.SANDFORGE_TYPECHECK || "npm run typecheck",
    tddTests: env.SANDFORGE_TEST || "npm test",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--auto-merge") {
      mergePolicy = "auto_merge";
    } else if (arg === "--agent" && argv[i + 1]) {
      const candidate = argv[++i]! as AgentKind;
      if (!VALID_AGENTS.has(candidate)) {
        throw new Error(
          `Unknown agent "${candidate}". Expected one of: claude, codex, antigravity.`,
        );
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
    return `${ANSI.red}✗ Blocked by prompt-injection guard:${ANSI.reset} ${(result.findings ?? []).join(", ")}`;
  }

  return [
    `SandForge run finished (container: ${result.state.container.status}, worktree: ${result.state.worktree.status}).`,
    formatTaskTable(result.state.tasks),
  ].join("\n");
}

async function promptUserReview(task: Task): Promise<"merge" | "discard"> {
  console.log(`\n${formatTaskTable([task])}`);
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question(
      `Merge Task ${task.id} into main? [y/N] `,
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
  loadEnvDefaults();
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
        opts.mergePolicy === "human_review" ? promptUserReview : undefined,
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
