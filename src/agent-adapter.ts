import type { Task, TaskSpec } from "./lifecycle.ts";
import type { AgentRunner } from "./orchestrator.ts";
import type { RawInput } from "./prompt-guard.ts";
import type { SandboxInstance } from "./sandbox.ts";

export type AgentKind = "claude" | "codex" | "antigravity";

const AGENT_CLI_PREFIX: Record<AgentKind, string> = {
  claude: "claude --dangerously-skip-permissions -p",
  codex: "codex exec --dangerously-bypass-approvals-and-sandbox",
  antigravity: "agy --dangerously-skip-permissions -p",
};

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildCommand(kind: AgentKind, prompt: string, model?: string): string {
  const modelFlag = model ? ` --model ${shellQuote(model)}` : "";
  return `${AGENT_CLI_PREFIX[kind]}${modelFlag} ${shellQuote(prompt)}`;
}

function parseTaskSpecs(output: string): TaskSpec[] {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(output);
  const rawJson = (fenced ? fenced[1]! : output).trim();
  const start = rawJson.indexOf("[");
  const end = rawJson.lastIndexOf("]");
  if (start === -1 || end === -1) {
    throw new Error(`Agent decompose output did not contain a JSON task array: ${output}`);
  }
  const parsed = JSON.parse(rawJson.slice(start, end + 1)) as TaskSpec[];
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("Agent decompose returned an empty task list.");
  }
  return parsed;
}

async function runPrompt(
  kind: AgentKind,
  prompt: string,
  sandbox: SandboxInstance,
  model?: string,
): Promise<string> {
  const res = await sandbox.exec(buildCommand(kind, prompt, model));
  if (res.exitCode !== 0) {
    throw new Error(`${kind} CLI failed (exit ${res.exitCode}): ${res.output}`);
  }
  return res.output;
}

const DEFAULT_MODELS: Partial<Record<AgentKind, string>> = {
  antigravity: "Gemini 4 Hydrogen (Medium)",
};

/**
 * Creates a sandbox-executed AgentRunner for Claude Code, Codex CLI, or Antigravity CLI.
 */
export function createCliAgentRunner(
  kind: AgentKind,
  model: string | undefined = DEFAULT_MODELS[kind],
): AgentRunner {
  return {
    async decompose(input: RawInput, sandbox?: SandboxInstance): Promise<TaskSpec[]> {
      if (!sandbox) {
        throw new Error(`${kind} decompose requires an active sandbox instance.`);
      }
      const prompt = [
        "Analyze the following specification using tracer-bullet and grill-me decomposition.",
        "Return ONLY a JSON array of tasks: [{\"id\":\"A\",\"title\":\"...\",\"dependsOn\":[]}].",
        `Source (${input.kind}): ${input.label}`,
        input.content,
      ].join("\n\n");

      const output = await runPrompt(kind, prompt, sandbox, model);
      return parseTaskSpecs(output);
    },

    async implementTask(task: Task, sandbox: SandboxInstance): Promise<void> {
      const prompt = [
        `Implement Task ${task.id}: ${task.title}`,
        "Follow red-green-refactor TDD, keep changes minimal, and ensure lint, typecheck, and tests pass.",
      ].join("\n\n");
      await runPrompt(kind, prompt, sandbox, model);
    },

    async fixTask(
      task: Task,
      failureOutput: string,
      sandbox: SandboxInstance,
    ): Promise<void> {
      const prompt = [
        `Fix failing Task ${task.id}: ${task.title}`,
        "Failure output:",
        failureOutput,
        "Diagnose root cause, fix it cleanly, and verify lint, typecheck, and TDD tests pass.",
      ].join("\n\n");
      await runPrompt(kind, prompt, sandbox, model);
    },
  };
}
