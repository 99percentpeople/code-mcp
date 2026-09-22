/**
 * Configuration loading and hot reload, implemented entirely with async APIs.
 *
 * Numeric values are clamped so a bad configuration cannot produce unbounded tool behavior.
 * Defaults match pi: 2000 lines / 50KB (truncate.ts DEFAULT_MAX_LINES / DEFAULT_MAX_BYTES).
 */
import { readFile, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const HOME = homedir();
export const CONFIG_PATH = process.env.CODE_MCP_CONFIG ?? `${HOME}/.config/code-mcp/config.json`;
export const AUDIT_PATH = process.env.CODE_MCP_AUDIT ?? `${HOME}/.local/state/code-mcp/audit.ndjson`;

/** Prefer a user-private tmpfs for transient runtime data (typically /run/user/<uid> on Linux). */
export const RUNTIME_DIR = process.env.XDG_RUNTIME_DIR ?? join(tmpdir(), `code-mcp-${process.getuid?.() ?? "user"}`);
export const OUTPUT_DIR = process.env.CODE_MCP_OUTPUT_DIR ?? join(RUNTIME_DIR, "code-mcp", "output");
export const JOB_DIR = process.env.CODE_MCP_JOB_DIR ?? join(RUNTIME_DIR, "code-mcp", "jobs");
export const SSH_DIR = process.env.CODE_MCP_SSH_DIR ?? join(RUNTIME_DIR, "code-mcp", "ssh");

export interface SshConfig {
  /** Seconds to retain an authenticated SSH ControlMaster after the last foreground call. */
  idleTimeoutSeconds: number;
  /** Connection setup timeout passed to the system OpenSSH client. */
  connectTimeoutSeconds: number;
  /** Maximum number of cached SSH targets. Idle sessions are evicted first. */
  maxSessions: number;
  /** Optional alternate OpenSSH config. Undefined intentionally uses ~/.ssh/config and system defaults. */
  configFile?: string;
}

export interface Config {
  /**
   * Default directory for bash and the resolution base for relative read/write/edit paths.
   * Every tool call reads the latest configuration; cwd state is not preserved across calls.
   */
  defaultCwd: string;
  limits: {
    maxLines: number;
    maxBytes: number;
    maxWriteBytes: number;
    maxImageBytes: number;
    defaultBashTimeoutSeconds: number;
    /** Hard bash timeout. Commands are terminated after this limit even when the model omits timeout. */
    maxBashTimeoutSeconds: number;
  };
  ssh: SshConfig;
  auditFile: string;
}

/**
 * Expand path forms such as `~/x`, bare `~`, `$HOME/x`, and `${HOME}/x`.
 * Without this step, `resolve("~/project")` would treat `~` as a literal directory name,
 * and bash could fail with a misleading `posix_spawn 'bash' ENOENT` error when the cwd does not exist.
 */
export function expandPath(p: string): string {
  const t = p.trim();
  if (t === "~") return HOME;
  if (t.startsWith("~/")) return join(HOME, t.slice(2));
  if (t === "$HOME" || t === "${HOME}") return HOME;
  if (t.startsWith("$HOME/") || t.startsWith("${HOME}/")) return join(HOME, t.replace(/^\$\{?HOME\}?\//, ""));
  return t;
}

/** Read raw JSON. A missing file yields an empty object; malformed JSON throws in strict mode. */
async function readRawConfig(path: string, strict: boolean): Promise<any> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") return {};
    const msg = `Failed to read config ${path}: ${e?.message}`;
    if (strict) throw new Error(msg);
    console.error("[code-mcp] " + msg);
    return {};
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    const msg = `Config ${path} is not valid JSON: ${(e as Error).message}`;
    if (strict) throw new Error(msg);
    console.error("[code-mcp] " + msg);
    return {};
  }
}

export async function loadConfig(opts: { strict?: boolean; path?: string } = {}): Promise<Config> {
  const strict = opts.strict !== false;
  const path = opts.path ?? CONFIG_PATH;
  const raw = await readRawConfig(path, strict);
  const l = raw?.limits ?? {};
  const s = raw?.ssh ?? {};
  const n = (v: unknown, d: number, min: number, max: number) => {
    const x = Number(v);
    return Number.isFinite(x) ? Math.min(Math.max(Math.trunc(x), min), max) : d;
  };
  const maxBashTimeoutSeconds = n(l.maxBashTimeoutSeconds, 110, 1, 3600);

  return {
    defaultCwd: resolve(
      expandPath(
        String(
          raw?.defaultCwd ??
            raw?.workspace ?? // Legacy field name, still accepted for compatibility.
            process.env.CODE_MCP_DEFAULT_CWD ??
            process.env.CODE_MCP_WORKSPACE ??
            process.cwd(),
        ),
      ),
    ),
    limits: {
      maxLines: n(l.maxLines, 2000, 1, 50000),
      maxBytes: n(l.maxBytes, 50 * 1024, 1024, 4 * 1024 * 1024),
      maxWriteBytes: n(l.maxWriteBytes, 1024 * 1024, 1024, 33_554_432),
      maxImageBytes: n(l.maxImageBytes, 5 * 1024 * 1024, 1024, 32 * 1024 * 1024),
      // The default timeout must never exceed the hard limit, even when configuration values conflict.
      defaultBashTimeoutSeconds: n(l.defaultBashTimeoutSeconds, Math.min(100, maxBashTimeoutSeconds), 1, maxBashTimeoutSeconds),
      maxBashTimeoutSeconds,
    },
    ssh: {
      idleTimeoutSeconds: n(s.idleTimeoutSeconds, 600, 1, 86_400),
      connectTimeoutSeconds: n(s.connectTimeoutSeconds, 10, 1, 600),
      maxSessions: n(s.maxSessions, 8, 1, 64),
      ...(typeof s.configFile === "string" && s.configFile.trim()
        ? { configFile: resolve(expandPath(s.configFile)) }
        : {}),
    },
    auditFile: String(raw?.auditFile ?? AUDIT_PATH),
  };
}

export interface ConfigStore {
  /** Get the current config. Reload when mtime/size changes; keep the last valid config if reload fails. */
  get(): Promise<Config>;
  /** Force a reload, ignoring the mtime check. */
  reload(): Promise<Config>;
  onChange(cb: (next: Config, prev: Config) => void | Promise<void>): void;
}

type Listener = (next: Config, prev: Config) => void | Promise<void>;

async function stampOf(path: string): Promise<string> {
  try {
    const s = await stat(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "missing";
  }
}

async function isDirectory(path: string): Promise<boolean> {
  const s = await stat(path).catch(() => null);
  return s?.isDirectory() === true;
}

/**
 * Configuration store with mtime/size detection for runtime hot reloads.
 *
 * Concurrent-safe: when a reload is already in progress, later callers reuse the same Promise
 * instead of parsing the configuration repeatedly.
 */
export function createConfigStore(path = CONFIG_PATH): ConfigStore {
  let cached: Config | null = null;
  let stamp: string | null = null;
  let inflight: Promise<Config> | null = null;
  const listeners: Listener[] = [];

  function notify(next: Config, prev: Config) {
    for (const cb of listeners) {
      try {
        const r = cb(next, prev);
        if (r && typeof (r as Promise<void>).then === "function") {
          void (r as Promise<void>).catch((e) => console.error("[code-mcp] onChange callback failed:", e));
        }
      } catch (e) {
        console.error("[code-mcp] onChange callback failed:", e);
      }
    }
  }

  async function applyAndLog(next: Config): Promise<Config> {
    const prev = cached;
    cached = next;

    if (prev) {
      console.error(
        `[code-mcp] config hot-reloaded | defaultCwd: ${prev.defaultCwd} → ${next.defaultCwd} | ` +
          `truncate: ${next.limits.maxLines} lines/${next.limits.maxBytes}B`,
      );
      // A missing default directory is the most common configuration mistake, so report it prominently.
      if (!(await isDirectory(next.defaultCwd))) {
        console.error(`[code-mcp] warning: reloaded defaultCwd does not exist: ${next.defaultCwd}; bash and relative-path tools will fail until config.json is fixed`);
      }
      notify(next, prev);
    }
    return next;
  }

  async function refresh(force: boolean): Promise<Config> {
    if (inflight) return inflight; // Deduplicate concurrent reloads.

    const now = await stampOf(path);
    if (!force && cached && now === stamp) return cached;
    // Record the stamp first so malformed config does not get reparsed and logged on every tool call.
    stamp = now;

    inflight = (async () => {
      try {
        return await applyAndLog(await loadConfig({ strict: true, path }));
      } catch (e) {
        console.error(`[code-mcp] config hot reload failed; continuing with the last valid config: ${(e as Error).message}`);
        if (cached) return cached;
        // If the initial load fails, fall back to defaults so the server can still start.
        return applyAndLog(await loadConfig({ strict: false, path }));
      }
    })();

    try {
      return await inflight;
    } finally {
      inflight = null;
    }
  }

  return {
    get: () => refresh(false),
    reload: () => refresh(true),
    onChange(cb) {
      listeners.push(cb);
    },
  };
}
