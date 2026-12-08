import test from "node:test";
import assert from "node:assert/strict";
import { createCliAgentRunner } from "./agent-adapter.ts";
import { createTask } from "./lifecycle.ts";
import type { SandboxInstance } from "./sandbox.ts";

function makeFakeSandbox(output: string, exitCode = 0) {
  const commands: string[] = [];
  const sandbox: SandboxInstance = {
    async exec(cmd, opts) {
      commands.push(cmd);
      for (const line of output.split("\n")) {
        if (line) opts?.onChunk?.(`${line}\n`);
      }
      return { exitCode, output };
    },
    async destroy() {},
  };
  return { commands, sandbox };
}

test("createCliAgentRunner decomposes input via claude, codex, or antigravity CLI", async () => {
  const jsonReply = '```json\n[{"id":"A","title":"Core API"},{"id":"B","title":"UI","dependsOn":["A"]}]\n```';

  for (const [kind, expectedBin] of [
    ["claude", "claude --dangerously-skip-permissions --output-format stream-json -p"],
    ["codex", "codex exec"],
    ["antigravity", "agy --dangerously-skip-permissions --model 'Gemini 4 Hydrogen (Medium)' --output-format stream-json -p"],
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

test("createCliAgentRunner parses stream-json events for usage status and final decompose output", async () => {
  const stream = [
    JSON.stringify({ type: "system", model: "Gemini 4 Hydrogen (Medium)" }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "read_file" }] } }),
    JSON.stringify({
      type: "result",
      result: '[{"id":"A","title":"Streamed task"}]',
      usage: { input_tokens: 1200, output_tokens: 340 },
    }),
  ].join("\n");

  const statusLines: string[] = [];
  const { sandbox } = makeFakeSandbox(stream);
  const agent = createCliAgentRunner("antigravity", {
    onStatus: (line) => statusLines.push(line),
  });

  const tasks = await agent.decompose(
    { kind: "prompt", label: "Test", content: "Do it" },
    sandbox,
  );

  assert.deepEqual(tasks, [{ id: "A", title: "Streamed task" }]);
  assert.ok(statusLines.some((l) => l.includes("read_file")));
  assert.ok(statusLines.some((l) => l.includes("1200") && l.includes("340")));
});

test("createCliAgentRunner extracts JSON task array even when surrounding prose contains brackets", async () => {
  const noisyOutput =
    'Here is the plan [1/1]:\n[{"id":"A","title":"Add sum"}]\nDone [verified].';
  const { sandbox } = makeFakeSandbox(noisyOutput);
  const agent = createCliAgentRunner("antigravity");

  const tasks = await agent.decompose(
    { kind: "prompt", label: "Test", content: "Add sum" },
    sandbox,
  );

  assert.deepEqual(tasks, [{ id: "A", title: "Add sum" }]);
});

test("createCliAgentRunner parses agy stream-json events (init, step_update, result)", async () => {
  const agyStream = [
    JSON.stringify({ event: "init", init: { model: "Gemini 4 Hydrogen (Medium)", tools: ["run_command"] } }),
    JSON.stringify({ event: "step_update", step_update: { step_type: "tool_call", tool_name: "write_to_file" } }),
    JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        response: '[{"id":"A","title":"Implement sum","dependsOn":[]}]',
        duration_seconds: 5.0,
        usage: { input_tokens: 9972, output_tokens: 797, total_tokens: 10769 },
      },
    }),
  ].join("\n");

  const statusLines: string[] = [];
  const { sandbox } = makeFakeSandbox(agyStream);
  const agent = createCliAgentRunner("antigravity", {
    onStatus: (line) => statusLines.push(line),
  });

  const tasks = await agent.decompose(
    { kind: "prompt", label: "Test", content: "Add sum" },
    sandbox,
  );

  assert.deepEqual(tasks, [{ id: "A", title: "Implement sum", dependsOn: [] }]);
  assert.ok(statusLines.some((l) => l.includes("Gemini 4 Hydrogen (Medium)")));
  assert.ok(statusLines.some((l) => l.includes("9972") && l.includes("797")));
});
