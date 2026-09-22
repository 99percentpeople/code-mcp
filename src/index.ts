#!/usr/bin/env bun
/**
 * code-mcp exposes local coding operations directly as MCP tools for remote ChatGPT use.
 * ---------------------------------------------------------------------------
 *   ChatGPT ──OpenAI tunnel──> tunnel-client ──stdio──> this process
 *
 * The core tool surface follows pi agent (read / write / edit / bash), with
 * bash background mode plus job_status / job_send for tasks that exceed a single MCP response window.
 *
 * Configuration supports hot reload. Each tool call checks config.json metadata and reloads
 * changes while keeping the last valid config if parsing fails. SIGHUP forces a reload.
 *
 * This version has no sandbox: tools can access files and processes available to the local user.
 * Every tool call is recorded in ~/.local/state/code-mcp/audit.ndjson by default.
 *
 * stdout is reserved for MCP protocol traffic; logs always go to stderr.
 */
import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import { stat } from "node:fs/promises";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createConfigStore, type Config } from "./config.ts";
import { createAuditor } from "./audit.ts";
import * as T from "./tools.ts";
import * as J from "./jobs.ts";
import { sshSessions } from "./ssh/session-manager.ts";
import { formatSize } from "./truncate.ts";

const VERSION = "0.1.0";
const startedAt = Date.now();
let exitReason = "unknown";

// Low-volume diagnostics only. Synchronous stderr writes also work during process exit.
function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  try {
    writeSync(2, `[code-mcp] ${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, event, ...fields })}\n`);
  } catch {
    // A closed log pipe must not cause another exception during shutdown.
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.stack ?? error.message : String(error);
}

let shuttingDown = false;
async function shutdown(reason: string, code: number): Promise<never> {
  if (shuttingDown) {
    await new Promise<never>(() => {});
  }
  shuttingDown = true;
  exitReason = reason;
  logEvent("shutdown", { reason, code });
  try {
    await J.shutdownJobs();
    await sshSessions.disposeAll();
  } catch (error) {
    logEvent("shutdown_error", { error: errorText(error) });
    code = 1;
  }
  process.exit(code);
}

// Install these before configuration loading so startup failures are also recorded.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void shutdown(signal, 0));
}
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (error) => {
    logEvent("fatal", { reason: event, error: errorText(error) });
    void shutdown(event, 1); // Never continue serving after an unhandled failure.
  });
}
process.once("beforeExit", () => {
  if (exitReason === "unknown") exitReason = "event_loop_empty";
});
process.on("exit", (code) => {
  logEvent("exit", { code, reason: exitReason, uptimeMs: Date.now() - startedAt });
});
// The stdio SDK does not report stdin EOF through its onclose callback.
process.stdin.once("end", () => {
  if (exitReason === "unknown") exitReason = "stdin_end";
  logEvent("stdin_end");
  void shutdown("stdin_end", 0);
});
process.stdin.once("close", () => {
  if (exitReason === "unknown") exitReason = "stdin_close";
  logEvent("stdin_close");
  if (!shuttingDown) void shutdown("stdin_close", 0);
});
process.stdout.on("error", (error) => {
  logEvent("stdio_error", { stream: "stdout", error: errorText(error) });
  void shutdown("stdout_error", 1);
});
logEvent("starting", { version: VERSION, ppid: process.ppid, bun: process.versions.bun, entry: import.meta.url });

const cfgStore = createConfigStore();
const cfg0 = await cfgStore.get();
const auditors = new Map<string, ReturnType<typeof createAuditor>>();
function auditorFor(path: string) {
  let auditor = auditors.get(path);
  if (!auditor) {
    auditor = createAuditor(path);
    auditors.set(path, auditor);
  }
  return auditor;
}

const wsStat = await stat(cfg0.defaultCwd).catch(() => null);
if (!wsStat?.isDirectory()) {
  console.error(`[code-mcp] warning: defaultCwd does not exist: ${cfg0.defaultCwd}; bash and relative-path tools will fail until config.json is fixed`);
}

// ---------------------------------------------------------------------------
// Tool descriptions match pi's dist/core/tools/*.js wording where applicable.
// Rebuild them when config changes because truncation limits are embedded in the descriptions.
// ---------------------------------------------------------------------------
function buildDescriptions(cfg: Config) {
  // pi truncate.js: DEFAULT_MAX_BYTES / 1024 === 50
  const kb = cfg.limits.maxBytes / 1024;
  const max = cfg.limits.maxLines;
  return {
    read: `Read the contents of a local file or a file on an SSH target. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to ${max} lines or ${kb}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
    write:
      "Write content to a local file or a file on an SSH target. Creates the file if it doesn't exist, overwrites if it does, and automatically creates parent directories.",
    edit: "Edit a local file or a file on an SSH target using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits.",
    bash: `Execute a shell command locally with bash or on an SSH target using its detected Unix/Windows shell. Optional cwd selects the working directory. mode=foreground waits for completion and returns stdout/stderr; mode=background returns immediately with a job id for job_status/job_send. Foreground commands use the configured default timeout when timeout is omitted. Background commands have no timeout unless timeout is explicitly provided. Output is truncated to last ${max} lines or ${kb}KB (whichever is hit first); foreground overflow is saved to a temp file.`,
    job_status: `Get one background bash job's status and latest output tail (up to ${kb}KB), or list jobs when jobId is omitted.`,
    job_send: "Send text to a running job's stdin or send it one control signal such as SIGINT or SIGTERM. Remote Windows jobs map SIGINT/SIGTERM/SIGKILL to process-tree termination.",
  };
}

// ---------------------------------------------------------------------------
// System instructions: tool behavior is based on pi's promptSnippet / promptGuidelines.
//
// Instructions are sent only during initialize and cannot be updated mid-session, so avoid
// hard-coding an absolute workspace path and describe only the stable defaultCwd semantics.
// ---------------------------------------------------------------------------
const INSTRUCTIONS = [
  "Tools:",
  "- read — Read file contents",
  "  · Use read to examine files instead of cat or sed.",
  "- write — Create or overwrite files",
  "  · Use write only for new files or complete rewrites.",
  "- edit — Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
  "  · Use edit for precise changes (edits[].oldText must match exactly)",
  "  · When changing multiple separate locations in one file, use one edit call with multiple entries in edits[] instead of multiple edit calls",
  "  · Each edits[].oldText is matched against the original file, not after earlier edits are applied. Do not emit overlapping or nested edits. Merge nearby changes into one edit.",
  "  · Keep edits[].oldText as small as possible while still being unique in the file. Do not pad with large unchanged regions.",
  "- bash — Execute commands in foreground or background mode",
  "  · Use the default mode=foreground for normal short commands, searches, git, tests and builds that should return their result directly.",
  "  · Use mode=background for long builds, tests, servers, or other commands that should return a job id immediately.",
  "  · Foreground bash uses the configured default timeout when timeout is omitted; background bash has no timeout unless timeout is explicitly provided.",
  "- job_status / job_send — Inspect and control jobs started by bash mode=background",
  "  · A remote job remembers its target in the returned jobId; use job_status/job_send with only that jobId.",
  "  · Use job_status to inspect completion and recent output; omit jobId to recover the current job list.",
  "  · Use job_send for exactly one action per call: write stdin or send a signal such as SIGINT/SIGTERM.",
  "",
  "Working directory:",
  "  · Without target, bash runs in the configured defaultCwd and relative file paths resolve against it.",
  "  · read/write/edit/bash accept an optional target naming an OpenSSH destination or Host alias from ~/.ssh/config.",
  "  · read/write/edit relative paths use defaultCwd locally or the remote login working directory with target.",
  "  · bash alone accepts optional cwd for a one-call local or remote working directory.",
  "  · Absolute paths are always used as-is.",
  "  · There is no sandbox: all tools can reach files available to the local or selected remote user.",
  "",
  "Environment notes:",
  "  · Truncated output: narrow the range (offset/limit, rg, head/tail) instead of repeating the same call.",
  "  · Every call is written to an audit log.",
].join("\n");

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------
const server = new McpServer(
  { name: "code-mcp", version: VERSION },
  { capabilities: { tools: { listChanged: true } }, instructions: INSTRUCTIONS },
);
server.server.onerror = (error) => logEvent("mcp_error", { error: errorText(error) });
server.server.onclose = () => {
  if (exitReason === "unknown") exitReason = "transport_closed";
  logEvent("transport_closed");
};

const registered: Record<string, RegisteredTool> = {};

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Audit only metadata and content hashes so source, secrets, and command credentials are not copied into logs. */
function auditArgs(name: string, args: any): string {
  const a = args ?? {};
  if (name === "read") return JSON.stringify({ target: a.target, path: a.path, offset: a.offset, limit: a.limit });
  if (name === "write") {
    const content = typeof a.content === "string" ? a.content : "";
    return JSON.stringify({ target: a.target, path: a.path, contentBytes: Buffer.byteLength(content), contentHash: shortHash(content) });
  }
  if (name === "edit") {
    const edits = Array.isArray(a.edits) ? a.edits : [];
    return JSON.stringify({
      target: a.target,
      path: a.path,
      editCount: edits.length,
      edits: edits.map((e: any) => {
        const oldText = typeof e?.oldText === "string" ? e.oldText : "";
        const newText = typeof e?.newText === "string" ? e.newText : "";
        return {
          oldBytes: Buffer.byteLength(oldText),
          newBytes: Buffer.byteLength(newText),
          oldHash: shortHash(oldText),
          newHash: shortHash(newText),
        };
      }),
    });
  }
  if (name === "bash") {
    const command = typeof a.command === "string" ? a.command : "";
    return JSON.stringify({ target: a.target, commandBytes: Buffer.byteLength(command), commandHash: shortHash(command), mode: a.mode, timeout: a.timeout, cwd: a.cwd });
  }
  if (name === "job_status") return JSON.stringify({ jobId: a.jobId });
  if (name === "job_send") {
    const data = typeof a.data === "string" ? a.data : "";
    return JSON.stringify({ jobId: a.jobId, dataBytes: Buffer.byteLength(data), dataHash: data ? shortHash(data) : undefined, signal: a.signal });
  }
  return JSON.stringify({});
}

/** Common wrapper: hot-read config on every call, contain internal errors, and audit the result. */
function register(
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodType>,
  run: (ctx: T.ToolCtx, args: any) => Promise<T.ToolResult>,
  outputSchema?: Record<string, z.ZodType>,
) {
  registered[name] = server.registerTool(name, { description, inputSchema, ...(outputSchema ? { outputSchema } : {}) }, async (args: any) => {
    const started = Date.now();
    const cfg = await cfgStore.get(); // Hot reload works because every call fetches the latest config.
    const ctx: T.ToolCtx = { cfg, cwd: cfg.defaultCwd };
    let result: T.ToolResult;
    try {
      result = await run(ctx, args);
    } catch (e) {
      logEvent("tool_error", { tool: name, error: errorText(e) });
      result = { content: [{ type: "text", text: `Internal error (${name}): ${(e as Error).message}` }], isError: true };
    }

    await auditorFor(cfg.auditFile)({
      event: "tool_call",
      pid: process.pid,
      tool: name,
      defaultCwd: cfg.defaultCwd,
      cwd: ctx.cwd,
      args: auditArgs(name, args),
      durationMs: Date.now() - started,
      isError: !!result.isError,
      resultTypes: result.content.map((c) => c.type),
      resultTextBytes: result.content.reduce((n, c) => n + (c.type === "text" ? Buffer.byteLength(c.text) : 0), 0),
    });

    return {
      content: result.content,
      ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
      ...(result.isError ? { isError: true } : {}),
    } as any;
  });
}

const desc0 = buildDescriptions(cfg0);

register(
  "read",
  desc0.read,
  {
    target: z.string().optional().describe("Optional SSH target or Host alias from OpenSSH config"),
    path: z.string().describe("Path to the file to read (local or native remote path)"),
    offset: z.coerce.number().optional().describe("Line number to start reading from (1-indexed)"),
    limit: z.coerce.number().optional().describe("Maximum number of lines to read"),
  },
  (ctx, a) => T.toolRead(ctx, a),
  {
    text: z.string().optional(),
    mimeType: z.string().optional(),
  },
);

register(
  "write",
  desc0.write,
  {
    target: z.string().optional().describe("Optional SSH target or Host alias from OpenSSH config"),
    path: z.string().describe("Path to the file to write (local or native remote path)"),
    content: z.string().describe("Content to write to the file"),
  },
  (ctx, a) => T.toolWrite(ctx, a),
  {
    result: z.string(),
  },
);

register(
  "edit",
  desc0.edit,
  {
    target: z.string().optional().describe("Optional SSH target or Host alias from OpenSSH config"),
    path: z.string().describe("Path to the file to edit (local or native remote path)"),
    edits: z
      .array(
        z.object({
          oldText: z
            .string()
            .describe(
              "Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
            ),
          newText: z.string().describe("Replacement text for this targeted edit."),
        }),
      )
      .describe(
        "One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
      ),
  },
  (ctx, a) => T.toolEdit(ctx, a),
  {
    result: z.string(),
  },
);

register(
  "bash",
  desc0.bash,
  {
    target: z.string().optional().describe("Optional SSH target or Host alias from OpenSSH config"),
    command: z.string().describe("Shell command to execute"),
    cwd: z.string().optional().describe("Working directory for this call; local without target, remote with target"),
    mode: z.enum(["foreground", "background"]).optional().describe("Execution mode; defaults to foreground"),
    timeout: z.coerce.number().optional().describe("Timeout in seconds. Foreground uses the configured default when omitted; background has no timeout when omitted."),
  },
  (ctx, a) => a.mode === "background" ? J.startJob(ctx, a) : T.toolBash(ctx, a),
  {
    output: z.string().optional(),
    jobId: z.string().optional(),
    logPath: z.string().optional(),
  },
);

register(
  "job_status",
  desc0.job_status,
  {
    jobId: z.string().optional().describe("Job id returned by bash mode=background; omit to list all jobs"),
  },
  (ctx, a) => J.jobStatus(ctx, a),
  {
    jobs: z.array(z.object({
      jobId: z.string(),
      status: z.enum(["running", "exited", "failed"]),
      target: z.string().optional(),
      durationMs: z.number().int().nonnegative(),
      timeoutSeconds: z.number().int().positive().optional(),
      timedOut: z.literal(true).optional(),
    })).optional(),
    job: z.object({
      status: z.enum(["running", "exited", "failed"]),
      target: z.string().optional(),
      cwd: z.string(),
      durationMs: z.number().int().nonnegative(),
      timeoutSeconds: z.number().int().positive().optional(),
      timedOut: z.literal(true).optional(),
      exitCode: z.number().int().optional(),
      signal: z.string().optional(),
      outputBytes: z.number().int().nonnegative(),
      logPath: z.string(),
      logCapped: z.literal(true).optional(),
      logFailed: z.literal(true).optional(),
      error: z.string().optional(),
      tail: z.string(),
    }).optional(),
  },
);

register(
  "job_send",
  desc0.job_send,
  {
    jobId: z.string().describe("Job id returned by bash mode=background"),
    data: z.string().optional().describe("Text to write to the job stdin; include a newline when the program expects Enter. Mutually exclusive with signal."),
    signal: z.string().optional().describe("Signal to send to the job, for example SIGINT or SIGTERM. Remote Windows jobs support SIGINT/SIGTERM/SIGKILL as process-tree termination requests. Mutually exclusive with data."),
  },
  (ctx, a) => J.jobSend(ctx, a),
  {
    result: z.string(),
  },
);

// ---------------------------------------------------------------------------
// Hot reload: config change → refresh tool descriptions → broadcast tools/list_changed
// ---------------------------------------------------------------------------
cfgStore.onChange(async (next, prev) => {
  if (next.defaultCwd !== prev.defaultCwd) {
    console.error(`[code-mcp] defaultCwd changed: ${prev.defaultCwd} → ${next.defaultCwd}`);
  }
  const d = buildDescriptions(next);
  for (const [name, description] of Object.entries(d)) registered[name]?.update({ description });
  try {
    await server.sendToolListChanged();
    console.error("[code-mcp] tool descriptions updated; broadcast tools/list_changed");
  } catch (e) {
    console.error("[code-mcp] failed to broadcast tools/list_changed:", (e as Error).message);
  }
});

// Force a reload as a fallback beyond mtime/size detection.
process.on("SIGHUP", () => {
  logEvent("signal", { signal: "SIGHUP", action: "config_reload" });
  void cfgStore.reload().catch((error) => logEvent("config_reload_error", { error: errorText(error) }));
});

await server.connect(new StdioServerTransport());
logEvent("ready", {
  version: VERSION,
  defaultCwd: cfg0.defaultCwd,
  tools: Object.keys(registered),
  truncate: `${cfg0.limits.maxLines} lines/${formatSize(cfg0.limits.maxBytes)}`,
  audit: cfg0.auditFile,
});
