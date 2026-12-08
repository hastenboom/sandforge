# SandForge

SandForge is a TypeScript CLI orchestrator (inspired by [mattpocock/sandcastle](https://github.com/mattpocock/sandcastle)) that runs AI coding agents (**Antigravity CLI**, **Claude Code**, and **Codex CLI**) inside isolated Docker containers backed by Git worktrees.

## How It Works

```text
prompt / PRD file / GitHub issue URL
  │
  ▼
Prompt-Injection Guard (blocks instruction overrides & secret exfiltration)
  │
  ▼
Git Worktree Snapshot ──► Docker Container (host UID:GID, worktree + CLI mounted)
                                │
                                ▼
                     AI Decomposes Tasks (A, B, C...)
                                │
                                ▼
               Parallel Dependency Waves (isolated worktree/container per task)
                 ├── Agent implements task (TDD / tracer-bullet)
                 ├── Customizable Verify Gates (lint, typecheck, tdd, ...)
                 └── Retry loop up to maxIterations ──► unfixable report if exhausted
                                │
                                ▼
             User Review Table [y/N] or --auto-merge
               ├── Approved ──► per-task commit merged to main
               └── Discarded ──► dropped cleanly (dependent tasks marked unfixable)
                                │
                                ▼
             Container & Worktree Teardown + /tmp/sandforge-handoff-*.md
```

## Prerequisites

- **Node.js 22+** (uses `--experimental-strip-types` and `process.loadEnvFile`)
- **Docker** daemon running locally
- **Git** with `user.name` and `user.email` configured in the target repository
- At least one supported AI CLI authenticated on the host:
  - **Antigravity CLI** (`agy` at `~/.local/bin/agy` + `~/.gemini`)
  - **Claude Code** (`claude` + `~/.claude` or `ANTHROPIC_API_KEY`)
  - **Codex CLI** (`codex` + `~/.codex` or `OPENAI_API_KEY`)

## Setup

```bash
npm install
docker build -t sandforge:latest .
cp .env.example .env   # optional: configure default agent, model, Verify Gates, and keys
```

## Usage

Run SandForge from any Git repository using a prompt string, a local PRD/spec file, or a GitHub issue URL:

```bash
# 1. Prompt with custom Verify Gate and user review [y/N]
node --experimental-strip-types /path/to/sandforge/src/cli.ts \
  "Add a sum(a, b) function in sum.mjs with a node:test unit test" \
  --agent antigravity \
  --verify "tdd=node --test"

# 2. Local PRD/spec file with auto-merge
node --experimental-strip-types /path/to/sandforge/src/cli.ts \
  ./spec.md \
  --agent claude \
  --auto-merge

# 3. GitHub issue URL
node --experimental-strip-types /path/to/sandforge/src/cli.ts \
  https://github.com/owner/repo/issues/42 \
  --agent codex
```

### CLI Options

| Flag | Description | Default |
| --- | --- | --- |
| `--agent <name>` | `claude`, `codex`, or `antigravity` | `claude` (or `SANDFORGE_AGENT`) |
| `--model <name>` | Model override passed to the agent CLI | Agent default (`Gemini 4 Hydrogen (Medium)` for `antigravity`) |
| `--auto-merge` | Merge passing tasks to `main` without prompting | `false` (`user_review`) |
| `--verify "name=cmd"` | Repeatable custom Verify Gate command | `lint`, `typecheck`, `tdd` |
| `--lint <cmd>` | Override the `lint` Verify Gate | `npm run lint` |
| `--typecheck <cmd>` | Override the `typecheck` Verify Gate | `npm run typecheck` |
| `--test <cmd>` | Override the `tdd` Verify Gate | `npm test` |
| `--image <name>` | Docker image for sandbox containers | `sandforge:latest` |

Configuration precedence: **CLI flags > shell environment > target repo `.env` > SandForge `.env`**.

## Project Layout

```text
src/
├── lifecycle.ts        # Pure orchestration state machine & guardrails
├── prompt-guard.ts     # Prompt-injection scanner
├── input-loader.ts     # Prompt, PRD/spec file, and GitHub issue loader
├── worktree.ts         # Host Git worktree create, commit, merge, and cleanup
├── sandbox.ts          # Docker container provider (host UID:GID, live streaming, proxy)
├── agent-adapter.ts    # Headless CLI runner & stream-json parser (agy, claude, codex)
├── orchestrator.ts     # Parallel dependency-wave scheduler & Verify Gate runner
├── handoff.ts          # Generates secret-redacted handoff Markdown in os.tmpdir()
└── cli.ts              # CLI entrypoint, .env layering, TTY spinner, and color table
```

## Development

```bash
npm run typecheck
npm run lint
npm test
```
