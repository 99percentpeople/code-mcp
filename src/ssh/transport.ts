import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { SSH_DIR, type SshConfig } from "../config.ts";

const MAX_DIAGNOSTIC_BYTES = 4_000;
const DEFAULT_CAPTURE_BYTES = 16 * 1024 * 1024;

export interface SshRunOptions {
  input?: string | Buffer;
  timeoutSeconds?: number;
  maxOutputBytes?: number;
  captureOutput?: boolean;
  onStdout?: (data: Buffer) => void;
  onStderr?: (data: Buffer) => void;
}

export interface SshRunResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number | null;
}

export function validateSshTarget(target: string): string {
  const value = target.trim();
  if (!value) throw new Error("SSH target must not be empty");
  if (value.startsWith("-")) throw new Error("SSH target must not start with '-'");
  if (/[\s\0\r\n]/.test(value)) throw new Error("SSH target must not contain whitespace or control characters");
  return value;
}

function boundedText(chunks: Buffer[]): string {
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text.length <= MAX_DIAGNOSTIC_BYTES ? text : `${text.slice(0, MAX_DIAGNOSTIC_BYTES)}…`;
}

function commonArgs(config: SshConfig): string[] {
  const args: string[] = [];
  if (config.configFile) args.push("-F", config.configFile);
  args.push(
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${config.connectTimeoutSeconds}`,
  );
  return args;
}

export class OpenSshClient {
  readonly target: string;
  private readonly config: SshConfig;
  private controlDirectory?: string;
  private controlPath?: string;
  private master?: ChildProcess;
  private masterReady = false;
  private masterPromise?: Promise<void>;
  private disposed = false;

  constructor(target: string, config: SshConfig) {
    this.target = validateSshTarget(target);
    this.config = { ...config };
  }

  private async createControlPath(): Promise<string> {
    if (this.controlPath) return this.controlPath;
    await mkdir(SSH_DIR, { recursive: true, mode: 0o700 });
    await chmod(SSH_DIR, 0o700).catch(() => undefined);
    this.controlDirectory = await mkdtemp(join(SSH_DIR, "session-"));
    await chmod(this.controlDirectory, 0o700).catch(() => undefined);
    this.controlPath = join(this.controlDirectory, "mux");
    return this.controlPath;
  }

  private async socketExists(path: string): Promise<boolean> {
    const info = await stat(path).catch(() => null);
    return info?.isSocket() === true;
  }

  private startMaster(): Promise<void> {
    return (async () => {
      if (this.disposed) throw new Error("SSH client is closed");
      const controlPath = await this.createControlPath();
      const args = [
        ...commonArgs(this.config),
        "-o", "ControlPersist=no",
        "-o", "ServerAliveInterval=10",
        "-o", "ServerAliveCountMax=3",
        "-S", controlPath,
        "-M",
        "-N",
        "-T",
        this.target,
      ];

      const child = spawn("ssh", args, {
        stdio: ["ignore", "ignore", "pipe"],
        env: process.env,
      });
      this.master = child;
      this.masterReady = false;
      const stderr: Buffer[] = [];
      let stderrBytes = 0;
      let closed: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      let spawnError: Error | undefined;
      child.once("error", (error) => {
        spawnError = error;
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (stderrBytes >= MAX_DIAGNOSTIC_BYTES) return;
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const part = data.subarray(0, MAX_DIAGNOSTIC_BYTES - stderrBytes);
        if (part.length) stderr.push(part);
        stderrBytes += part.length;
      });
      child.once("close", (code, signal) => {
        closed = { code, signal };
        if (this.master === child) {
          this.master = undefined;
          this.masterReady = false;
        }
      });

      const deadline = Date.now() + (this.config.connectTimeoutSeconds * 1_000) + 5_000;
      while (!(await this.socketExists(controlPath))) {
        if (spawnError) {
          throw new Error(`Failed to start ssh for ${this.target}: ${spawnError.message}`);
        }
        if (closed) {
          const detail = boundedText(stderr);
          throw new Error(
            `SSH ControlMaster for ${this.target} closed during setup (${closed.code ?? closed.signal ?? "unknown"})`
              + (detail ? `: ${detail}` : ""),
          );
        }
        if (Date.now() >= deadline) {
          try { child.kill("SIGKILL"); } catch {}
          throw new Error(`SSH ControlMaster setup for ${this.target} timed out`);
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      if (this.disposed) {
        try { child.kill("SIGTERM"); } catch {}
        throw new Error("SSH client is closed");
      }
      this.masterReady = true;
    })();
  }

  async ensureMaster(): Promise<void> {
    if (this.disposed) throw new Error("SSH client is closed");
    if (this.masterReady && this.master) return;
    if (this.masterPromise) return this.masterPromise;
    const pending = this.startMaster();
    const tracked = pending.finally(() => {
      if (this.masterPromise === tracked) this.masterPromise = undefined;
    });
    void tracked.catch(() => undefined);
    this.masterPromise = tracked;
    return tracked;
  }

  async commandInvocation(command: string): Promise<{ executable: string; args: string[] }> {
    await this.ensureMaster();
    const controlPath = this.controlPath;
    if (!controlPath) throw new Error("SSH control path is unavailable");
    return { executable: "ssh", args: [
      ...commonArgs(this.config),
      "-o", "ControlMaster=no",
      "-o", "ControlPersist=no",
      "-S", controlPath,
      "-T",
      this.target,
      command,
    ] };
  }

  async run(command: string, options: SshRunOptions = {}): Promise<SshRunResult> {
    if (this.disposed) throw new Error("SSH client is closed");
    const invocation = await this.commandInvocation(command);
    const child = spawn(invocation.executable, invocation.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    const capture = options.captureOutput !== false;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_CAPTURE_BYTES;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let capturedBytes = 0;
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    return new Promise<SshRunResult>((resolve, reject) => {
      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        reject(error);
      };
      const collect = (kind: "stdout" | "stderr", chunk: Buffer | string) => {
        if (settled) return;
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (capture) {
          capturedBytes += data.length;
          if (capturedBytes > maxOutputBytes) {
            try { child.kill("SIGKILL"); } catch {}
            finishReject(new Error(`SSH command output exceeded ${maxOutputBytes} bytes`));
            return;
          }
          (kind === "stdout" ? stdout : stderr).push(data);
        }
        if (kind === "stdout") options.onStdout?.(data);
        else options.onStderr?.(data);
      };

      child.stdout?.on("data", (chunk) => collect("stdout", chunk));
      child.stderr?.on("data", (chunk) => collect("stderr", chunk));
      child.once("error", finishReject);
      child.once("close", (exitCode) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (timedOut) {
          reject(new Error(`timeout:${options.timeoutSeconds}`));
          return;
        }
        resolve({
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
          exitCode,
        });
      });

      if (options.timeoutSeconds !== undefined) {
        timer = setTimeout(() => {
          timedOut = true;
          try { child.kill("SIGTERM"); } catch {}
          setTimeout(() => {
            if (!settled) {
              try { child.kill("SIGKILL"); } catch {}
            }
          }, 1_000).unref?.();
        }, options.timeoutSeconds * 1_000);
        timer.unref?.();
      }

      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    });
  }

  async runChecked(command: string, options: SshRunOptions = {}): Promise<SshRunResult> {
    const result = await this.run(command, options);
    if (result.exitCode === 0) return result;
    const detail = result.stderr.toString("utf8").trim();
    throw new Error(
      `SSH command failed on ${this.target} (${result.exitCode ?? "signal"})`
        + (detail ? `: ${detail.slice(0, MAX_DIAGNOSTIC_BYTES)}` : ""),
    );
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.masterPromise?.catch(() => undefined);
    const controlPath = this.controlPath;
    if (controlPath && this.masterReady) {
      const args = [
        ...commonArgs(this.config),
        "-S", controlPath,
        "-O", "exit",
        this.target,
      ];
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        try {
          const child = spawn("ssh", args, { stdio: "ignore", env: process.env });
          const timer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch {}
            finish();
          }, 1_500);
          timer.unref?.();
          child.once("error", () => {
            clearTimeout(timer);
            finish();
          });
          child.once("close", () => {
            clearTimeout(timer);
            finish();
          });
        } catch {
          finish();
        }
      });
    }
    if (this.master) {
      try { this.master.kill("SIGTERM"); } catch {}
      this.master = undefined;
    }
    this.masterReady = false;
    if (this.controlDirectory) {
      await rm(this.controlDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
