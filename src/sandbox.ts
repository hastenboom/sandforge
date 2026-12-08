import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ExecResult {
  exitCode: number;
  output: string;
}

export interface SandboxInstance {
  exec(command: string): Promise<ExecResult>;
  destroy(): Promise<void>;
}

export interface StartSandboxOptions {
  worktreeDir: string;
  repoDir?: string;
}

export interface SandboxProvider {
  start(opts: StartSandboxOptions): Promise<SandboxInstance>;
}

export interface DockerSandboxOptions {
  image: string;
  containerWorkdir?: string;
  mounts?: string[];
  env?: Record<string, string>;
}

const PROXY_ENV_KEYS = [
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
] as const;

/**
 * Docker-based SandboxProvider mirroring Sandcastle's container isolation:
 * bind-mounts the isolated Git worktree (and host .git metadata) into a fresh
 * container and destroys it on teardown.
 */
export function createDockerSandboxProvider(
  opts: DockerSandboxOptions,
): SandboxProvider {
  const workdir = opts.containerWorkdir ?? "/workspace";

  return {
    async start({ worktreeDir, repoDir }) {
      const dockerArgs = ["run", "-d", "--rm", "-v", `${worktreeDir}:${workdir}`];

      if (repoDir) {
        const gitDir = join(repoDir, ".git");
        if (existsSync(gitDir)) {
          dockerArgs.push("-v", `${gitDir}:${gitDir}`);
        }
        const nodeModulesDir = join(repoDir, "node_modules");
        if (existsSync(nodeModulesDir)) {
          dockerArgs.push("-v", `${nodeModulesDir}:${workdir}/node_modules:ro`);
        }
      }

      let needsHostNetwork = false;
      for (const key of PROXY_ENV_KEYS) {
        const val = process.env[key];
        if (val) {
          dockerArgs.push("-e", `${key}=${val}`);
          if (/127\.0\.0\.1|localhost/i.test(val)) {
            needsHostNetwork = true;
          }
        }
      }
      if (needsHostNetwork) {
        dockerArgs.push("--network=host");
      }

      for (const mount of opts.mounts ?? []) {
        dockerArgs.push("-v", mount);
      }
      for (const [k, v] of Object.entries(opts.env ?? {})) {
        dockerArgs.push("-e", `${k}=${v}`);
      }

      dockerArgs.push("-w", workdir, opts.image, "sleep", "infinity");

      const { stdout } = await execFileAsync("docker", dockerArgs);
      const containerId = stdout.trim();

      return {
        async exec(command: string): Promise<ExecResult> {
          try {
            const res = await execFileAsync("docker", [
              "exec",
              containerId,
              "sh",
              "-c",
              command,
            ]);
            return { exitCode: 0, output: `${res.stdout}${res.stderr}` };
          } catch (err: unknown) {
            const e = err as { code?: number; stdout?: string; stderr?: string };
            return {
              exitCode: typeof e.code === "number" ? e.code : 1,
              output: `${e.stdout ?? ""}${e.stderr ?? ""}`,
            };
          }
        },
        async destroy(): Promise<void> {
          await execFileAsync("docker", ["rm", "-f", containerId]);
        },
      };
    },
  };
}
