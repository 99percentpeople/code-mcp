import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { chmod, mkdir, stat } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { JOB_DIR } from "./config.ts";
import { formatSize } from "./truncate.ts";
import type { ToolCtx, ToolResult } from "./tools.ts";

const MAX_JOB_LOG_BYTES = 16 * 1024 * 1024;

interface Job {
  id: string;
  child: ChildProcess;
  cwd: string;
  logPath: string;
  stream: WriteStream;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  spawnError: string | null;
  tail: Buffer;
  tailBytes: number;
  totalBytes: number;
  logBytes: number;
  logCapped: boolean;
  logFailed: boolean;
  waitingDrain: boolean;
}

const jobs = new Map<string, Job>();
const jobRunTag = `${process.pid}-${Date.now().toString(36)}`;
let jobDirReady = false;

const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const err = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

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

export async function jobStart(ctx: ToolCtx, args: any): Promise<ToolResult> {
  const command = String(args?.command ?? "").trim();
  if (!command) return err("command must not be empty.");

  const rawCwd = typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : ctx.cwd;
  const cwd = isAbsolute(rawCwd) ? resolve(rawCwd) : resolve(ctx.cwd, rawCwd);
  const cwdStat = await stat(cwd).catch(() => null);
  if (!cwdStat?.isDirectory()) return err(`Working directory does not exist: ${cwd}`);

  await ensureJobDir();
  const id = newJobId();
  const logPath = join(JOB_DIR, `${jobRunTag}-${id}.log`);
  const stream = createWriteStream(logPath, { flags: "w", mode: 0o600 });
  const child = spawn("bash", ["-c", command], {
    cwd,
    env: process.env,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });

  const job: Job = {
    id,
    child,
    cwd,
    logPath,
    stream,
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    signal: null,
    spawnError: null,
    tail: Buffer.alloc(0),
    tailBytes: ctx.cfg.limits.maxBytes,
    totalBytes: 0,
    logBytes: 0,
    logCapped: false,
    logFailed: false,
    waitingDrain: false,
  };
  jobs.set(id, job);

  stream.on("error", (e) => {
    job.logFailed = true;
    resumeOutput(job);
    console.error(`[code-mcp] job ${id} log write failed:`, e.message);
  });
  child.stdout?.on("data", (d: Buffer) => appendOutput(job, d));
  child.stderr?.on("data", (d: Buffer) => appendOutput(job, d));
  let spawned = false;
  child.once("spawn", () => {
    spawned = true;
  });
  child.once("error", (e) => {
    job.spawnError = e.message;
    if (!spawned) job.endedAt = Date.now();
  });
  // Like Pi background-tasks, process state follows `exit`; `close` is only I/O cleanup.
  // Descendants may inherit stdio and keep `close` pending after the actual job has exited.
  child.once("exit", (code, signal) => {
    job.exitCode = code;
    job.signal = signal as NodeJS.Signals | null;
    job.endedAt = Date.now();
  });
  child.once("close", () => {
    resumeOutput(job);
    stream.end(() => void chmod(logPath, 0o600).catch(() => undefined));
  });

  return ok(`Started ${id}\npid: ${child.pid ?? "unknown"}\ncwd: ${cwd}\nlog: ${logPath}`);
}

export async function jobStatus(_ctx: ToolCtx, args: any): Promise<ToolResult> {
  const id = String(args?.jobId ?? "").trim();
  if (!id) {
    if (jobs.size === 0) return ok("No background jobs.");
    const lines = Array.from(jobs.values()).map((job) => {
      const state = jobState(job);
      const duration = (job.endedAt ?? Date.now()) - job.startedAt;
      return `${job.id}  ${state}  pid=${job.child.pid ?? "unknown"}  durationMs=${duration}`;
    });
    return ok(lines.join("\n"));
  }

  const job = jobs.get(id);
  if (!job) return err(`Unknown job: ${id}`);

  const state = jobState(job);
  const now = job.endedAt ?? Date.now();
  const lines = [
    `job: ${job.id}`,
    `status: ${state}`,
    `pid: ${job.child.pid ?? "unknown"}`,
    `cwd: ${job.cwd}`,
    `durationMs: ${now - job.startedAt}`,
    `exitCode: ${job.exitCode ?? ""}`,
    `signal: ${job.signal ?? ""}`,
    `outputBytes: ${job.totalBytes}`,
    `log: ${job.logPath}`,
  ];
  if (job.logCapped) lines.push(`logNote: capped at ${formatSize(MAX_JOB_LOG_BYTES)}; tail below is still current`);
  if (job.logFailed) lines.push("logNote: log write failed; tail below may still be available");
  if (job.spawnError) lines.push(`error: ${job.spawnError}`);

  const tail = job.tail.toString("utf8");
  if (tail) lines.push("", "--- tail ---", tail);
  return { content: [{ type: "text", text: lines.join("\n") }], isError: state === "failed" };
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
    killTree(job, signal);
    actions.push(`sent ${signal}`);
  }

  return ok(`${id}: ${actions.join("; ")}`);
}

export function shutdownJobs(): void {
  for (const job of jobs.values()) {
    if (job.endedAt === null && !job.spawnError) killTree(job, "SIGTERM");
  }
}
