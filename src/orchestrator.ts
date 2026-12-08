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

export interface QualityGateCommands {
  lint: string;
  typecheck: string;
  tddTests: string;
}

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
}

export interface RunSandForgeOptions {
  repoDir: string;
  input: RawInput;
  mergePolicy: MergePolicy;
  gates: QualityGateCommands;
  branch?: string;
  maxIterations?: number;
}

export interface RunSandForgeResult {
  status: "blocked" | "completed";
  state: SandForgeState;
  findings?: string[];
}

async function runQualityGates(
  sandbox: SandboxInstance,
  gates: QualityGateCommands,
): Promise<{ passed: boolean; output: string }> {
  for (const cmd of [gates.lint, gates.typecheck, gates.tddTests]) {
    const res = await sandbox.exec(cmd);
    if (res.exitCode !== 0) {
      return { passed: false, output: res.output };
    }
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
  baseBranch: string,
  repoDir: string,
  worktree: WorktreeAdapter,
  sandbox: SandboxInstance,
  gates: QualityGateCommands,
  agent: AgentRunner,
  onReviewTask?: (task: Task) => Promise<"merge" | "discard">,
): Promise<SandForgeState> {
  let state = initialState;
  const task = findTask(state, taskId)!;
  const taskBranch = `${baseBranch}-task-${task.id}`;

  await sandbox.exec(`git checkout -B ${taskBranch}`);
  await agent.implementTask(task, sandbox);
  let gateResult = await runQualityGates(sandbox, gates);

  const depsSatisfied = areDependenciesSatisfied(state, task);
  const outcome = !gateResult.passed && depsSatisfied ? "isolated_bug" : undefined;

  if (task.status === "waiting_dependency") {
    state = reduce(state, {
      type: "ANALYZE_AND_RECOVER",
      taskId: task.id,
      fixSucceeds: gateResult.passed,
    });
  } else {
    state = reduce(state, { type: "RUN_TASK", taskId: task.id, outcome });
  }

  let updated = findTask(state, taskId)!;
  if (updated.status === "failed" && updated.failureReason === "dependency_missing") {
    state = reduce(state, { type: "ANALYZE_AND_RECOVER", taskId: updated.id });
    updated = findTask(state, taskId)!;
  }

  while (updated.status === "failed") {
    await agent.fixTask(updated, gateResult.output, sandbox);
    gateResult = await runQualityGates(sandbox, gates);
    state = reduce(state, {
      type: "ANALYZE_AND_RECOVER",
      taskId: updated.id,
      fixSucceeds: gateResult.passed,
    });
    updated = findTask(state, taskId)!;
  }

  state = await reviewIfReady(state, updated.id, onReviewTask);
  const finalTask = findTask(state, taskId)!;

  if (finalTask.status === "merged") {
    worktree.mergeBranch({ repoDir, branch: taskBranch });
    await sandbox.exec(`git checkout ${baseBranch}`);
    await sandbox.exec(`git merge --ff-only ${taskBranch}`);
  } else {
    await sandbox.exec(`git reset --hard HEAD`);
    await sandbox.exec(`git checkout ${baseBranch}`);
  }

  return state;
}

/**
 * Orchestrates a full SandForge run:
 * input safety scan -> isolated Git worktree -> sandbox container ->
 * task decomposition & quality-gated execution -> merge/discard -> teardown.
 */
export async function runSandForge(
  options: RunSandForgeOptions,
  deps: OrchestratorDeps,
): Promise<RunSandForgeResult> {
  const branch = options.branch ?? "sandforge/run-01";
  const worktreeName = branch.replace(/[^a-zA-Z0-9._-]+/g, "-");
  const worktreeDir = join(options.repoDir, ".sandforge", "worktrees", worktreeName);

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
    return { status: "blocked", state, findings: scan.findings };
  }

  deps.worktree.createWorktree({ repoDir: options.repoDir, branch, worktreeDir });
  state = reduce(state, { type: "CREATE_WORKTREE", branch });

  const sandbox = await deps.sandbox.start({
    worktreeDir,
    repoDir: options.repoDir,
  });
  state = reduce(state, { type: "START_CONTAINER" });

  let runFailed = false;
  try {
    const specs = await deps.agent.decompose(options.input, sandbox);
    state = reduce(state, { type: "DECOMPOSE_TASKS", tasks: specs });

    for (const spec of specs) {
      state = await executeAndRecoverTask(
        state,
        spec.id,
        branch,
        options.repoDir,
        deps.worktree,
        sandbox,
        options.gates,
        deps.agent,
        deps.onReviewTask,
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
          branch,
          options.repoDir,
          deps.worktree,
          sandbox,
          options.gates,
          deps.agent,
          deps.onReviewTask,
        );
        madeProgress = true;
      }
    }
  } catch (err) {
    runFailed = true;
    throw err;
  } finally {
    if (runFailed || getTeardownStatus(state).ready) {
      await sandbox.destroy();
      deps.worktree.removeWorktree({ repoDir: options.repoDir, worktreeDir, branch });
    }
  }

  if (getTeardownStatus(state).ready) {
    state = reduce(state, { type: "TEARDOWN_SANDBOX" });
  }
  return { status: "completed", state };
}
