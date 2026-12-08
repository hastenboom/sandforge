import test from "node:test";
import assert from "node:assert/strict";
import { createCliAgentRunner } from "./agent-adapter.ts";
import { createTask } from "./lifecycle.ts";
import type { SandboxInstance } from "./sandbox.ts";

function makeFakeSandbox(output: string, exitCode = 0) {
  const commands: string[] = [];
  const sandbox: SandboxInstance = {
    async exec(cmd) {
      commands.push(cmd);
      return { exitCode, output };
    },
    async destroy() {},
  };
  return { commands, sandbox };
}

test("createCliAgentRunner decomposes input via claude, codex, or antigravity CLI", async () => {
  const jsonReply = '```json\n[{"id":"A","title":"Core API"},{"id":"B","title":"UI","dependsOn":["A"]}]\n```';

  for (const [kind, expectedBin] of [
    ["claude", "claude --dangerously-skip-permissions -p"],
    ["codex", "codex exec"],
    ["antigravity", "agy --dangerously-skip-permissions --model 'Gemini 4 Hydrogen (Medium)' -p"],
  ] as const) {
    const { commands, sandbox } = makeFakeSandbox(jsonReply);
    const agent = createCliAgentRunner(kind);

    const tasks = await agent.decompose(
      { kind: "prd", label: "Spec", content: "Build API and UI" },
      sandbox,
    );

    assert.equal(tasks.length, 2);
    assert.deepEqual(tasks[1], { id: "B", title: "UI", dependsOn: ["A"] });
    assert.ok(commands[0]?.startsWith(expectedBin), `expected ${expectedBin}, got ${commands[0]}`);
  }
});

test("createCliAgentRunner runs implementTask and fixTask with TDD and failure context", async () => {
  const { commands, sandbox } = makeFakeSandbox("ok");
  const agent = createCliAgentRunner("codex");
  const task = createTask({ id: "A", title: "Add auth middleware" });

  await agent.implementTask(task, sandbox);
  await agent.fixTask(task, "TypeError: jwt.verify is not a function", sandbox);

  assert.equal(commands.length, 2);
  assert.match(commands[0]!, /red-green-refactor TDD/);
  assert.match(commands[1]!, /jwt\.verify is not a function/);
});

test("createCliAgentRunner throws when CLI exits non-zero", async () => {
  const { sandbox } = makeFakeSandbox("API key missing", 1);
  const agent = createCliAgentRunner("antigravity");
  const task = createTask({ id: "A", title: "Add auth middleware" });

  await assert.rejects(
    () => agent.implementTask(task, sandbox),
    /antigravity CLI failed \(exit 1\): API key missing/,
  );
});
