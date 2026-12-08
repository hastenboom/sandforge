import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunSandForgeResult } from "./orchestrator.ts";

export interface HandoffOptions {
  repoDir: string;
  now?: Date;
}

function redactSecrets(text: string): string {
  return text
    .replace(/\b(sk-[a-zA-Z0-9_-]{8,}|ghp_[a-zA-Z0-9]{10,}|AIza[a-zA-Z0-9_-]{10,})\b/g, "[REDACTED]")
    .replace(/\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]");
}

/**
 * Formats a SandForge run into a concise handoff document following
 * Matt Pocock's `handoff` skill conventions for downstream agents.
 */
export function formatHandoffMarkdown(
  result: RunSandForgeResult,
  opts: HandoffOptions,
): string {
  const timestamp = (opts.now ?? new Date()).toISOString();
  const { state } = result;

  const taskLines = state.tasks.map((t) => {
    const report = t.report ? ` — Report: ${t.report}` : "";
    return `- **Task ${t.id}** (${t.title}): \`${t.status}\`${report}`;
  });

  const unfixable = state.tasks.filter((t) => t.status === "unfixable");
  const skills = unfixable.length > 0
    ? ["- `diagnosing-bugs`", "- `tdd`", "- `code-review`"]
    : ["- `code-review`", "- `pr`"];

  const nextFocus = unfixable.length > 0
    ? unfixable.map((t) => `- Resolve Task ${t.id} (${t.title}): ${t.report ?? "see Verify Gate output"}`)
    : ["- Review merged commits on `main` and prepare PR or next feature."];

  const doc = [
    "# SandForge Run Handoff",
    "",
    `**Generated:** ${timestamp}`,
    `**Repository:** \`${opts.repoDir}\``,
    "",
    "> Every claim below was true at generation time but may have moved on. Check current git branches, commits, and working tree state before acting.",
    "",
    "## Commits on main",
    ...state.mainCommits.map((c) => `- \`${c}\``),
    "",
    "## Task Outcomes",
    ...(taskLines.length ? taskLines : ["- (no tasks decomposed)"]),
    "",
    "## Next Focus",
    ...nextFocus,
    "",
    "## Suggested Skills",
    ...skills,
  ].join("\n");

  return redactSecrets(doc);
}

/**
 * Writes the handoff document to the OS temporary directory (never the workspace).
 */
export function writeHandoffFile(
  result: RunSandForgeResult,
  opts: HandoffOptions,
): string {
  const stamp = (opts.now ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const filePath = join(tmpdir(), `sandforge-handoff-${stamp}.md`);
  writeFileSync(filePath, formatHandoffMarkdown(result, opts), "utf8");
  return filePath;
}
