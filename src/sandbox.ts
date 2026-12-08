import { execFile } from "node:child_process";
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
}

export interface SandboxProvider {
  start(opts: StartSandboxOptions): Promise<SandboxInstance>;
}

export interface DockerSandboxOptions {
  image: string;
  containerWorkdir?: string;
}

/**
 * Docker-based SandboxProvider mirroring Sandcastle's container isolation:
 * bind-mounts the isolated Git worktree into a fresh container and destroys it on teardown.
 */
export function createDockerSandboxProvider(
  opts: DockerSandboxOptions,
): SandboxProvider {
  const workdir = opts.containerWorkdir ?? "/workspace";

  return {
    async start({ worktreeDir }) {
      const { stdout } = await execFileAsync("docker", [
        "run",
        "-d",
        "--rm",
        "-v",
        `${worktreeDir}:${workdir}`,
        "-w",
        workdir,
        opts.image,
        "sleep",
        "infinity",
      ]);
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
