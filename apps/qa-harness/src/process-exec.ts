import { execFile, spawnSync } from "node:child_process";
import net from "node:net";

export interface ExecCommandOptions {
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly stdinBytes?: Uint8Array;
}

export interface ExecCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const DEFAULT_MAX_LOG_CHARS = 256_000;
const emergencyCleanups = new Map<string, () => void>();
let emergencyHooksInstalled = false;

function runAllEmergencyCleanups(): void {
  for (const cleanup of [...emergencyCleanups.values()]) {
    try {
      cleanup();
    } catch {
      // Best-effort synchronous cleanup during process exit/signal.
    }
  }
  emergencyCleanups.clear();
}

function ensureEmergencyHooksInstalled(): void {
  if (emergencyHooksInstalled) {
    return;
  }
  emergencyHooksInstalled = true;
  process.once("exit", () => {
    runAllEmergencyCleanups();
  });
}

export function registerEmergencyCleanup(id: string, fn: () => void): () => void {
  ensureEmergencyHooksInstalled();
  emergencyCleanups.set(id, fn);
  return () => {
    emergencyCleanups.delete(id);
  };
}

export function removeDockerContainerSync(containerName: string): void {
  spawnSync("docker", ["rm", "-f", containerName], {
    stdio: "ignore",
    timeout: 10_000,
  });
}

export class BoundedTextLog {
  private readonly maxChars: number;
  private buffer = "";

  constructor(maxChars = DEFAULT_MAX_LOG_CHARS) {
    this.maxChars = maxChars;
  }

  append(chunk: Buffer | string): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    this.buffer += text;
    if (this.buffer.length > this.maxChars) {
      this.buffer = this.buffer.slice(this.buffer.length - this.maxChars);
    }
  }

  read(): string {
    return this.buffer;
  }
}

export function execCommand(
  file: string,
  args: readonly string[],
  options: ExecCommandOptions = {},
): Promise<ExecCommandResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      [...args],
      {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: options.timeoutMs ?? 60_000,
        ...(options.env ? { env: options.env } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        const errWithCode = error as NodeJS.ErrnoException & { status?: number };
        if (typeof error.code === "number") {
          resolve({ exitCode: error.code, stdout, stderr });
          return;
        }
        if (errWithCode.code === "ENOENT") {
          reject(error);
          return;
        }
        resolve({ exitCode: errWithCode.status ?? 1, stdout, stderr });
      },
    );
    if (options.stdinBytes !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(
        Buffer.from(
          options.stdinBytes.buffer,
          options.stdinBytes.byteOffset,
          options.stdinBytes.byteLength,
        ),
      );
    }
  });
}

export function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate ephemeral loopback TCP port")));
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
          return;
        }
        resolve(port);
      });
    });
  });
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function collectDescendantPids(rootPid: number): Promise<number[]> {
  const seen = new Set<number>();
  const queue: number[] = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    const res = await execCommand("pgrep", ["-P", String(current)], { timeoutMs: 5_000 });
    if (res.exitCode !== 0 || res.stdout.trim().length === 0) {
      continue;
    }
    for (const token of res.stdout.trim().split(/\s+/)) {
      const childPid = Number(token);
      if (Number.isInteger(childPid) && childPid > 0 && !seen.has(childPid)) {
        seen.add(childPid);
        queue.push(childPid);
      }
    }
  }
  return [...seen];
}

export function forceKillPids(pids: readonly number[]): void {
  for (const pid of pids) {
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Ignore ESRCH when process has already exited.
      }
    }
  }
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
