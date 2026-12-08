import { join } from "node:path";
import {
  areDependenciesSatisfied,
  createInitialState,
  findTask,
  getTeardownStatus,
  isTerminalTask,
  reduce,
  type MergePolicy,
  type SandForgeState,
  type Task,
  type TaskSpec,
} from "./lifecycle.ts";
import { scanInput, type RawInput } from "./prompt-guard.ts";
import type { SandboxInstance, SandboxProvider } from "./sandbox.ts";
import type { WorktreeAdapter } from "./worktree.ts";

export interface VerifyGate {
  name: string;
  command: string;
}

export const DEFAULT_VERIFY_GATES: VerifyGate[] = [
  { name: "lint", command: "npm run lint" },
  { name: "typecheck", command: "npm run typecheck" },
  { name: "tdd", command: "npm test" },
];

export interface AgentRunner {
  decompose(input: RawInput, sandbox?: SandboxInstance): Promise<TaskSpec[]>;
  implementTask(task: Task, sandbox: SandboxInstance): Promise<void>;
  fixTask(task: Task, failureOutput: string, sandbox: SandboxInstance): Promise<void>;
}

export interface OrchestratorDeps {
  worktree: WorktreeAdapter;
  sandbox: SandboxProvider;
  agent: AgentRunner;
  onReviewTask?: (task: Task) => Promise<"merge" | "discard">;
  onProgress?: (message: string) => void;
}

export interface RunSandForgeOptions {
  repoDir: string;
  input: RawInput;
  mergePolicy: MergePolicy;
  verifyGates?: VerifyGate[];
  branch?: string;
  maxIterations?: number;
}

export interface RunSandForgeResult {
  status: "blocked" | "completed";
  state: SandForgeState;
  findings?: string[];
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function runVerifyGates(
  sandbox: SandboxInstance,
  gates: VerifyGate[],
  onProgress?: (message: string) => void,
  prefix = "",
): Promise<{ passed: boolean; failedGate?: string; output: string }> {
  for (const gate of gates) {
    onProgress?.(`${prefix}[Verify Gate] running ${gate.name}...`);
    const res = await sandbox.exec(gate.command);
    if (res.exitCode !== 0) {
      onProgress?.(`${prefix}[Verify Gate] ${gate.name} FAILED`);
      return { passed: false, failedGate: gate.name, output: res.output };
    }
    onProgress?.(`${prefix}[Verify Gate] ${gate.name} passed`);
  }
  return { passed: true, output: "" };
}

async function reviewIfReady(
  state: SandForgeState,
  taskId: string,
  onReviewTask?: (task: Task) => Promise<"merge" | "discard">,
): Promise<SandForgeState> {
  const task = findTask(state, taskId);
  if (!task || task.status !== "ready_to_merge" || !onReviewTask) {
    return state;
  }
  const decision = await onReviewTask(task);
  return reduce(state, {
    type: decision === "merge" ? "APPROVE_AND_MERGE" : "DISCARD_TASK",
    taskId: task.id,
  });
}

interface TaskWaveOutcome {
  taskId: string;
  taskBranch: string;
  taskWorktreeDir: string;
  taskSandbox: SandboxInstance;
  attempts: number;
  passed: boolean;
  failedGate?: string;
}

async function runTaskInIsolatedSandbox(
  task: Task,
  baseBranch: string,
  repoDir: string,
  maxIterations: number,
  gates: VerifyGate[],
  deps: OrchestratorDeps,
): Promise<TaskWaveOutcome> {
  const taskBranch = `${baseBranch}-task-${task.id}`;
  const safeName = taskBranch.replace(/[^a-zA-Z0-9._-]+/g, "-");
  const taskWorktreeDir = join(repoDir, ".sandforge", "worktrees", safeName);

  deps.worktree.createWorktree({
    repoDir,
    branch: taskBranch,
    worktreeDir: taskWorktreeDir,
  });
  const taskSandbox = await deps.sandbox.start({
    worktreeDir: taskWorktreeDir,
    repoDir,
  });

  const prefix = `[Task ${task.id}] `;
  deps.onProgress?.(`${prefix}${task.title}`);

  let attempts = 1;
  await deps.agent.implementTask(task, taskSandbox);
  let gateResult = await runVerifyGates(taskSandbox, gates, deps.onProgress, prefix);

  while (!gateResult.passed && attempts < maxIterations) {
    attempts += 1;
    deps.onProgress?.(`${prefix}Verify Gate (${gateResult.failedGate ?? "unknown"}) failed; fixing (attempt ${attempts}/${maxIterations})...`);
    await deps.agent.fixTask(task, gateResult.output, taskSandbox);
    gateResult = await runVerifyGates(taskSandbox, gates, deps.onProgress, prefix);
  }

  return {
    taskId: task.id,
    taskBranch,
    taskWorktreeDir,
    taskSandbox,
    attempts,
    passed: gateResult.passed,
    failedGate: gateResult.failedGate,
  };
}

function hasFailedDependency(state: SandForgeState, task: Task): boolean {
  return task.dependsOn.some((depId) => {
    const dep = findTask(state, depId);
    return dep !== undefined && (dep.status === "discarded" || dep.status === "unfixable");
  });
}

/**
 * Orchestrates a full SandForge run:
 * input safety scan -> isolated Git worktree -> sandbox container ->
 * dependency-ordered parallel task waves -> per-task commit/merge -> teardown.
 */
export async function runSandForge(
  options: RunSandForgeOptions,
  deps: OrchestratorDeps,
): Promise<RunSandForgeResult> {
  const verifyGates = options.verifyGates ?? DEFAULT_VERIFY_GATES;
  const maxIterations = options.maxIterations ?? 2;
  const branch = options.branch ?? "sandforge/run-01";
  const worktreeName = branch.replace(/[^a-zA-Z0-9._-]+/g, "-");
  const worktreeDir = join(options.repoDir, ".sandforge", "worktrees", worktreeName);

  deps.onProgress?.("[1/4] Scanning input for prompt injection...");
  const scan = scanInput(options.input);
  let state = createInitialState({
    mergePolicy: options.mergePolicy,
    maxIterations,
  });

  state = reduce(state, {
    type: "LOAD_INPUT",
    kind: options.input.kind,
    label: options.input.label,
    hasInjection: !scan.safe,
  });
  state = reduce(state, { type: "RUN_PROMPT_GUARD" });

  if (!scan.safe) {
    deps.onProgress?.(`[blocked] Prompt injection detected: ${scan.findings.join(", ")}`);
    return { status: "blocked", state, findings: scan.findings };
  }

  deps.onProgress?.(`[2/4] Creating base Git worktree (${branch})...`);
  deps.worktree.createWorktree({ repoDir: options.repoDir, branch, worktreeDir });
  state = reduce(state, { type: "CREATE_WORKTREE", branch });

  deps.onProgress?.("[3/4] Starting decomposition sandbox...");
  const decomposeSandbox = await deps.sandbox.start({
    worktreeDir,
    repoDir: options.repoDir,
  });
  state = reduce(state, { type: "START_CONTAINER" });

  let runFailed = false;
  try {
    deps.onProgress?.("[4/4] Decomposing requirements inside container...");
    const specs = await deps.agent.decompose(options.input, decomposeSandbox);
    state = reduce(state, {
      type: "DECOMPOSE_TASKS",
      tasks: specs,
      gateNames: verifyGates.map((g) => g.name),
    });

    await decomposeSandbox.destroy();
    deps.worktree.removeWorktree({ repoDir: options.repoDir, worktreeDir, branch });

    // Execute ready tasks in parallel waves until all tasks are terminal or blocked
    while (true) {
      // Mark tasks whose dependency was discarded/unfixable as unfixable immediately
      for (const t of state.tasks) {
        if (!isTerminalTask(t) && hasFailedDependency(state, t)) {
          state = reduce(state, { type: "RUN_TASK", taskId: t.id });
          state = reduce(state, { type: "ANALYZE_AND_RECOVER", taskId: t.id });
        }
      }

      const readyWave = state.tasks.filter(
        (t) => t.status === "pending" && areDependenciesSatisfied(state, t),
      );
      if (readyWave.length === 0) break;

      deps.onProgress?.(
        `Running ${readyWave.length} task(s) in parallel: ${readyWave.map((t) => t.id).join(", ")}`,
      );

      const waveOutcomes = await Promise.all(
        readyWave.map((t) =>
          runTaskInIsolatedSandbox(t, branch, options.repoDir, maxIterations, verifyGates, deps),
        ),
      );

      for (const outcome of waveOutcomes) {
        try {
          state = reduce(state, {
            type: "RUN_TASK",
            taskId: outcome.taskId,
            outcome: outcome.passed ? undefined : "isolated_bug",
            failedGate: outcome.failedGate,
          });

          for (let attempt = 1; attempt < outcome.attempts; attempt += 1) {
            const isLast = attempt === outcome.attempts - 1;
            state = reduce(state, {
              type: "ANALYZE_AND_RECOVER",
              taskId: outcome.taskId,
              fixSucceeds: isLast ? outcome.passed : false,
              failedGate: outcome.failedGate,
            });
          }

          state = await reviewIfReady(state, outcome.taskId, deps.onReviewTask);
          const finalTask = findTask(state, outcome.taskId)!;

          if (finalTask.status === "merged") {
            const commitMsg = `feat(${finalTask.id}): ${finalTask.title}`;
            if (deps.worktree.commitWorktree) {
              deps.worktree.commitWorktree({
                worktreeDir: outcome.taskWorktreeDir,
                message: commitMsg,
              });
            } else {
              await outcome.taskSandbox.exec(
                `git add -A && (git diff --cached --quiet || git commit -m ${shellQuote(commitMsg)})`,
              );
            }
            deps.worktree.mergeBranch({
              repoDir: options.repoDir,
              branch: outcome.taskBranch,
            });
            deps.onProgress?.(`[Task ${finalTask.id}] merged to main.`);
          } else {
            deps.onProgress?.(`[Task ${finalTask.id}] finished: ${finalTask.status}.`);
          }
        } finally {
          await outcome.taskSandbox.destroy();
          deps.worktree.removeWorktree({
            repoDir: options.repoDir,
            worktreeDir: outcome.taskWorktreeDir,
            branch: outcome.taskBranch,
          });
        }
      }
    }
  } catch (err) {
    runFailed = true;
    await decomposeSandbox.destroy().catch(() => {});
    deps.worktree.removeWorktree({ repoDir: options.repoDir, worktreeDir, branch });
    throw err;
  } finally {
    if (!runFailed && getTeardownStatus(state).ready) {
      state = reduce(state, { type: "TEARDOWN_SANDBOX" });
    }
  }

  return { status: "completed", state };
}
