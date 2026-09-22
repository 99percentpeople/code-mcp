/**
 * Implementations of the four core tools: read / write / edit / bash, aligned with pi agent behavior.
 *
 * This version has no safety.ts. There are no path restrictions or command blocklists, so the tools
 * can access anything available to the current local user. Every call is still written to the audit log.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import { OUTPUT_DIR, type Config } from "./config.ts";
import { applyEdits, type TextEdit } from "./edit-diff.ts";
import { sshSessions } from "./ssh/session-manager.ts";
import { formatSize, truncateHead, truncateTail } from "./truncate.ts";

/** Files larger than this are not read fully into memory; inspect them with bash head/tail/rg instead. */
const MAX_READ_FILE_BYTES = 8 * 1024 * 1024;
const MAX_SPILL_BYTES = 100 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

export type Block = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export interface ToolResult {
  content: Block[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface ToolCtx {
  cfg: Config;
  /** Configured directory for this call: base for relative paths and cwd for bash. */
  cwd: string;
}

const err = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
const structured = (text: string, data: Record<string, unknown>, isError = false): ToolResult => ({
  content: [{ type: "text", text }],
  structuredContent: data,
  ...(isError ? { isError: true } : {}),
});

function targetFrom(args: any): string | undefined {
  if (typeof args?.target !== "string") return undefined;
  const target = args.target.trim();
  return target || undefined;
}

function cwdFrom(args: any): string | undefined {
  if (typeof args?.cwd !== "string") return undefined;
  const cwd = args.cwd.trim();
  return cwd || undefined;
}

function localCwd(ctx: ToolCtx, args: any): string {
  const requested = cwdFrom(args);
  if (!requested) return ctx.cwd;
  return isAbsolute(requested) ? resolve(requested) : resolve(ctx.cwd, requested);
}

function remoteFailure(target: string, error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return err(`SSH target ${target}: ${message}`);
}

/**
 * If the workspace does not exist, fail immediately with a clear error.
 * Otherwise bash may report the misleading `posix_spawn 'bash' ENOENT`, while read/write/edit
 * can report `File not found` for relative paths and cause pointless retries.
 */
async function workspaceProblem(ctx: ToolCtx, workspace = ctx.cwd): Promise<string | null> {
  const st = await stat(workspace).catch(() => null);
  if (st?.isDirectory()) return null;
  const hint = workspace === ctx.cwd
    ? 'Fix the "defaultCwd" value in the server config (a leading ~ and $HOME are expanded).'
    : "Choose an existing cwd or omit cwd to use defaultCwd.";
  return (
    `Working directory does not exist: ${workspace}\n` +
    `Relative file paths resolve against it and bash runs there. ${hint} ` +
    `Absolute paths in read/write/edit remain usable.`
  );
}

/** Resolve relative paths against the workspace, preserve absolute paths, and display out-of-workspace paths absolutely. */
function resolvePath(workspace: string, p: string): { abs: string; display: string } {
  const abs = isAbsolute(p) ? resolve(p) : resolve(workspace, p);
  const rel = relative(workspace, abs);
  const inside = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  return { abs, display: inside ? rel.split("\\").join("/") : rel === "" ? "." : abs };
}

/** Ensure the spill directory exists. The one-time mkdir cost per process is negligible. */
let outputDirReady = false;
async function ensureOutputDir(): Promise<void> {
  if (outputDirReady) return;
  await mkdir(OUTPUT_DIR, { recursive: true, mode: 0o700 });
  // mkdir mode does not change permissions on an existing directory.
  await chmod(OUTPUT_DIR, 0o700);
  outputDirReady = true;
}

function spillPathFor(): string {
  return join(OUTPUT_DIR, `${Date.now()}-${randomBytes(4).toString("hex")}.log`);
}

interface RunResult {
  code: number | null;
  /** Bounded tail used for display; use spillPath/fullText for the complete output. */
  tail: string;
  totalBytes: number;
  totalLines: number;
  timedOut: boolean;
  spawnError?: string;
  /** Output streamed to disk after crossing the in-memory threshold. */
  spillPath: string | null;
  /** Stop extending the full spill log after the hard cap, while still retaining the true tail. */
  spillCapped: boolean;
  /** Small complete output still held in memory, used to create a spill file when only the line limit is exceeded. */
  fullText: string | null;
}

/**
 * Merge stdout/stderr in arrival order, matching pi's shell tool behavior.
 *
 * Output strategy:
 *   · Keep complete output in memory until maxBytes is crossed.
 *   · After that, create a temp file, flush buffered output into it, and stream later chunks with backpressure.
 *   · Cap the full spill log at 100MB while continuing to consume output and preserve the true tail.
 *   · This keeps normal build logs complete without allowing extreme output to consume unbounded memory or disk.
 */
function runMerged(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; maxBytes: number },
): Promise<RunResult> {
  return new Promise((resolve) => {
    const cap = opts.maxBytes;
    let mem = ""; // Keep complete output until the cap is exceeded.
    let tail = ""; // Always retain the last cap bytes.
    let totalBytes = 0;
    let totalLines = 0;
    let spilling = false;
    let spillPath: string | null = null;
    let stream: WriteStream | null = null;
    let spillFailed = false;
    let spillBytes = 0;
    let spillCapped = false;
    let waitingDrain = false;
    let timedOut = false;
    let done = false;
    let hardKillTimer: ReturnType<typeof setTimeout> | null = null;

    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: process.env,
        // Create a separate POSIX process group so timeout can terminate background descendants too.
        detached: process.platform !== "win32",
      });
    } catch (e) {
      resolve({
        code: null,
        tail: "",
        totalBytes: 0,
        totalLines: 0,
        timedOut: false,
        spawnError: (e as Error).message,
        spillPath: null,
        spillCapped: false,
        fullText: "",
      });
      return;
    }

    const finish = async (code: number | null, spawnError?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      if (stream) {
        await new Promise<void>((r) => stream!.end(() => r()));
        if (spillPath) await chmod(spillPath, 0o600).catch(() => undefined);
      }
      resumeOutput();
      resolve({
        code,
        tail,
        totalBytes,
        totalLines,
        timedOut,
        ...(spawnError ? { spawnError } : {}),
        spillPath: spilling && !spillFailed ? spillPath : null,
        spillCapped,
        fullText: spilling ? null : mem,
      });
    };

    const killTree = (signal: NodeJS.Signals) => {
      if (process.platform !== "win32" && child.pid) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // The process group may already be gone; fall back to killing the child directly.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Already exited; nothing to do.
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree("SIGTERM");
      hardKillTimer = setTimeout(() => killTree("SIGKILL"), 3000);
    }, opts.timeoutMs);

    const resumeOutput = () => {
      if (!waitingDrain) return;
      waitingDrain = false;
      child.stdout?.resume();
      child.stderr?.resume();
    };

    const writeSpill = (d: Buffer) => {
      if (!stream || spillFailed || spillCapped || d.length === 0) return;
      const remaining = MAX_SPILL_BYTES - spillBytes;
      if (remaining <= 0) {
        spillCapped = true;
        return;
      }

      const chunk = d.length > remaining ? d.subarray(0, remaining) : d;
      spillBytes += chunk.length;
      const writable = stream.write(chunk);
      if (!writable && !waitingDrain) {
        waitingDrain = true;
        child.stdout?.pause();
        child.stderr?.pause();
        stream.once("drain", resumeOutput);
      }
      if (chunk.length < d.length || spillBytes >= MAX_SPILL_BYTES) spillCapped = true;
    };

    const append = (d: Buffer) => {
      totalBytes += d.length;
      const s = d.toString("utf8");
      for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) totalLines++;

      tail = tail.length + s.length > cap * 2 ? (tail + s).slice(-cap) : tail + s;

      if (stream) {
        writeSpill(d);
        return;
      }
      mem += s;
      if (mem.length > cap) {
        // First overflow: open a spill file, flush everything accumulated so far, then stream only to the file.
        spilling = true;
        spillPath = spillPathFor();
        stream = createWriteStream(spillPath, { flags: "w", mode: 0o600 });
        stream.on("error", (e) => {
          spillFailed = true;
          resumeOutput();
          console.error("[code-mcp] failed to write full output log:", e.message);
        });
        writeSpill(Buffer.from(mem, "utf8"));
        mem = "";
      }
    };

    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (e) => void finish(null, e.message));
    child.on("close", (code) => void finish(code));
  });
}

function formatTextRead(
  cfg: Config,
  args: any,
  sourcePath: string,
  display: string,
  size: number,
  buf: Buffer,
): ToolResult {
  if (buf.subarray(0, 8192).includes(0)) return err(`${sourcePath} appears to be binary (${formatSize(size)}).`);

  const text = buf.toString("utf8");
  const allLines = text.split("\n");
  const totalLines = text.endsWith("\n") ? allLines.length - 1 : allLines.length;
  const startLine = Math.max(1, Math.trunc(Number(args?.offset ?? 1)) || 1);
  const rawLimit = Number(args?.limit);
  const userLimit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : undefined;

  if (startLine > totalLines) {
    const out = `[${display} has ${totalLines} line(s); offset=${startLine} is past the end.]`;
    return structured(out, { text: out });
  }

  const sliceStart = startLine - 1;
  const sliceEnd = userLimit !== undefined ? sliceStart + userLimit : allLines.length;
  const sliceLines = allLines.slice(sliceStart, sliceEnd);
  const tr = truncateHead(sliceLines.join("\n"), { maxLines: cfg.limits.maxLines, maxBytes: cfg.limits.maxBytes });

  if (tr.truncated && tr.outputLines === 0) {
    const lineBytes = Buffer.byteLength(sliceLines[0] ?? "", "utf8");
    return err(
      `Line ${startLine} in ${display} is ${formatSize(lineBytes)}, exceeding the ${formatSize(cfg.limits.maxBytes)} per-read byte limit. ` +
        "read does not return partial lines; use bash with byte-oriented tools (for example head -c, tail -c, or cut) to inspect it.",
    );
  }

  let out = tr.content;
  const shownStart = startLine;
  const shownEnd = startLine + Math.max(tr.outputLines, 0) - 1;
  let nextOffset: number | null = null;
  if (tr.truncated) {
    nextOffset = shownEnd + 1;
    out +=
      tr.truncatedBy === "lines"
        ? `\n\n[Showing lines ${shownStart}-${shownEnd} of ${totalLines}. Use offset=${nextOffset} to continue.]`
        : `\n\n[Showing lines ${shownStart}-${shownEnd} of ${totalLines} (${formatSize(cfg.limits.maxBytes)} limit). Use offset=${nextOffset} to continue.]`;
  } else if (userLimit !== undefined && sliceStart + userLimit < totalLines) {
    const remaining = totalLines - (sliceStart + userLimit);
    nextOffset = sliceStart + userLimit + 1;
    out += `\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
  }
  return structured(out, { text: out });
}

// ---------------------------------------------------------------------------
// read
// ---------------------------------------------------------------------------
export async function toolRead(ctx: ToolCtx, args: any): Promise<ToolResult> {
  const { cfg, cwd } = ctx;
  const p = String(args?.path ?? "");
  const target = targetFrom(args);
  if (!p) return err("path must not be empty.");

  if (target) {
    let lease: Awaited<ReturnType<typeof sshSessions.acquire>> | undefined;
    try {
      lease = await sshSessions.acquire(target, cfg.ssh);
      const { adapter } = lease;
      const resolved = adapter.resolvePath(p);
      const st = await adapter.stat(p);
      if (!st.exists) return err(`File not found: ${p}`);
      if (st.isDirectory) return err(`${p} is a directory. Use bash with ls to list it.`);
      const extension = adapter.workspace.platform === "windows"
        ? win32.extname(resolved.native)
        : extname(resolved.native);
      const mime = IMAGE_MIME[extension.toLowerCase()];
      if (mime) {
        if (st.size > cfg.limits.maxImageBytes) {
          return err(`Image too large: ${formatSize(st.size)} exceeds the ${formatSize(cfg.limits.maxImageBytes)} limit.`);
        }
        const data = (await adapter.readFile(p, st.size + 4096)).toString("base64");
        return {
          content: [
            { type: "text", text: `Image: ${resolved.display} (${formatSize(st.size)}, ${mime})` },
            { type: "image", data, mimeType: mime },
          ],
          structuredContent: { mimeType: mime },
        };
      }
      if (st.size > MAX_READ_FILE_BYTES) {
        return err(
          `${p} is ${formatSize(st.size)}, too large to read whole. Use bash with rg/head/tail to inspect it, or read a specific line range.`,
        );
      }
      const buf = await adapter.readFile(p, st.size + 4096);
      return formatTextRead(cfg, args, p, resolved.display, st.size, buf);
    } catch (error) {
      return remoteFailure(target, error);
    } finally {
      lease?.release();
    }
  }

  if (!isAbsolute(p)) {
    const bad = await workspaceProblem(ctx);
    if (bad) return err(bad);
  }
  const { abs, display } = resolvePath(cwd, p);
  const st = await stat(abs).catch(() => null);
  if (!st) return err(`File not found: ${p}`);
  if (st.isDirectory()) return err(`${p} is a directory. Use bash with ls to list it.`);

  const mime = IMAGE_MIME[extname(abs).toLowerCase()];
  if (mime) {
    if (st.size > cfg.limits.maxImageBytes) {
      return err(`Image too large: ${formatSize(st.size)} exceeds the ${formatSize(cfg.limits.maxImageBytes)} limit.`);
    }
    const data = (await readFile(abs)).toString("base64");
    return {
      content: [
        { type: "text", text: `Image: ${display} (${formatSize(st.size)}, ${mime})` },
        { type: "image", data, mimeType: mime },
      ],
      structuredContent: { mimeType: mime },
    };
  }

  if (st.size > MAX_READ_FILE_BYTES) {
    return err(
      `${p} is ${formatSize(st.size)}, too large to read whole. Use bash with rg/head/tail to inspect it, or read a specific line range.`,
    );
  }
  return formatTextRead(cfg, args, p, display, st.size, await readFile(abs));
}

// ---------------------------------------------------------------------------
// write
// ---------------------------------------------------------------------------
export async function toolWrite(ctx: ToolCtx, args: any): Promise<ToolResult> {
  const { cfg, cwd } = ctx;
  const p = String(args?.path ?? "");
  const target = targetFrom(args);
  const content = typeof args?.content === "string" ? args.content : null;
  if (!p) return err("path must not be empty.");
  if (content === null) return err("content must be a string.");

  const buf = Buffer.from(content, "utf8");
  if (buf.length > cfg.limits.maxWriteBytes) {
    return err(`Content too large: ${formatSize(buf.length)} exceeds the ${formatSize(cfg.limits.maxWriteBytes)} limit.`);
  }

  if (target) {
    let lease: Awaited<ReturnType<typeof sshSessions.acquire>> | undefined;
    try {
      lease = await sshSessions.acquire(target, cfg.ssh);
      const { adapter } = lease;
      const resolved = adapter.resolvePath(p);
      const existing = await adapter.stat(p);
      if (existing.exists && existing.isDirectory) return err(`${p} is a directory.`);
      await adapter.writeFile(p, buf);
      const text = `Wrote ${resolved.display} (${formatSize(buf.length)}).`;
      return structured(text, { result: text });
    } catch (error) {
      return remoteFailure(target, error);
    } finally {
      lease?.release();
    }
  }

  if (!isAbsolute(p)) {
    const bad = await workspaceProblem(ctx);
    if (bad) return err(bad);
  }
  const { abs, display } = resolvePath(cwd, p);
  const existing = await stat(abs).catch(() => null);
  if (existing?.isDirectory()) return err(`${p} is a directory.`);

  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, buf);
  const text = `Wrote ${display} (${formatSize(buf.length)}).`;
  return structured(text, { result: text });
}

// ---------------------------------------------------------------------------
// edit
// ---------------------------------------------------------------------------
export async function toolEdit(ctx: ToolCtx, args: any): Promise<ToolResult> {
  const { cfg, cwd } = ctx;
  const p = String(args?.path ?? "");
  const target = targetFrom(args);
  const edits: TextEdit[] = Array.isArray(args?.edits) ? args.edits : [];
  if (!p) return err("path must not be empty.");
  if (edits.length === 0) return err("edits must be a non-empty array of {oldText, newText} objects.");

  if (target) {
    let lease: Awaited<ReturnType<typeof sshSessions.acquire>> | undefined;
    try {
      lease = await sshSessions.acquire(target, cfg.ssh);
      const { adapter } = lease;
      const resolved = adapter.resolvePath(p);
      const st = await adapter.stat(p);
      if (!st.exists) return err(`File not found: ${p}. Use write to create a new file.`);
      if (st.isDirectory) return err(`${p} is a directory.`);
      if (st.size > MAX_READ_FILE_BYTES) return err(`${p} is ${formatSize(st.size)}, too large to edit safely.`);

      const raw = (await adapter.readFile(p, st.size + 4096)).toString("utf8");
      let result: { content: string; usedFuzzy: boolean };
      try {
        result = applyEdits(raw, edits, resolved.display);
      } catch (error) {
        return err((error as Error).message);
      }

      const outBytes = Buffer.byteLength(result.content, "utf8");
      if (outBytes > cfg.limits.maxWriteBytes) {
        return err(`Edited result would be ${formatSize(outBytes)}, exceeding the ${formatSize(cfg.limits.maxWriteBytes)} limit.`);
      }
      await adapter.writeFile(p, result.content);
      const text = `Edited ${resolved.display}: ${edits.length} replacement(s) applied${result.usedFuzzy ? " (fuzzy match used)" : ""}.`;
      return structured(text, { result: text });
    } catch (error) {
      return remoteFailure(target, error);
    } finally {
      lease?.release();
    }
  }

  if (!isAbsolute(p)) {
    const bad = await workspaceProblem(ctx);
    if (bad) return err(bad);
  }

  const { abs, display } = resolvePath(cwd, p);
  const st = await stat(abs).catch(() => null);
  if (!st) return err(`File not found: ${p}. Use write to create a new file.`);
  if (st.isDirectory()) return err(`${p} is a directory.`);
  if (st.size > MAX_READ_FILE_BYTES) return err(`${p} is ${formatSize(st.size)}, too large to edit safely.`);

  const raw = (await readFile(abs)).toString("utf8");
  let result: { content: string; usedFuzzy: boolean };
  try {
    result = applyEdits(raw, edits, display);
  } catch (e) {
    return err((e as Error).message);
  }

  const outBytes = Buffer.byteLength(result.content, "utf8");
  if (outBytes > cfg.limits.maxWriteBytes) {
    return err(`Edited result would be ${formatSize(outBytes)}, exceeding the ${formatSize(cfg.limits.maxWriteBytes)} limit.`);
  }
  await writeFile(abs, result.content);
  const text = `Edited ${display}: ${edits.length} replacement(s) applied${result.usedFuzzy ? " (fuzzy match used)" : ""}.`;
  return structured(text, { result: text });
}

// ---------------------------------------------------------------------------
// bash
// ---------------------------------------------------------------------------
export async function toolBash(ctx: ToolCtx, args: any): Promise<ToolResult> {
  const { cfg } = ctx;
  const target = targetFrom(args);
  const command = String(args?.command ?? "").trim();
  const requestedCwd = cwdFrom(args);
  if (!command) return err("command must not be empty.");

  const requested = Number(args?.timeout);
  const clamped = Number.isFinite(requested) && requested > 0 && Math.trunc(requested) > cfg.limits.maxBashTimeoutSeconds;
  const timeoutSeconds =
    Number.isFinite(requested) && requested > 0
      ? Math.min(Math.trunc(requested), cfg.limits.maxBashTimeoutSeconds)
      : Math.min(cfg.limits.defaultBashTimeoutSeconds, cfg.limits.maxBashTimeoutSeconds);

  await ensureOutputDir();
  let res: RunResult;

  if (target) {
    let lease: Awaited<ReturnType<typeof sshSessions.acquire>> | undefined;
    try {
      lease = await sshSessions.acquire(target, cfg.ssh);
      const remoteCommand = lease.adapter.buildShellCommand(command, requestedCwd, timeoutSeconds);
      const invocation = await lease.adapter.client.commandInvocation(remoteCommand);
      // Prefer a remote timeout because only the remote host can reliably terminate its process tree.
      // Hosts without a native remote timeout keep the old local-channel timeout behavior.
      const remoteTimeout = lease.adapter.supportsRemoteTimeout;
      res = await runMerged(invocation.executable, invocation.args, {
        cwd: process.cwd(),
        timeoutMs: (timeoutSeconds + (remoteTimeout ? 5 : 0)) * 1000,
        maxBytes: cfg.limits.maxBytes,
      });
      // GNU timeout and the Windows wrapper use 124 specifically for an elapsed remote timeout.
      if (remoteTimeout && !res.timedOut && res.code === 124) res.timedOut = true;
    } catch (error) {
      return remoteFailure(target, error);
    } finally {
      lease?.release();
    }
  } else {
    const base = localCwd(ctx, args);
    const bad = await workspaceProblem(ctx, base);
    if (bad) return err(bad);
    res = await runMerged("bash", ["-c", command], {
      cwd: base,
      timeoutMs: timeoutSeconds * 1000,
      maxBytes: cfg.limits.maxBytes,
    });
  }

  if (res.spawnError) {
    return err(target ? `Failed to start SSH command for ${target}: ${res.spawnError}` : `Failed to start bash: ${res.spawnError}`);
  }

  // Display content from the bounded tail buffer so it is the true last N lines.
  const tr = truncateTail(res.tail, { maxLines: cfg.limits.maxLines, maxBytes: cfg.limits.maxBytes });
  let out = tr.content;

  // Determine truncation from the true totals, not from tr: res.tail is already bounded,
  // so checking truncation on that buffer again could incorrectly report it as complete.
  const truncated = res.totalBytes > cfg.limits.maxBytes || res.totalLines > cfg.limits.maxLines;
  let fullLogPath = res.spillPath;
  if (truncated) {
    let file = fullLogPath;
    if (!file && res.fullText !== null) {
      // Byte size stayed below the memory threshold but line count exceeded the limit; save the complete output now.
      try {
        const p = spillPathFor();
        await writeFile(p, res.fullText, { mode: 0o600 });
        await chmod(p, 0o600);
        file = p;
        fullLogPath = p;
      } catch (e) {
        console.error("[code-mcp] failed to write full output log:", (e as Error).message);
      }
    }
    const by = res.totalBytes > cfg.limits.maxBytes ? " (byte limit)" : "";
    out += file
      ? res.spillCapped
        ? `\n\n[Output truncated to last ${tr.outputLines} line(s) / ${formatSize(tr.outputBytes)}${by}. ` +
          `Output reached the ${formatSize(MAX_SPILL_BYTES)} full-log limit; the first ${formatSize(MAX_SPILL_BYTES)} was saved to ${file}. ` +
          `The displayed tail is still from the true end of the command.]`
        : `\n\n[Output truncated to last ${tr.outputLines} line(s) / ${formatSize(tr.outputBytes)}${by}. ` +
          `Full output (${formatSize(res.totalBytes)}, ${res.totalLines} lines) saved to ${file} — read it with read({path:"${file}"}).]`
      : `\n\n[Output truncated to last ${tr.outputLines} line(s); full output could not be saved.]`;
  }

  let isError = false;
  if (res.timedOut) {
    out = `[Command timed out after ${timeoutSeconds}s and was terminated]\n\n` + out;
    isError = true;
  } else if (res.code !== 0) {
    out += `\n\n[Exit code: ${res.code}]`;
    isError = true;
  }
  if (clamped) out += `\n[timeout clamped to the ${cfg.limits.maxBashTimeoutSeconds}s hard limit]`;
  if (!out.trim()) out = "(no output)";

  return structured(out, { output: out }, isError);
}

