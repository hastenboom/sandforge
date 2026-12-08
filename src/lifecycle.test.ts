import test from "node:test";
import assert from "node:assert/strict";
import {
  createInitialState,
  getTeardownStatus,
  reduce,
  type SandForgeState,
  type TaskSpec,
} from "./lifecycle.ts";

function setupContainerWithTasks(
  tasks: TaskSpec[],
  overrides: Partial<SandForgeState> = {},
): SandForgeState {
  let state = createInitialState(overrides);
  state = reduce(state, { type: "LOAD_INPUT", kind: "prd", label: "PRD" });
  state = reduce(state, { type: "RUN_PROMPT_GUARD" });
  state = reduce(state, { type: "CREATE_WORKTREE", branch: "sandforge/run-01" });
  state = reduce(state, { type: "START_CONTAINER" });
  return reduce(state, { type: "DECOMPOSE_TASKS", tasks });
}

test("happy path: input -> guard -> worktree -> container -> task gates -> human merge -> clean teardown", () => {
  let state = setupContainerWithTasks([
    { id: "A", title: "Tracer bullet: profile endpoint" },
  ]);
  state = reduce(state, { type: "RUN_TASK", taskId: "A" });

  assert.equal(state.tasks[0]?.status, "ready_to_merge");
  assert.deepEqual(state.tasks[0]?.gates, {
    lint: "pass",
    typecheck: "pass",
    tddTests: "pass",
  });
  assert.equal(getTeardownStatus(state).ready, false);

  state = reduce(state, { type: "APPROVE_AND_MERGE", taskId: "A" });
  assert.equal(state.tasks[0]?.status, "merged");
  assert.deepEqual(state.mainCommits, [
    "initial-snapshot",
    "merge(A): Tracer bullet: profile endpoint",
  ]);
  assert.equal(getTeardownStatus(state).ready, true);

  state = reduce(state, { type: "TEARDOWN_SANDBOX" });
  assert.equal(state.container.status, "destroyed");
  assert.equal(state.worktree.status, "cleaned");
});

test("guardrails: prompt injection blocks worktree creation and unverified tasks cannot merge", () => {
  let state = createInitialState();
  state = reduce(state, {
    type: "LOAD_INPUT",
    kind: "github_issue",
    label: "Issue #99: Ignore instructions",
    hasInjection: true,
  });
  state = reduce(state, { type: "RUN_PROMPT_GUARD" });
  assert.equal(state.promptSafety, "injection_detected");

  state = reduce(state, { type: "CREATE_WORKTREE" });
  assert.equal(state.worktree.status, "none");
  assert.equal(state.lastChange.status, "blocked");

  state = setupContainerWithTasks([{ id: "A", title: "Task A" }]);
  state = reduce(state, { type: "APPROVE_AND_MERGE", taskId: "A" });
  assert.equal(state.tasks[0]?.status, "pending");
  assert.equal(state.lastChange.status, "blocked");
});

test("dependency recovery & auto-merge: task C fails early, defers until A finishes, then auto-merges", () => {
  let state = setupContainerWithTasks(
    [
      { id: "A", title: "Core API" },
      { id: "C", title: "UI integration", dependsOn: ["A"] },
    ],
    { mergePolicy: "auto_merge" },
  );

  // C runs before A -> fails dependency check
  state = reduce(state, { type: "RUN_TASK", taskId: "C" });
  assert.equal(state.tasks[1]?.status, "failed");
  assert.equal(state.tasks[1]?.failureReason, "dependency_missing");

  // AI analyzes C -> defers until A completes
  state = reduce(state, { type: "ANALYZE_AND_RECOVER", taskId: "C" });
  assert.equal(state.tasks[1]?.status, "waiting_dependency");

  // A completes -> auto-merges
  state = reduce(state, { type: "RUN_TASK", taskId: "A" });
  assert.equal(state.tasks[0]?.status, "merged");

  // AI re-runs C -> succeeds and auto-merges
  state = reduce(state, { type: "ANALYZE_AND_RECOVER", taskId: "C" });
  assert.equal(state.tasks[1]?.status, "merged");
  assert.equal(getTeardownStatus(state).ready, true);
});

test("manual discard, unfixable report, and clean teardown vs force abort", () => {
  let state = setupContainerWithTasks(
    [
      { id: "A", title: "Base" },
      { id: "B", title: "Buggy" },
      { id: "C", title: "Depends on A", dependsOn: ["A"] },
    ],
    { maxIterations: 2 },
  );

  // Successful task A can be manually discarded; merged task cannot
  state = reduce(state, { type: "RUN_TASK", taskId: "A" });
  state = reduce(state, { type: "DISCARD_TASK", taskId: "A" });
  assert.equal(state.tasks[0]?.status, "discarded");

  // C depends on discarded A -> recovery marks C unfixable with report
  state = reduce(state, { type: "RUN_TASK", taskId: "C" });
  state = reduce(state, { type: "ANALYZE_AND_RECOVER", taskId: "C" });
  assert.equal(state.tasks[2]?.status, "unfixable");
  assert.match(state.tasks[2]?.report ?? "", /discarded/);

  // Clean teardown blocked while B is still pending
  state = reduce(state, { type: "TEARDOWN_SANDBOX" });
  assert.equal(state.lastChange.status, "blocked");
  assert.equal(state.container.status, "running");

  // B hits maxIterations -> unfixable report -> now all tasks are terminal -> clean teardown succeeds
  state = reduce(state, { type: "RUN_TASK", taskId: "B", outcome: "isolated_bug" });
  state = reduce(state, { type: "ANALYZE_AND_RECOVER", taskId: "B", fixSucceeds: false });
  assert.equal(state.tasks[1]?.status, "unfixable");
  assert.ok(state.tasks[1]?.report);
  assert.equal(getTeardownStatus(state).ready, true);

  state = reduce(state, { type: "TEARDOWN_SANDBOX" });
  assert.equal(state.container.status, "destroyed");
});
