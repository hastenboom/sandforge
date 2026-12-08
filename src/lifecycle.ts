/**
 * SandForge Orchestration Lifecycle State Machine
 *
 * Pure state machine validated via throwaway prototype on branch:
 *   `prototype/sandforge-lifecycle` (sandforge-lifecycle.prototype.html)
 *
 * Combines Sandcastle's isolated Git worktree + container lifecycle with
 * SandForge's prompt-injection guard, task decomposition, quality gates
 * (lint, typecheck, TDD), dependency-aware failure recovery, manual task
 * discard, user-vs-auto merge policy, and explicit container teardown rules.
 */

export type InputKind = "prompt" | "prd" | "github_issue";

export interface InputSource {
  kind: InputKind;
  label: string;
  hasInjection?: boolean;
}

export type PromptSafety = "unchecked" | "safe" | "injection_detected";
export type WorktreeStatus = "none" | "ready" | "cleaned";
export type ContainerStatus = "stopped" | "running" | "destroyed";
export type MergePolicy = "user_review" | "auto_merge";
export type GateStatus = "pending" | "pass" | "fail";
export type FailureReason = "dependency_missing" | "isolated_bug" | null;

export type TaskStatus =
  | "pending"
  | "running"
  | "ready_to_merge"
  | "failed"
  | "waiting_dependency"
  | "unfixable"
  | "discarded"
  | "merged";

export type TaskGates = Record<string, GateStatus>;

export interface Task {
  id: string;
  title: string;
  dependsOn: string[];
  status: TaskStatus;
  gates: TaskGates;
  failureReason: FailureReason;
  attempts: number;
  report: string | null;
}

export interface TaskSpec {
  id: string;
  title: string;
  dependsOn?: string[];
}

export interface ChangeSummary {
  status: "info" | "ok" | "blocked" | "warn";
  message: string;
  changedKeys: string[];
  changedTaskId: string | null;
}

export interface LogEntry {
  message: string;
  blocked: boolean;
}

export interface SandForgeState {
  inputSource: InputSource | null;
  promptSafety: PromptSafety;
  worktree: {
    status: WorktreeStatus;
    branch: string | null;
    hostHooksRan: boolean;
  };
  container: {
    status: ContainerStatus;
    sandboxHooksRan: boolean;
  };
  mergePolicy: MergePolicy;
  maxIterations: number;
  tasks: Task[];
  mainCommits: string[];
  lastChange: ChangeSummary;
  log: LogEntry[];
}

export type SandForgeAction =
  | { type: "SET_MERGE_POLICY"; policy: MergePolicy }
  | { type: "LOAD_INPUT"; kind: InputKind; label: string; hasInjection?: boolean }
  | { type: "RUN_PROMPT_GUARD" }
  | { type: "CREATE_WORKTREE"; branch?: string }
  | { type: "START_CONTAINER" }
  | { type: "DECOMPOSE_TASKS"; tasks: TaskSpec[]; gateNames?: string[] }
  | { type: "RUN_TASK"; taskId: string; outcome?: "isolated_bug"; failedGate?: string }
  | { type: "ANALYZE_AND_RECOVER"; taskId: string; fixSucceeds?: boolean; failedGate?: string }
  | { type: "APPROVE_AND_MERGE"; taskId: string }
  | { type: "DISCARD_TASK"; taskId: string }
  | { type: "TEARDOWN_SANDBOX" }
  | { type: "ABORT_RUN" };

export interface ActionCheck {
  ok: boolean;
  reason?: string;
}

export interface TeardownStatus {
  active: boolean;
  ready: boolean;
  unresolved: Task[];
  reason: string;
}

const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "merged",
  "discarded",
  "unfixable",
]);

export function isTerminalTask(task: Task): boolean {
  return TERMINAL_STATUSES.has(task.status);
}

export function createTask(
  spec: TaskSpec,
  gateNames: string[] = ["lint", "typecheck", "tdd"],
): Task {
  const gates: TaskGates = {};
  for (const name of gateNames) {
    gates[name] = "pending";
  }
  return {
    id: spec.id,
    title: spec.title,
    dependsOn: [...(spec.dependsOn ?? [])],
    status: "pending",
    gates,
    failureReason: null,
    attempts: 0,
    report: null,
  };
}

export function createInitialState(
  overrides: Partial<SandForgeState> = {},
): SandForgeState {
  return {
    inputSource: null,
    promptSafety: "unchecked",
    worktree: {
      status: "none",
      branch: null,
      hostHooksRan: false,
    },
    container: {
      status: "stopped",
      sandboxHooksRan: false,
    },
    mergePolicy: "user_review",
    maxIterations: 2,
    tasks: [],
    mainCommits: ["initial-snapshot"],
    lastChange: {
      status: "info",
      message: "Ready. Provide a prompt, PRD, or GitHub issue to begin.",
      changedKeys: [],
      changedTaskId: null,
    },
    log: [],
    ...overrides,
  };
}

export function getTeardownStatus(state: SandForgeState): TeardownStatus {
  const active =
    state.container.status === "running" || state.worktree.status === "ready";
  if (!active) {
    return {
      active: false,
      ready: false,
      unresolved: [],
      reason: "No active container or worktree.",
    };
  }
  const unresolved = state.tasks.filter((t) => !isTerminalTask(t));
  if (unresolved.length > 0) {
    const list = unresolved
      .map((t) => `${t.id} (${t.status.replace(/_/g, " ")})`)
      .join(", ");
    return {
      active: true,
      ready: false,
      unresolved,
      reason: `Container still needed — unresolved tasks: ${list}. Merge, discard, or finalize them first (or Force Abort).`,
    };
  }
  return {
    active: true,
    ready: true,
    unresolved: [],
    reason:
      state.tasks.length === 0
        ? "Ready to destroy (no tasks created)."
        : "Ready to destroy — all tasks are finalized (merged, discarded, or unfixable).",
  };
}

function cloneState(state: SandForgeState): SandForgeState {
  return structuredClone(state);
}

function addLog(next: SandForgeState, message: string, blocked = false): void {
  next.log.unshift({ message, blocked });
}

function reject(state: SandForgeState, message: string): SandForgeState {
  const next = cloneState(state);
  next.lastChange = {
    status: "blocked",
    message: `Blocked: ${message}`,
    changedKeys: [],
    changedTaskId: null,
  };
  addLog(next, `Blocked: ${message}`, true);
  return next;
}

export function findTask(state: SandForgeState, taskId: string): Task | undefined {
  return state.tasks.find((t) => t.id === taskId);
}

export function areDependenciesSatisfied(state: SandForgeState, task: Task): boolean {
  return task.dependsOn.every((depId) => {
    const dep = findTask(state, depId);
    return (
      dep !== undefined &&
      (dep.status === "ready_to_merge" || dep.status === "merged")
    );
  });
}

export function getWaitingTasks(state: SandForgeState): Task[] {
  return state.tasks.filter((t) => t.status === "waiting_dependency");
}

export function hasMergedTasks(state: SandForgeState): boolean {
  return state.tasks.some((t) => t.status === "merged");
}

function getDiscardedDependencies(state: SandForgeState, task: Task): string[] {
  return task.dependsOn.filter((depId) => {
    const dep = findTask(state, depId);
    return dep !== undefined && dep.status === "discarded";
  });
}

function setAllGates(gates: TaskGates, status: GateStatus): TaskGates {
  const next: TaskGates = {};
  for (const key of Object.keys(gates)) {
    next[key] = status;
  }
  return next;
}
function tryAutoMerge(next: SandForgeState, task: Task): boolean {
  if (next.mergePolicy !== "auto_merge") return false;
  if (task.status !== "ready_to_merge") return false;
  task.status = "merged";
  next.mainCommits.push(`merge(${task.id}): ${task.title}`);
  return true;
}

export function canPerform(
  state: SandForgeState,
  action: SandForgeAction,
): ActionCheck {
  switch (action.type) {
    case "SET_MERGE_POLICY":
      return { ok: true };

    case "LOAD_INPUT":
      if (state.container.status === "running") {
        return {
          ok: false,
          reason: "Tear down the active container before starting a new run.",
        };
      }
      return { ok: true };

    case "RUN_PROMPT_GUARD":
      if (!state.inputSource) {
        return {
          ok: false,
          reason: "Load a prompt, PRD, or GitHub issue first.",
        };
      }
      return { ok: true };

    case "CREATE_WORKTREE":
      if (!state.inputSource) {
        return { ok: false, reason: "Load an input first." };
      }
      if (state.promptSafety !== "safe") {
        return {
          ok: false,
          reason:
            "Input must pass prompt-injection guard before creating a worktree.",
        };
      }
      if (state.worktree.status === "ready") {
        return { ok: false, reason: "Worktree is already created." };
      }
      return { ok: true };

    case "START_CONTAINER":
      if (state.worktree.status !== "ready") {
        return {
          ok: false,
          reason:
            "Create the Git worktree snapshot before starting the Docker container.",
        };
      }
      if (state.container.status === "running") {
        return { ok: false, reason: "Container is already running." };
      }
      return { ok: true };

    case "DECOMPOSE_TASKS":
      if (state.container.status !== "running") {
        return {
          ok: false,
          reason:
            "Start the Docker container before decomposing requirements into tasks.",
        };
      }
      if (state.tasks.length > 0) {
        return {
          ok: false,
          reason: "Tasks are already decomposed for this run.",
        };
      }
      if (action.tasks.length === 0) {
        return {
          ok: false,
          reason: "At least one task is required when decomposing.",
        };
      }
      return { ok: true };

    case "RUN_TASK": {
      if (state.container.status !== "running") {
        return {
          ok: false,
          reason: "Container must be running to execute tasks.",
        };
      }
      const task = findTask(state, action.taskId);
      if (!task) {
        return {
          ok: false,
          reason: `Task ${action.taskId} does not exist yet.`,
        };
      }
      if (isTerminalTask(task)) {
        return {
          ok: false,
          reason: `Task ${task.id} is already finalized (${task.status}).`,
        };
      }
      if (task.status === "ready_to_merge") {
        return {
          ok: false,
          reason: `Task ${task.id} already passed all quality gates.`,
        };
      }
      return { ok: true };
    }

    case "ANALYZE_AND_RECOVER": {
      if (state.container.status !== "running") {
        return {
          ok: false,
          reason:
            "Container must be running to analyze and recover a failed task.",
        };
      }
      const task = findTask(state, action.taskId);
      if (!task) {
        return {
          ok: false,
          reason: `Task ${action.taskId} does not exist yet.`,
        };
      }
      if (task.status !== "failed" && task.status !== "waiting_dependency") {
        return {
          ok: false,
          reason: `Task ${task.id} is not in a failed or waiting state.`,
        };
      }
      return { ok: true };
    }

    case "APPROVE_AND_MERGE": {
      const task = findTask(state, action.taskId);
      if (!task) {
        return {
          ok: false,
          reason: `Task ${action.taskId} does not exist yet.`,
        };
      }
      if (task.status !== "ready_to_merge") {
        return {
          ok: false,
          reason: `Cannot merge Task ${task.id} while status is "${task.status}". All quality gates (lint, typecheck, TDD) must pass first.`,
        };
      }
      return { ok: true };
    }

    case "DISCARD_TASK": {
      const task = findTask(state, action.taskId);
      if (!task) {
        return {
          ok: false,
          reason: `Task ${action.taskId} does not exist yet.`,
        };
      }
      if (task.status === "merged") {
        return {
          ok: false,
          reason: `Task ${task.id} is already merged into main; it cannot be discarded.`,
        };
      }
      if (task.status === "discarded") {
        return { ok: false, reason: `Task ${task.id} is already discarded.` };
      }
      return { ok: true };
    }

    case "TEARDOWN_SANDBOX": {
      const td = getTeardownStatus(state);
      if (!td.active || !td.ready) {
        return { ok: false, reason: td.reason };
      }
      return { ok: true };
    }

    case "ABORT_RUN": {
      const td = getTeardownStatus(state);
      if (!td.active) {
        return {
          ok: false,
          reason: "No active container or worktree to abort.",
        };
      }
      return { ok: true };
    }
  }
}

export function reduce(
  state: SandForgeState,
  action: SandForgeAction,
): SandForgeState {
  const check = canPerform(state, action);
  if (!check.ok) {
    return reject(state, check.reason ?? "Action not allowed in current state.");
  }

  const next = cloneState(state);

  switch (action.type) {
    case "SET_MERGE_POLICY": {
      next.mergePolicy = action.policy;
      const autoMerged: string[] = [];
      if (action.policy === "auto_merge") {
        for (const t of next.tasks) {
          if (tryAutoMerge(next, t)) autoMerged.push(t.id);
        }
      }
      const msg = autoMerged.length
        ? `Merge policy switched to Auto-Merge. Automatically merged Task(s): ${autoMerged.join(", ")}.`
        : `Merge policy switched to ${action.policy === "auto_merge" ? "Auto-Merge" : "User Review"}.`;
      next.lastChange = {
        status: "ok",
        message: msg,
        changedKeys: autoMerged.length
          ? ["mergePolicy", "mainCommits"]
          : ["mergePolicy"],
        changedTaskId: autoMerged[0] ?? null,
      };
      addLog(next, msg);
      return next;
    }

    case "LOAD_INPUT": {
      next.inputSource = {
        kind: action.kind,
        label: action.label,
        hasInjection: Boolean(action.hasInjection),
      };
      next.promptSafety = "unchecked";
      next.tasks = [];
      const msg = `Loaded ${action.kind.replace("_", " ")}: "${action.label}". Awaiting prompt-injection scan.`;
      next.lastChange = {
        status: "ok",
        message: msg,
        changedKeys: ["inputSource", "promptSafety"],
        changedTaskId: null,
      };
      addLog(next, msg);
      return next;
    }

    case "RUN_PROMPT_GUARD": {
      if (next.inputSource?.hasInjection) {
        next.promptSafety = "injection_detected";
        const msg = `Prompt-injection detected in "${next.inputSource.label}"! Execution halted before touching Git or Docker.`;
        next.lastChange = {
          status: "blocked",
          message: msg,
          changedKeys: ["promptSafety"],
          changedTaskId: null,
        };
        addLog(next, msg, true);
        return next;
      }
      next.promptSafety = "safe";
      const msg = `Prompt-injection check passed for "${next.inputSource?.label}". Safe to create isolated worktree.`;
      next.lastChange = {
        status: "ok",
        message: msg,
        changedKeys: ["promptSafety"],
        changedTaskId: null,
      };
      addLog(next, msg);
      return next;
    }

    case "CREATE_WORKTREE": {
      const branch = action.branch ?? "sandforge/run-01";
      next.worktree = {
        status: "ready",
        branch,
        hostHooksRan: true,
      };
      const msg = `Created isolated Git worktree on branch "${branch}" and ran host hooks.`;
      next.lastChange = {
        status: "ok",
        message: msg,
        changedKeys: ["worktree"],
        changedTaskId: null,
      };
      addLog(next, msg);
      return next;
    }

    case "START_CONTAINER": {
      next.container = {
        status: "running",
        sandboxHooksRan: true,
      };
      const msg =
        "Docker container started with worktree bind-mounted. Sandbox hooks ran.";
      next.lastChange = {
        status: "ok",
        message: msg,
        changedKeys: ["container"],
        changedTaskId: null,
      };
      addLog(next, msg);
      return next;
    }

    case "DECOMPOSE_TASKS": {
      const gateNames = action.gateNames ?? ["lint", "typecheck", "tdd"];
      next.tasks = action.tasks.map((spec) => createTask(spec, gateNames));
      const ids = next.tasks.map((t) => t.id).join(", ");
      const msg = `Decomposed requirements into tasks: ${ids}.`;
      next.lastChange = {
        status: "ok",
        message: msg,
        changedKeys: ["tasks"],
        changedTaskId: null,
      };
      addLog(next, msg);
      return next;
    }

    case "RUN_TASK": {
      const task = findTask(next, action.taskId)!;
      task.attempts += 1;

      if (action.outcome === "isolated_bug") {
        task.status = "failed";
        task.failureReason = "isolated_bug";
        task.gates = setAllGates(task.gates, "pass");
        const failKey = action.failedGate ?? Object.keys(task.gates).at(-1) ?? "tdd";
        task.gates[failKey] = "fail";
        const msg = `Task ${task.id} failed Verify Gate "${failKey}" (isolated bug, attempt ${task.attempts}/${next.maxIterations}).`;
        next.lastChange = {
          status: "warn",
          message: msg,
          changedKeys: ["tasks"],
          changedTaskId: task.id,
        };
        addLog(next, msg);
        return next;
      }

      if (!areDependenciesSatisfied(next, task)) {
        const missing = task.dependsOn.filter((depId) => {
          const d = findTask(next, depId);
          return !d || (d.status !== "ready_to_merge" && d.status !== "merged");
        });
        task.status = "failed";
        task.failureReason = "dependency_missing";
        task.gates = setAllGates(task.gates, "fail");
        const firstKey = Object.keys(task.gates)[0];
        if (firstKey && Object.keys(task.gates).length > 1) {
          task.gates[firstKey] = "pass";
        }
        const msg = `Task ${task.id} ran ahead of dependency [${missing.join(", ")}] and failed Verify Gates.`;
        next.lastChange = {
          status: "warn",
          message: msg,
          changedKeys: ["tasks"],
          changedTaskId: task.id,
        };
        addLog(next, msg);
        return next;
      }

      task.status = "ready_to_merge";
      task.failureReason = null;
      task.gates = setAllGates(task.gates, "pass");

      if (tryAutoMerge(next, task)) {
        const msg = `Task ${task.id} passed all Verify Gates — Auto-Merged into main.`;
        next.lastChange = {
          status: "ok",
          message: msg,
          changedKeys: ["tasks", "mainCommits"],
          changedTaskId: task.id,
        };
        addLog(next, msg);
        return next;
      }

      const msg = `Task ${task.id} passed all Verify Gates. Ready for user review & merge.`;
      next.lastChange = {
        status: "ok",
        message: msg,
        changedKeys: ["tasks"],
        changedTaskId: task.id,
      };
      addLog(next, msg);
      return next;
    }

    case "ANALYZE_AND_RECOVER": {
      const task = findTask(next, action.taskId)!;

      if (task.failureReason === "dependency_missing") {
        const discardedDeps = getDiscardedDependencies(next, task);
        if (discardedDeps.length > 0) {
          task.status = "unfixable";
          task.report = `Cannot recover Task ${task.id}: required dependency [${discardedDeps.join(", ")}] was discarded by user.`;
          const msg = `Task ${task.id} marked unfixable because dependency [${discardedDeps.join(", ")}] was discarded.`;
          next.lastChange = {
            status: "blocked",
            message: msg,
            changedKeys: ["tasks"],
            changedTaskId: task.id,
          };
          addLog(next, msg, true);
          return next;
        }
        if (!areDependenciesSatisfied(next, task)) {
          task.status = "waiting_dependency";
          const msg = `AI diagnosed Task ${task.id} as dependency-blocked on [${task.dependsOn.join(", ")}]. Deferred until dependencies succeed.`;
          next.lastChange = {
            status: "warn",
            message: msg,
            changedKeys: ["tasks"],
            changedTaskId: task.id,
          };
          addLog(next, msg);
          return next;
        }
        task.attempts += 1;
        task.status = "ready_to_merge";
        task.failureReason = null;
        task.gates = setAllGates(task.gates, "pass");
        const merged = tryAutoMerge(next, task);
        const msg = merged
          ? `Dependencies for Task ${task.id} are now complete. Re-ran Task ${task.id} -> passed all Verify Gates & Auto-Merged.`
          : `Dependencies for Task ${task.id} are now complete. Re-ran Task ${task.id} -> passed all Verify Gates (ready to merge).`;
        next.lastChange = {
          status: "ok",
          message: msg,
          changedKeys: merged ? ["tasks", "mainCommits"] : ["tasks"],
          changedTaskId: task.id,
        };
        addLog(next, msg);
        return next;
      }

      if (action.fixSucceeds && task.attempts < next.maxIterations) {
        task.attempts += 1;
        task.status = "ready_to_merge";
        task.failureReason = null;
        task.gates = setAllGates(task.gates, "pass");
        const merged = tryAutoMerge(next, task);
        const msg = merged
          ? `AI fixed isolated bug in Task ${task.id} on retry ${task.attempts}/${next.maxIterations} -> passed & Auto-Merged.`
          : `AI fixed isolated bug in Task ${task.id} on retry ${task.attempts}/${next.maxIterations} -> passed all gates.`;
        next.lastChange = {
          status: "ok",
          message: msg,
          changedKeys: merged ? ["tasks", "mainCommits"] : ["tasks"],
          changedTaskId: task.id,
        };
        addLog(next, msg);
        return next;
      }

      task.attempts += 1;
      if (task.attempts >= next.maxIterations) {
        task.status = "unfixable";
        task.report = `Stopped after ${task.attempts} attempts: TDD assertion in Task ${task.id} conflicts with existing spec. User intervention required.`;
        const msg = `Task ${task.id} hit max iterations (${next.maxIterations}) and could not be fixed. Generated failure report.`;
        next.lastChange = {
          status: "blocked",
          message: msg,
          changedKeys: ["tasks"],
          changedTaskId: task.id,
        };
        addLog(next, msg, true);
        return next;
      }

      const msg = `AI attempted fix on Task ${task.id} (attempt ${task.attempts}/${next.maxIterations}), but TDD tests still fail.`;
      next.lastChange = {
        status: "warn",
        message: msg,
        changedKeys: ["tasks"],
        changedTaskId: task.id,
      };
      addLog(next, msg);
      return next;
    }

    case "APPROVE_AND_MERGE": {
      const task = findTask(next, action.taskId)!;
      task.status = "merged";
      next.mainCommits.push(`merge(${task.id}): ${task.title}`);
      const td = getTeardownStatus(next);
      const suffix = td.ready
        ? " All tasks finalized — container is now ready to destroy."
        : "";
      const msg = `User approved Task ${task.id}. Merged into host main branch.${suffix}`;
      next.lastChange = {
        status: "ok",
        message: msg,
        changedKeys: td.ready
          ? ["tasks", "mainCommits", "container"]
          : ["tasks", "mainCommits"],
        changedTaskId: task.id,
      };
      addLog(next, msg);
      return next;
    }

    case "DISCARD_TASK": {
      const task = findTask(next, action.taskId)!;
      const prevStatus = task.status.replace(/_/g, " ");
      task.status = "discarded";
      task.report = null;
      const td = getTeardownStatus(next);
      const suffix = td.ready
        ? " All tasks finalized — container is now ready to destroy."
        : "";
      const msg = `User manually discarded Task ${task.id} (was: ${prevStatus}). Changes for ${task.id} dropped.${suffix}`;
      next.lastChange = {
        status: "warn",
        message: msg,
        changedKeys: td.ready ? ["tasks", "container"] : ["tasks"],
        changedTaskId: task.id,
      };
      addLog(next, msg);
      return next;
    }

    case "TEARDOWN_SANDBOX": {
      next.container.status = "destroyed";
      next.worktree.status = "cleaned";
      const msg =
        "Clean teardown complete: Docker container destroyed and Git worktree removed. Host main branch holds all merged work.";
      next.lastChange = {
        status: "ok",
        message: msg,
        changedKeys: ["container", "worktree"],
        changedTaskId: null,
      };
      addLog(next, msg);
      return next;
    }

    case "ABORT_RUN": {
      const discarded: string[] = [];
      for (const t of next.tasks) {
        if (!isTerminalTask(t)) {
          t.status = "discarded";
          discarded.push(t.id);
        }
      }
      next.container.status = "destroyed";
      next.worktree.status = "cleaned";
      const msg = discarded.length
        ? `Force aborted run: discarded unresolved Task(s) [${discarded.join(", ")}] and destroyed Docker container & worktree.`
        : "Force aborted run: destroyed Docker container & worktree.";
      next.lastChange = {
        status: "warn",
        message: msg,
        changedKeys: ["container", "worktree", "tasks"],
        changedTaskId: null,
      };
      addLog(next, msg);
      return next;
    }
  }
}
