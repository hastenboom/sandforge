import type { Task, TaskSpec } from "./lifecycle.ts";
import type { AgentRunner } from "./orchestrator.ts";
import type { RawInput } from "./prompt-guard.ts";
import type { SandboxInstance } from "./sandbox.ts";

export type AgentKind = "claude" | "codex" | "antigravity";

export interface CliAgentOptions {
  model?: string;
  onStatus?: (line: string) => void;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildCommand(kind: AgentKind, prompt: string, model?: string): string {
  const modelFlag = model ? ` --model ${shellQuote(model)}` : "";
  if (kind === "codex") {
    return `codex exec --dangerously-bypass-approvals-and-sandbox${modelFlag} ${shellQuote(prompt)}`;
  }
  const bin = kind === "claude" ? "claude" : "agy";
  return `${bin} --dangerously-skip-permissions${modelFlag} --output-format stream-json -p ${shellQuote(prompt)}`;
}

function parseTaskSpecs(output: string): TaskSpec[] {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(output);
  const candidateText = (fenced ? fenced[1]! : output).trim();

  // Scan bracket-matched substrings so surrounding prose with `[...]` doesn't break JSON.parse
  for (let i = 0; i < candidateText.length; i += 1) {
    if (candidateText[i] !== "[") continue;
    for (let j = candidateText.length - 1; j > i; j -= 1) {
      if (candidateText[j] !== "]") continue;
      try {
        const parsed = JSON.parse(candidateText.slice(i, j + 1)) as unknown;
        if (
          Array.isArray(parsed) &&
          parsed.length > 0 &&
          typeof parsed[0] === "object" &&
          parsed[0] !== null &&
          "id" in parsed[0]
        ) {
          return parsed as TaskSpec[];
        }
      } catch {
        // Keep searching for the valid JSON task array
      }
    }
  }

  throw new Error(`Agent decompose output did not contain a JSON task array: ${output}`);
}

interface StreamJsonEvent {
  type?: string;
  model?: string;
  result?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
  total_cost_usd?: number;
  message?: {
    model?: string;
    content?: Array<{ type?: string; name?: string; text?: string }>;
  };
}

function processStreamLine(
  line: string,
  onStatus?: (line: string) => void,
): { finalResult?: string; assistantText?: string } {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return {};

  try {
    const evt = JSON.parse(trimmed) as StreamJsonEvent;
    if (evt.type === "system" && evt.model) {
      onStatus?.(`[model] ${evt.model}`);
    }
    if (evt.message?.content) {
      for (const block of evt.message.content) {
        if (block.type === "tool_use" && block.name) {
          onStatus?.(`[tool] ${block.name}`);
        }
      }
      const text = evt.message.content
        .filter((b) => b.type === "text" && b.text)
        .map((b) => b.text!)
        .join("");
      if (text) return { assistantText: text };
    }
    if (evt.type === "result") {
      if (evt.usage) {
        const inTok = evt.usage.input_tokens ?? 0;
        const outTok = evt.usage.output_tokens ?? 0;
        const cost =
          typeof evt.total_cost_usd === "number"
            ? ` ($${evt.total_cost_usd.toFixed(4)})`
            : "";
        onStatus?.(`[usage] in: ${inTok} tokens | out: ${outTok} tokens${cost}`);
      }
      if (typeof evt.result === "string") {
        return { finalResult: evt.result };
      }
    }
  } catch {
    // Non-JSON line; ignore
  }
  return {};
}

async function runPrompt(
  kind: AgentKind,
  prompt: string,
  sandbox: SandboxInstance,
  model?: string,
  onStatus?: (line: string) => void,
): Promise<string> {
  let buffer = "";
  let finalResult: string | undefined;
  let lastAssistantText: string | undefined;

  const res = await sandbox.exec(buildCommand(kind, prompt, model), {
    onChunk(chunk) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const parsed = processStreamLine(line, onStatus);
        if (parsed.finalResult !== undefined) finalResult = parsed.finalResult;
        if (parsed.assistantText !== undefined) {
          lastAssistantText = parsed.assistantText;
        }
      }
    },
  });

  if (buffer.trim()) {
    const parsed = processStreamLine(buffer, onStatus);
    if (parsed.finalResult !== undefined) finalResult = parsed.finalResult;
    if (parsed.assistantText !== undefined) {
      lastAssistantText = parsed.assistantText;
    }
  }

  if (res.exitCode !== 0) {
    throw new Error(`${kind} CLI failed (exit ${res.exitCode}): ${res.output}`);
  }
  return finalResult ?? lastAssistantText ?? res.output;
}

const DEFAULT_MODELS: Partial<Record<AgentKind, string>> = {
  antigravity: "Gemini 4 Hydrogen (Medium)",
};

/**
 * Creates a sandbox-executed AgentRunner for Claude Code, Codex CLI, or Antigravity CLI.
 */
export function createCliAgentRunner(
  kind: AgentKind,
  modelOrOpts?: string | CliAgentOptions,
): AgentRunner {
  const opts: CliAgentOptions =
    typeof modelOrOpts === "string"
      ? { model: modelOrOpts }
      : (modelOrOpts ?? {});
  const model = opts.model ?? DEFAULT_MODELS[kind];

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

      const output = await runPrompt(kind, prompt, sandbox, model, opts.onStatus);
      return parseTaskSpecs(output);
    },

    async implementTask(task: Task, sandbox: SandboxInstance): Promise<void> {
      const prompt = [
        `Implement Task ${task.id}: ${task.title}`,
        "Follow red-green-refactor TDD, keep changes minimal, and ensure lint, typecheck, and tests pass.",
      ].join("\n\n");
      await runPrompt(kind, prompt, sandbox, model, opts.onStatus);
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
      await runPrompt(kind, prompt, sandbox, model, opts.onStatus);
    },
  };
}
