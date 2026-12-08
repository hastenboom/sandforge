import { join } from "node:path";
import {
  areDependenciesSatisfied,
  createInitialState,
  findTask,
  getTeardownStatus,
  getWaitingTasks,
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
): Promise<{ passed: boolean; failedGate?: string; output: string }> {
  for (const gate of gates) {
    onProgress?.(`  [Verify Gate] running ${gate.name}...`);
    const res = await sandbox.exec(gate.command);
    if (res.exitCode !== 0) {
      onProgress?.(`  [Verify Gate] ${gate.name} FAILED`);
      return { passed: false, failedGate: gate.name, output: res.output };
    }
    onProgress?.(`  [Verify Gate] ${gate.name} passed`);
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

async function executeAndRecoverTask(
  initialState: SandForgeState,
  taskId: string,
  taskIndexLabel: string,
  baseBranch: string,
  repoDir: string,
  worktree: WorktreeAdapter,
  sandbox: SandboxInstance,
  gates: VerifyGate[],
  agent: AgentRunner,
  onReviewTask?: (task: Task) => Promise<"merge" | "discard">,
  onProgress?: (message: string) => void,
): Promise<SandForgeState> {
  let state = initialState;
  const task = findTask(state, taskId)!;
  const taskBranch = `${baseBranch}-task-${task.id}`;

  onProgress?.(`${taskIndexLabel} Task ${task.id}: ${task.title}`);
  await sandbox.exec(`git checkout -B ${taskBranch}`);
  await agent.implementTask(task, sandbox);
  let gateResult = await runVerifyGates(sandbox, gates, onProgress);

  const depsSatisfied = areDependenciesSatisfied(state, task);
  const outcome = !gateResult.passed && depsSatisfied ? "isolated_bug" : undefined;

  if (task.status === "waiting_dependency") {
    state = reduce(state, {
      type: "ANALYZE_AND_RECOVER",
      taskId: task.id,
      fixSucceeds: gateResult.passed,
      failedGate: gateResult.failedGate,
    });
  } else {
    state = reduce(state, {
      type: "RUN_TASK",
      taskId: task.id,
      outcome,
      failedGate: gateResult.failedGate,
    });
  }

  let updated = findTask(state, taskId)!;
  if (updated.status === "failed" && updated.failureReason === "dependency_missing") {
    onProgress?.(`  Task ${task.id} deferred (waiting on dependency ${task.dependsOn.join(", ")})`);
    state = reduce(state, { type: "ANALYZE_AND_RECOVER", taskId: updated.id });
    updated = findTask(state, taskId)!;
  }

  while (updated.status === "failed") {
    onProgress?.(`  Task ${task.id} failed Verify Gate (${gateResult.failedGate ?? "unknown"}); attempting fix...`);
    await agent.fixTask(updated, gateResult.output, sandbox);
    gateResult = await runVerifyGates(sandbox, gates, onProgress);
    state = reduce(state, {
      type: "ANALYZE_AND_RECOVER",
      taskId: updated.id,
      fixSucceeds: gateResult.passed,
      failedGate: gateResult.failedGate,
    });
    updated = findTask(state, taskId)!;
  }

  state = await reviewIfReady(state, updated.id, onReviewTask);
  const finalTask = findTask(state, taskId)!;

  if (finalTask.status === "merged") {
    const commitMsg = shellQuote(`feat(${finalTask.id}): ${finalTask.title}`);
    await sandbox.exec(
      `git add -A && (git diff --cached --quiet || git commit -m ${commitMsg})`,
    );
    worktree.mergeBranch({ repoDir, branch: taskBranch });
    await sandbox.exec(`git checkout ${baseBranch}`);
    await sandbox.exec(`git merge --ff-only ${taskBranch}`);
    onProgress?.(`  Task ${task.id} merged to main.`);
  } else {
    await sandbox.exec(`git reset --hard HEAD`);
    await sandbox.exec(`git checkout ${baseBranch}`);
    onProgress?.(`  Task ${task.id} finished with status: ${finalTask.status}.`);
  }

  return state;
}

/**
 * Orchestrates a full SandForge run:
 * input safety scan -> isolated Git worktree -> sandbox container ->
 * task decomposition & Verify Gate execution -> per-task commit/merge -> teardown.
 */
export async function runSandForge(
  options: RunSandForgeOptions,
  deps: OrchestratorDeps,
): Promise<RunSandForgeResult> {
  const verifyGates = options.verifyGates ?? DEFAULT_VERIFY_GATES;
  const branch = options.branch ?? "sandforge/run-01";
  const worktreeName = branch.replace(/[^a-zA-Z0-9._-]+/g, "-");
  const worktreeDir = join(options.repoDir, ".sandforge", "worktrees", worktreeName);

  deps.onProgress?.("[1/4] Scanning input for prompt injection...");
  const scan = scanInput(options.input);
  let state = createInitialState({
    mergePolicy: options.mergePolicy,
    maxIterations: options.maxIterations ?? 2,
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

  deps.onProgress?.(`[2/4] Creating isolated Git worktree (${branch})...`);
  deps.worktree.createWorktree({ repoDir: options.repoDir, branch, worktreeDir });
  state = reduce(state, { type: "CREATE_WORKTREE", branch });

  deps.onProgress?.("[3/4] Starting Docker sandbox container...");
  const sandbox = await deps.sandbox.start({
    worktreeDir,
    repoDir: options.repoDir,
  });
  state = reduce(state, { type: "START_CONTAINER" });

  let runFailed = false;
  try {
    deps.onProgress?.("[4/4] Decomposing requirements inside container...");
    const specs = await deps.agent.decompose(options.input, sandbox);
    state = reduce(state, {
      type: "DECOMPOSE_TASKS",
      tasks: specs,
      gateNames: verifyGates.map((g) => g.name),
    });

    for (let i = 0; i < specs.length; i += 1) {
      const spec = specs[i]!;
      state = await executeAndRecoverTask(
        state,
        spec.id,
        `[${i + 1}/${specs.length}]`,
        branch,
        options.repoDir,
        deps.worktree,
        sandbox,
        verifyGates,
        deps.agent,
        deps.onReviewTask,
        deps.onProgress,
      );
    }

    // Re-evaluate waiting_dependency tasks once their dependencies have settled
    let madeProgress = true;
    while (madeProgress) {
      madeProgress = false;
      for (const wt of getWaitingTasks(state)) {
        if (!areDependenciesSatisfied(state, wt)) {
          const prevStatus = wt.status;
          state = reduce(state, { type: "ANALYZE_AND_RECOVER", taskId: wt.id });
          if (findTask(state, wt.id)?.status !== prevStatus) {
            madeProgress = true;
          }
          continue;
        }
        state = await executeAndRecoverTask(
          state,
          wt.id,
          "[retry]",
          branch,
          options.repoDir,
          deps.worktree,
          sandbox,
          verifyGates,
          deps.agent,
          deps.onReviewTask,
          deps.onProgress,
        );
        madeProgress = true;
      }
    }
  } catch (err) {
    runFailed = true;
    throw err;
  } finally {
    if (runFailed || getTeardownStatus(state).ready) {
      deps.onProgress?.("Tearing down Docker container and Git worktree...");
      await sandbox.destroy();
      deps.worktree.removeWorktree({ repoDir: options.repoDir, worktreeDir, branch });
    }
  }

  if (getTeardownStatus(state).ready) {
    state = reduce(state, { type: "TEARDOWN_SANDBOX" });
  }
  return { status: "completed", state };
}
