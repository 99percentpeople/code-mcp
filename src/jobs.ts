import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { chmod, mkdir, stat } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { JOB_DIR } from "./config.ts";
import type { RemoteAdapter } from "./ssh/adapter.ts";
import { sshSessions, type RemoteLease } from "./ssh/session-manager.ts";
import type { ToolCtx, ToolResult } from "./tools.ts";

const MAX_JOB_LOG_BYTES = 16 * 1024 * 1024;

interface Job {
  id: string;
  child: ChildProcess;
  cwd: string;
  target: string | null;
  remotePid: number | null;
  remoteAdapter: RemoteAdapter | null;
  remoteLease: RemoteLease | null;
  logPath: string;
  stream: WriteStream;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  requestedSignal: NodeJS.Signals | null;
  spawnError: string | null;
  tail: Buffer;
  tailBytes: number;
  totalBytes: number;
  logBytes: number;
  logCapped: boolean;
  logFailed: boolean;
  waitingDrain: boolean;
  timeoutSeconds: number | null;
  timedOut: boolean;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  hardKillTimer: ReturnType<typeof setTimeout> | null;
}

const jobs = new Map<string, Job>();
const jobRunTag = `${process.pid}-${Date.now().toString(36)}`;
let jobDirReady = false;

const err = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
const structured = (data: Record<string, unknown>, isError = false): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  structuredContent: data,
  ...(isError ? { isError: true } : {}),
});

function targetFrom(args: any): string | undefined {
  if (typeof args?.target !== "string") return undefined;
  const target = args.target.trim();
  return target || undefined;
}

function releaseRemoteLease(job: Job): void {
  const lease = job.remoteLease;
  if (!lease) return;
  job.remoteLease = null;
  lease.release();
}

function clearJobTimers(job: Job): void {
  if (job.timeoutTimer) clearTimeout(job.timeoutTimer);
  if (job.hardKillTimer) clearTimeout(job.hardKillTimer);
  job.timeoutTimer = null;
  job.hardKillTimer = null;
}

async function sendJobSignal(job: Job, signal: NodeJS.Signals): Promise<void> {
  if (job.target && job.remoteAdapter && job.remotePid) {
    await job.remoteAdapter.sendJobSignal(job.remotePid, signal);
    return;
  }
  killTree(job, signal);
}

function armJobTimeout(job: Job): void {
  if (job.timeoutSeconds === null) return;
  const remainingMs = Math.max(0, job.timeoutSeconds * 1_000 - (Date.now() - job.startedAt));
  job.timeoutTimer = setTimeout(() => {
    job.timeoutTimer = null;
    if (job.endedAt !== null || job.spawnError) return;
    job.timedOut = true;
    job.requestedSignal = "SIGTERM";
    void sendJobSignal(job, "SIGTERM")
      .catch((error) => {
        console.error(`[code-mcp] job ${job.id} timeout SIGTERM failed:`, error instanceof Error ? error.message : String(error));
        killTree(job, "SIGTERM");
      })
      .finally(() => {
        if (job.endedAt !== null || job.spawnError) return;
        job.hardKillTimer = setTimeout(() => {
          job.hardKillTimer = null;
          if (job.endedAt !== null || job.spawnError) return;
          job.requestedSignal = "SIGKILL";
          void sendJobSignal(job, "SIGKILL").catch((error) => {
            console.error(`[code-mcp] job ${job.id} timeout SIGKILL failed:`, error instanceof Error ? error.message : String(error));
            killTree(job, "SIGKILL");
          });
        }, 3_000);
        job.hardKillTimer.unref?.();
      });
  }, remainingMs);
  job.timeoutTimer.unref?.();
}

async function ensureJobDir(): Promise<void> {
  if (jobDirReady) return;
  await mkdir(JOB_DIR, { recursive: true, mode: 0o700 });
  await chmod(JOB_DIR, 0o700);
  jobDirReady = true;
}

function newJobId(): string {
  let id: string;
  do id = `j${randomBytes(5).toString("base64url")}`;
  while (jobs.has(id));
  return id;
}

function killTree(job: Job, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && job.child.pid) {
    try {
      process.kill(-job.child.pid, signal);
      return;
    } catch {
      // The process group may already be gone; fall back to the child handle.
    }
  }
  try {
    job.child.kill(signal);
  } catch {
    // Already exited.
  }
}

function appendTail(job: Job, chunk: Buffer): void {
  const cap = job.tailBytes;
  if (chunk.length >= cap) {
    job.tail = chunk.subarray(chunk.length - cap);
    return;
  }
  const combined = Buffer.concat([job.tail, chunk]);
  job.tail = combined.length > cap ? combined.subarray(combined.length - cap) : combined;
}

function resumeOutput(job: Job): void {
  if (!job.waitingDrain) return;
  job.waitingDrain = false;
  job.child.stdout?.resume();
  job.child.stderr?.resume();
}

function appendOutput(job: Job, chunk: Buffer): void {
  job.totalBytes += chunk.length;
  appendTail(job, chunk);

  if (job.logFailed || job.logCapped) return;
  const remaining = MAX_JOB_LOG_BYTES - job.logBytes;
  if (remaining <= 0) {
    job.logCapped = true;
    return;
  }

  const part = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  job.logBytes += part.length;
  const writable = job.stream.write(part);
  if (!writable && !job.waitingDrain) {
    job.waitingDrain = true;
    job.child.stdout?.pause();
    job.child.stderr?.pause();
    job.stream.once("drain", () => resumeOutput(job));
  }
  if (part.length < chunk.length || job.logBytes >= MAX_JOB_LOG_BYTES) job.logCapped = true;
}

function jobState(job: Job): "running" | "exited" | "failed" {
  if (job.spawnError) return "failed";
  return job.endedAt === null ? "running" : "exited";
}

function jobSummary(job: Job, now = Date.now()) {
  return {
    jobId: job.id,
    status: jobState(job),
    ...(job.target ? { target: job.target } : {}),
    durationMs: (job.endedAt ?? now) - job.startedAt,
    ...(job.timeoutSeconds !== null ? { timeoutSeconds: job.timeoutSeconds } : {}),
    ...(job.timedOut ? { timedOut: true } : {}),
  };
}

function jobDetail(job: Job, now = Date.now()) {
  const signal = job.signal ?? job.requestedSignal;
  const { jobId: _jobId, ...summary } = jobSummary(job, now);
  return {
    ...summary,
    cwd: job.cwd,
    ...(job.exitCode !== null ? { exitCode: job.exitCode } : {}),
    ...(signal ? { signal } : {}),
    outputBytes: job.totalBytes,
    logPath: job.logPath,
    ...(job.logCapped ? { logCapped: true } : {}),
    ...(job.logFailed ? { logFailed: true } : {}),
    ...(job.spawnError ? { error: job.spawnError } : {}),
    tail: job.tail.toString("utf8"),
  };
}

export async function startJob(ctx: ToolCtx, args: any): Promise<ToolResult> {
  const command = String(args?.command ?? "").trim();
  if (!command) return err("command must not be empty.");

  const rawTimeout = args?.timeout;
  let timeoutSeconds: number | null = null;
  if (rawTimeout !== undefined) {
    const parsed = Number(rawTimeout);
    const seconds = Math.trunc(parsed);
    if (!Number.isFinite(parsed) || seconds <= 0) return err("background timeout must be a positive number of seconds.");
    timeoutSeconds = seconds;
  }

  const target = targetFrom(args);
  await ensureJobDir();
  const id = newJobId();
  const logPath = join(JOB_DIR, `${jobRunTag}-${id}.log`);
  const stream = createWriteStream(logPath, { flags: "w", mode: 0o600 });

  let cwd: string;
  let child: ChildProcess;
  let remoteAdapter: RemoteAdapter | null = null;
  let remoteLease: RemoteLease | null = null;
  let marker: string | null = null;

  if (target) {
    try {
      remoteLease = await sshSessions.acquire(target, ctx.cfg.ssh);
      remoteAdapter = remoteLease.adapter;
      const requestedCwd =
        typeof args?.cwd === "string" && args.cwd.trim()
          ? args.cwd.trim()
          : remoteAdapter.workspace.cwd;
      const resolvedCwd = remoteAdapter.resolvePath(requestedCwd);
      const cwdStat = await remoteAdapter.stat(resolvedCwd.native);
      if (!cwdStat.exists || !cwdStat.isDirectory) {
        remoteLease.release();
        stream.end();
        return err(`Working directory does not exist: ${resolvedCwd.native}`);
      }
      cwd = resolvedCwd.native;
      marker = `CODE_MCP_JOB_${id}_${randomBytes(6).toString("hex")}`;
      const remoteCommand = remoteAdapter.buildJobCommand(command, cwd, marker);
      const invocation = await remoteAdapter.client.commandInvocation(remoteCommand);
      child = spawn(invocation.executable, invocation.args, {
        cwd: process.cwd(),
        env: process.env,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      remoteLease?.release();
      stream.end();
      const message = error instanceof Error ? error.message : String(error);
      return err(`SSH target ${target}: ${message}`);
    }
  } else {
    const rawCwd = typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : ctx.cwd;
    cwd = isAbsolute(rawCwd) ? resolve(rawCwd) : resolve(ctx.cwd, rawCwd);
    const cwdStat = await stat(cwd).catch(() => null);
    if (!cwdStat?.isDirectory()) {
      stream.end();
      return err(`Working directory does not exist: ${cwd}`);
    }
    child = spawn("bash", ["-c", command], {
      cwd,
      env: process.env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  const job: Job = {
    id,
    child,
    cwd,
    target: target ?? null,
    remotePid: null,
    remoteAdapter,
    remoteLease,
    logPath,
    stream,
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    signal: null,
    requestedSignal: null,
    spawnError: null,
    tail: Buffer.alloc(0),
    tailBytes: ctx.cfg.limits.maxBytes,
    totalBytes: 0,
    logBytes: 0,
    logCapped: false,
    logFailed: false,
    waitingDrain: false,
    timeoutSeconds,
    timedOut: false,
    timeoutTimer: null,
    hardKillTimer: null,
  };
  jobs.set(id, job);

  stream.on("error", (e) => {
    job.logFailed = true;
    resumeOutput(job);
    console.error(`[code-mcp] job ${id} log write failed:`, e.message);
  });
  child.stdout?.on("data", (d: Buffer) => appendOutput(job, d));

  let remotePidPromise: Promise<number> | null = null;
  let rejectRemotePid: ((error: Error) => void) | null = null;
  let markerPending = marker !== null;
  let markerBuffer = Buffer.alloc(0);

  if (marker) {
    let resolveRemotePid!: (pid: number) => void;
    remotePidPromise = new Promise<number>((resolvePid, rejectPid) => {
      resolveRemotePid = resolvePid;
      rejectRemotePid = rejectPid;
    });
    const markerPrefix = Buffer.from(`${marker}\t`, "utf8");
    const donePrefix = Buffer.from(`${marker}_DONE\t`, "utf8");
    const keepBytes = Math.max(markerPrefix.length, donePrefix.length) + 32;

    const scanRemoteControl = () => {
      while (markerBuffer.length > 0) {
        const startPid = markerBuffer.indexOf(markerPrefix);
        const startDone = markerBuffer.indexOf(donePrefix);
        let kind: "pid" | "done" | null = null;
        let start = -1;
        let prefix: Buffer | null = null;

        if (startPid >= 0 && (startDone < 0 || startPid < startDone)) {
          kind = "pid";
          start = startPid;
          prefix = markerPrefix;
        } else if (startDone >= 0) {
          kind = "done";
          start = startDone;
          prefix = donePrefix;
        }

        if (!kind || !prefix) {
          if (markerBuffer.length > 64 * 1024) {
            const flushBytes = markerBuffer.length - keepBytes;
            appendOutput(job, markerBuffer.subarray(0, flushBytes));
            markerBuffer = markerBuffer.subarray(flushBytes);
          }
          return;
        }

        const lineEnd = markerBuffer.indexOf(0x0a, start + prefix.length);
        if (lineEnd < 0) {
          if (start > 0) {
            appendOutput(job, markerBuffer.subarray(0, start));
            markerBuffer = markerBuffer.subarray(start);
          }
          return;
        }

        if (start > 0) appendOutput(job, markerBuffer.subarray(0, start));
        const rawValue = markerBuffer.subarray(start + prefix.length, lineEnd).toString("utf8").trim();
        markerBuffer = markerBuffer.subarray(lineEnd + 1);

        if (kind === "pid") {
          markerPending = false;
          const pid = Number(rawValue);
          if (!Number.isSafeInteger(pid) || pid <= 0) {
            rejectRemotePid?.(new Error(`Remote job returned an invalid pid: ${JSON.stringify(rawValue)}`));
          } else {
            job.remotePid = pid;
            resolveRemotePid(pid);
          }
        } else {
          const code = Number(rawValue);
          if (Number.isSafeInteger(code) && code >= 0) {
            job.exitCode = code;
            if (job.endedAt === null) job.endedAt = Date.now();
            clearJobTimers(job);
            releaseRemoteLease(job);
          }
        }
      }
    };

    child.stderr?.on("data", (chunk: Buffer) => {
      markerBuffer = Buffer.concat([markerBuffer, chunk]);
      scanRemoteControl();
    });
  } else {
    child.stderr?.on("data", (d: Buffer) => appendOutput(job, d));
  }

  let spawned = false;
  child.once("spawn", () => {
    spawned = true;
  });
  child.once("error", (e) => {
    job.spawnError = e.message;
    if (!spawned) job.endedAt = Date.now();
    clearJobTimers(job);
  });
  // Like Pi background-tasks, process state follows `exit`; `close` is only I/O cleanup.
  // Descendants may inherit stdio and keep `close` pending after the actual job has exited.
  child.once("exit", (code, signal) => {
    if (job.endedAt === null) {
      job.exitCode = code;
      job.signal = signal as NodeJS.Signals | null;
      job.endedAt = Date.now();
    }
    clearJobTimers(job);
    releaseRemoteLease(job);
  });
  child.once("close", () => {
    if (markerPending) {
      markerPending = false;
      rejectRemotePid?.(new Error("Remote job closed before reporting its pid"));
    }
    if (markerBuffer.length) appendOutput(job, markerBuffer);
    markerBuffer = Buffer.alloc(0);
    resumeOutput(job);
    stream.end(() => void chmod(logPath, 0o600).catch(() => undefined));
  });

  if (remotePidPromise) {
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        remotePidPromise,
        new Promise<never>((_, rejectPid) => {
          startupTimer = setTimeout(
            () => rejectPid(new Error("Timed out waiting for the remote job pid")),
            ctx.cfg.ssh.connectTimeoutSeconds * 1_000 + 5_000,
          );
          startupTimer.unref?.();
        }),
      ]);
    } catch (error) {
      if (startupTimer) clearTimeout(startupTimer);
      jobs.delete(id);
      releaseRemoteLease(job);
      killTree(job, "SIGTERM");
      const message = error instanceof Error ? error.message : String(error);
      return err(`Failed to start remote job on ${target}: ${message}`);
    } finally {
      if (startupTimer) clearTimeout(startupTimer);
    }
  }

  armJobTimeout(job);

  return structured({
    jobId: id,
    logPath,
  });
}

export async function jobStatus(_ctx: ToolCtx, args: any): Promise<ToolResult> {
  const id = String(args?.jobId ?? "").trim();
  if (!id) {
    const now = Date.now();
    return structured({
      jobs: Array.from(jobs.values()).map((job) => jobSummary(job, now)),
    });
  }

  const job = jobs.get(id);
  if (!job) return err(`Unknown job: ${id}`);

  const detail = jobDetail(job);
  return structured({ job: detail }, detail.status === "failed");
}

export async function jobSend(_ctx: ToolCtx, args: any): Promise<ToolResult> {
  const id = String(args?.jobId ?? "").trim();
  if (!id) return err("jobId must not be empty.");
  const job = jobs.get(id);
  if (!job) return err(`Unknown job: ${id}`);
  if (job.endedAt !== null || job.spawnError) return err(`Job is not running: ${id}`);

  const hasData = typeof args?.data === "string";
  const rawSignal = typeof args?.signal === "string" ? args.signal.trim().toUpperCase() : "";
  if (Number(hasData) + Number(!!rawSignal) !== 1) return err("Provide exactly one of data or signal.");
  if (rawSignal && !(rawSignal in osConstants.signals)) return err(`Unsupported signal: ${rawSignal}`);
  const signal = rawSignal ? (rawSignal as NodeJS.Signals) : null;

  const actions: string[] = [];
  if (hasData) {
    if (!job.child.stdin || job.child.stdin.destroyed || !job.child.stdin.writable) return err(`Job stdin is not writable: ${id}`);
    const data = args.data as string;
    await new Promise<void>((resolveWrite, rejectWrite) => {
      job.child.stdin!.write(data, (e) => (e ? rejectWrite(e) : resolveWrite()));
    }).catch((e) => {
      throw new Error(`Failed to write job stdin: ${(e as Error).message}`);
    });
    actions.push(`wrote ${Buffer.byteLength(data)} byte(s) to stdin`);
  }

  if (signal) {
    try {
      await sendJobSignal(job, signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return err(`Failed to send ${signal} to ${id}${job.target ? ` on ${job.target}` : ""}: ${message}`);
    }
    job.requestedSignal = signal;
    actions.push(`sent ${signal}`);
  }

  const message = `${id}: ${actions.join("; ")}`;
  return {
    content: [{ type: "text", text: message }],
    structuredContent: { result: message },
  };
}

export async function shutdownJobs(): Promise<void> {
  await Promise.all(Array.from(jobs.values()).map(async (job) => {
    clearJobTimers(job);
    if (job.endedAt !== null || job.spawnError) return;
    try {
      await sendJobSignal(job, "SIGTERM");
      job.requestedSignal = "SIGTERM";
    } catch {
      // If remote signaling fails, at least close the local transport process.
      killTree(job, "SIGTERM");
    }
  }));
}
