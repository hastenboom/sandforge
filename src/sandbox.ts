import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ExecResult {
  exitCode: number;
  output: string;
}

export interface ExecOptions {
  onChunk?: (chunk: string) => void;
}

export interface SandboxInstance {
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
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
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      const dockerArgs = ["run", "-d", "--rm", "-v", `${worktreeDir}:${workdir}`];

      if (uid !== undefined && gid !== undefined) {
        dockerArgs.push("--user", `${uid}:${gid}`);
      }
      dockerArgs.push(
        "-e",
        "HOME=/tmp/sandforge-home",
        "-e",
        "GIT_CONFIG_COUNT=1",
        "-e",
        "GIT_CONFIG_KEY_0=safe.directory",
        "-e",
        "GIT_CONFIG_VALUE_0=*",
      );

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
        exec(command: string, execOpts?: ExecOptions): Promise<ExecResult> {
          return new Promise((resolve) => {
            const child = spawn(
              "docker",
              ["exec", containerId, "sh", "-c", command],
              { stdio: ["ignore", "pipe", "pipe"] },
            );
            let output = "";
            const handle = (buf: Buffer) => {
              const text = buf.toString("utf8");
              output += text;
              execOpts?.onChunk?.(text);
            };
            child.stdout.on("data", handle);
            child.stderr.on("data", handle);
            child.on("close", (code) => {
              resolve({ exitCode: code ?? 1, output });
            });
            child.on("error", (err) => {
              resolve({ exitCode: 1, output: `${output}${err.message}` });
            });
          });
        },
        async destroy(): Promise<void> {
          await execFileAsync("docker", ["rm", "-f", containerId]);
        },
      };
    },
  };
}
