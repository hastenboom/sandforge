import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import type { RawInput } from "./prompt-guard.ts";

export interface GitHubIssueData {
  title: string;
  body: string;
}

export interface InputLoaderDeps {
  fetchIssue?: (
    owner: string,
    repo: string,
    number: string,
  ) => Promise<GitHubIssueData>;
}

const GITHUB_ISSUE_URL_RE =
  /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)(?:[/?#].*)?$/i;

async function defaultFetchIssue(
  owner: string,
  repo: string,
  number: string,
): Promise<GitHubIssueData> {
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/issues/${number}`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "sandforge-cli",
      },
    },
  );
  if (!res.ok) {
    throw new Error(
      `Failed to fetch GitHub issue #${number}: ${res.status} ${res.statusText}`,
    );
  }
  const data = (await res.json()) as { title?: string; body?: string | null };
  return {
    title: data.title ?? `Issue #${number}`,
    body: data.body ?? "",
  };
}

/**
 * Loads a SandForge input from a GitHub issue URL, a local PRD/spec file,
 * or a raw prompt string.
 */
export async function loadInput(
  target: string,
  deps: InputLoaderDeps = {},
): Promise<RawInput> {
  const ghMatch = GITHUB_ISSUE_URL_RE.exec(target.trim());
  if (ghMatch) {
    const [, owner, repo, number] = ghMatch;
    const fetcher = deps.fetchIssue ?? defaultFetchIssue;
    const issue = await fetcher(owner!, repo!, number!);
    return {
      kind: "github_issue",
      label: `Issue #${number}: ${issue.title}`,
      content: issue.body ? `${issue.title}\n\n${issue.body}` : issue.title,
    };
  }

  if (existsSync(target) && statSync(target).isFile()) {
    return {
      kind: "prd",
      label: basename(target),
      content: readFileSync(target, "utf8"),
    };
  }

  return {
    kind: "prompt",
    label: target.slice(0, 60),
    content: target,
  };
}
