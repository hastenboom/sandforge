#!/usr/bin/env -S node --experimental-strip-types
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { createCliAgentRunner, type AgentKind } from "./agent-adapter.ts";
import { writeHandoffFile } from "./handoff.ts";
import { loadInput } from "./input-loader.ts";
import type { GateStatus, MergePolicy, Task } from "./lifecycle.ts";
import {
  DEFAULT_VERIFY_GATES,
  runSandForge,
  type RunSandForgeResult,
  type VerifyGate,
} from "./orchestrator.ts";
import { createDockerSandboxProvider } from "./sandbox.ts";
import { gitWorktreeAdapter } from "./worktree.ts";

export interface CliOptions {
  target: string;
  mergePolicy: MergePolicy;
  agent: AgentKind;
  model?: string;
  image: string;
  verifyGates: VerifyGate[];
}

const VALID_AGENTS: ReadonlySet<AgentKind> = new Set([
  "claude",
  "codex",
  "antigravity",
]);

const USAGE =
  'Usage: sandforge <prompt|prd-file|github-issue-url> [--auto-merge] [--agent claude|codex|antigravity] [--model <name>] [--image <docker-image>] [--verify "name=cmd"]';

const ANSI = {
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  dim: "\x1b[2m",
  reset: "\x1b[0m",
};

function colorizeGateBadge(name: string, status: GateStatus): string {
  if (status === "pass") return `${name}${ANSI.green}✓${ANSI.reset}`;
  if (status === "fail") return `${name}${ANSI.red}✗${ANSI.reset}`;
  return `${name}${ANSI.dim}-${ANSI.reset}`;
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

function visibleLength(text: string): number {
  return text.replace(/\x1b\[[0-9;]*m/g, "").length;
}

export function formatTaskTable(tasks: Task[]): string {
  if (tasks.length === 0) return "(no tasks)";

  const verifyStrings = tasks.map((t) =>
    Object.entries(t.gates)
      .map(([name, status]) => colorizeGateBadge(name, status))
      .join(" "),
  );

  const idW = Math.max(2, ...tasks.map((t) => t.id.length));
  const titleW = Math.min(36, Math.max(4, ...tasks.map((t) => t.title.length)));
  const verifyW = Math.max(6, ...verifyStrings.map(visibleLength));

  const header = `${padVisible("ID", idW)}  ${padVisible("Task", titleW)}  ${padVisible("Verify", verifyW)}  Status`;
  const rule = `${"-".repeat(idW)}  ${"-".repeat(titleW)}  ${"-".repeat(verifyW)}  --------------`;

  const rows = tasks.map((t, i) => {
    const title =
      t.title.length > titleW ? `${t.title.slice(0, titleW - 1)}…` : t.title;
    return `${padVisible(t.id, idW)}  ${padVisible(title, titleW)}  ${padVisible(verifyStrings[i]!, verifyW)}  ${colorizeTaskStatus(t)}`;
  });

  const reports = tasks
    .filter((t) => t.report)
    .map((t) => `${ANSI.red}✗ Task ${t.id}:${ANSI.reset} ${t.report}`);

  return [header, rule, ...rows, ...reports].join("\n");
}

function parseVerifyPair(spec: string): VerifyGate {
  const idx = spec.indexOf("=");
  if (idx <= 0 || idx === spec.length - 1) {
    throw new Error(`Invalid --verify "${spec}". Expected "name=command".`);
  }
  return { name: spec.slice(0, idx).trim(), command: spec.slice(idx + 1).trim() };
}

function setGateCommand(gates: VerifyGate[], name: string, command: string): void {
  const existing = gates.find((g) => g.name === name);
  if (existing) {
    existing.command = command;
  } else {
    gates.push({ name, command });
  }
}

export function loadEnvDefaults(
  cwd = process.cwd(),
  sandforgeRoot = resolve(dirname(new URL(import.meta.url).pathname), ".."),
): void {
  if (typeof process.loadEnvFile !== "function") return;
  const projectEnv = join(cwd, ".env");
  const globalEnv = join(sandforgeRoot, ".env");
  // Load project .env first, then SandForge global .env as fallback (process.loadEnvFile preserves existing keys)
  if (existsSync(projectEnv)) process.loadEnvFile(projectEnv);
  if (resolve(globalEnv) !== resolve(projectEnv) && existsSync(globalEnv)) {
    process.loadEnvFile(globalEnv);
  }
}

export function parseCliArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): CliOptions {
  let target: string | undefined;
  let mergePolicy: MergePolicy =
    env.SANDFORGE_MERGE_POLICY === "auto_merge" ? "auto_merge" : "user_review";

  const envAgent = env.SANDFORGE_AGENT as AgentKind | undefined;
  let agent: AgentKind =
    envAgent && VALID_AGENTS.has(envAgent) ? envAgent : "claude";
  let model: string | undefined = env.SANDFORGE_MODEL || undefined;
  let image = env.SANDFORGE_IMAGE || "sandforge:latest";

  let verifyGates: VerifyGate[] = env.SANDFORGE_VERIFY_GATES
    ? env.SANDFORGE_VERIFY_GATES.split(",").map((s) => parseVerifyPair(s.trim()))
    : DEFAULT_VERIFY_GATES.map((g) => ({ ...g }));

  if (env.SANDFORGE_LINT) setGateCommand(verifyGates, "lint", env.SANDFORGE_LINT);
  if (env.SANDFORGE_TYPECHECK) setGateCommand(verifyGates, "typecheck", env.SANDFORGE_TYPECHECK);
  if (env.SANDFORGE_TEST) setGateCommand(verifyGates, "tdd", env.SANDFORGE_TEST);

  let customVerifyFromCli = false;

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
    } else if (arg === "--verify" && argv[i + 1]) {
      const gate = parseVerifyPair(argv[++i]!);
      if (!customVerifyFromCli) {
        verifyGates = [gate];
        customVerifyFromCli = true;
      } else {
        setGateCommand(verifyGates, gate.name, gate.command);
      }
    } else if (arg === "--lint" && argv[i + 1]) {
      setGateCommand(verifyGates, "lint", argv[++i]!);
    } else if (arg === "--typecheck" && argv[i + 1]) {
      setGateCommand(verifyGates, "typecheck", argv[++i]!);
    } else if (arg === "--test" && argv[i + 1]) {
      setGateCommand(verifyGates, "tdd", argv[++i]!);
    } else if (!arg.startsWith("-") && !target) {
      target = arg;
    } else {
      throw new Error(`Unknown or incomplete option: ${arg}\n${USAGE}`);
    }
  }

  if (!target) {
    throw new Error(USAGE);
  }

  return { target, mergePolicy, agent, model, image, verifyGates };
}

export function formatRunReport(result: RunSandForgeResult): string {
  if (result.status === "blocked") {
    return `${ANSI.red}✗ Blocked by prompt-injection guard:${ANSI.reset} ${(result.findings ?? []).join(", ")}`;
  }

  return [
    `SandForge (${result.state.container.status}, worktree ${result.state.worktree.status}):`,
    formatTaskTable(result.state.tasks),
  ].join("\n");
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function createStatusSpinner() {
  let frame = 0;
  let text = "";
  let timer: ReturnType<typeof setInterval> | undefined;

  const render = () => {
    if (!stdout.isTTY || !text) return;
    const icon = SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!;
    frame += 1;
    stdout.write(`\r\x1b[K${ANSI.green}${icon}${ANSI.reset} ${text}`);
  };

  return {
    setStatus(nextText: string) {
      text = nextText;
      if (!stdout.isTTY) return;
      if (!timer) {
        timer = setInterval(render, 80);
      }
      render();
    },
    log(line: string) {
      if (stdout.isTTY) stdout.write("\r\x1b[K");
      console.log(line);
      if (stdout.isTTY && text) render();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      text = "";
      if (stdout.isTTY) stdout.write("\r\x1b[K");
    },
  };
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
  const containerHome = "/tmp/sandforge-home";
  const mounts: string[] = [];
  const env: Record<string, string> = {};

  if (kind === "antigravity") {
    const agyBin = join(home, ".local", "bin", "agy");
    const geminiDir = join(home, ".gemini");
    if (existsSync(agyBin)) mounts.push(`${agyBin}:/usr/local/bin/agy:ro`);
    if (existsSync(geminiDir)) mounts.push(`${geminiDir}:${containerHome}/.gemini`);
  } else if (kind === "claude") {
    const claudeDir = join(home, ".claude");
    if (existsSync(claudeDir)) mounts.push(`${claudeDir}:${containerHome}/.claude`);
    if (process.env.ANTHROPIC_API_KEY) {
      env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
    }
  } else if (kind === "codex") {
    const codexDir = join(home, ".codex");
    if (existsSync(codexDir)) mounts.push(`${codexDir}:${containerHome}/.codex`);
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
  const spinner = createStatusSpinner();
  let activeModel = opts.model ?? "";

  const agent = createCliAgentRunner(opts.agent, {
    model: opts.model,
    onStatus(line) {
      if (line.startsWith("[model] ")) {
        activeModel = line.slice("[model] ".length);
        spinner.setStatus(`${activeModel} · thinking...`);
      } else if (line.startsWith("[usage] ")) {
        spinner.log(`  ${ANSI.dim}${line}${ANSI.reset}`);
      } else {
        const prefix = activeModel ? `${activeModel} · ` : "";
        spinner.setStatus(`${prefix}${line}`);
      }
    },
  });
  const { mounts, env } = resolveHostAgentContainerConfig(opts.agent);

  let result: RunSandForgeResult;
  try {
    result = await runSandForge(
      {
        repoDir: process.cwd(),
        input,
        mergePolicy: opts.mergePolicy,
        verifyGates: opts.verifyGates,
        branch: `sandforge/run-${Date.now()}`,
      },
      {
        worktree: gitWorktreeAdapter,
        sandbox: createDockerSandboxProvider({ image: opts.image, mounts, env }),
        agent,
        onReviewTask:
          opts.mergePolicy === "user_review"
            ? async (task) => {
                spinner.stop();
                return promptUserReview(task);
              }
            : undefined,
        onProgress(msg) {
          spinner.setStatus(msg);
          if (!msg.includes("running ")) {
            spinner.log(msg);
          }
        },
      },
    );
  } finally {
    spinner.stop();
  }

  const handoffPath = writeHandoffFile(result, { repoDir: process.cwd() });
  console.log(`\n${formatRunReport(result)}\nHandoff: ${handoffPath}`);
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
