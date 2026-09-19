# code-mcp

A small stdio MCP server that exposes local coding operations directly to a remote ChatGPT connection.

```text
ChatGPT -> Secure MCP Tunnel -> tunnel-client -> stdio -> code-mcp
                                                   |
                                                   +-> read / write / edit / bash / jobs
```

There is no intermediate coding agent or second model. ChatGPT calls the MCP tools directly.

> [!WARNING]
> **code-mcp has no sandbox.** The tools can read, modify, and execute anything available to the local OS user that runs the server. Do not expose this server to untrusted clients.

## Features

- Pi-style `read`, `write`, `edit`, and `bash` tools
- Three minimal background-job tools for long-running commands
- Stateless working-directory behavior
- Config hot reload without restarting the MCP process
- Pi-compatible edit semantics, including fuzzy matching
- Bounded tool output with spill files for large command output
- Image reads for JPG, PNG, GIF, WebP, and BMP
- Append-only audit metadata without copying source code or command payloads
- Filesystem and subprocess operations are asynchronous, except for the small lifecycle logger, which uses a synchronous stderr write so exit diagnostics are not left in an asynchronous buffer.

## Requirements

- Linux or another POSIX-like environment is recommended
- [Bun](https://bun.sh/)
- Git, for the E2E test suite
- Optional: OpenAI `tunnel-client` when connecting a local server through Secure MCP Tunnel

## Install

```bash
git clone <your-repository-url>
cd code-mcp
bun install
```

## Quick start

Create `~/.config/code-mcp/config.json`:

```jsonc
{
  // Working directory for bash and the base for relative read/write/edit paths.
  // This is NOT a sandbox boundary.
  "defaultCwd": "~/projects/my-project",

  "limits": {
    "maxLines": 2000,
    "maxBytes": 51200,
    "maxWriteBytes": 1048576,
    "maxImageBytes": 5242880,
    "defaultBashTimeoutSeconds": 100,
    "maxBashTimeoutSeconds": 110
  }
}
```

Then start the stdio MCP server:

```bash
bun run start
```

The server writes MCP protocol traffic to stdout and operational logs to stderr.

## Tool surface

| Tool | Parameters | Purpose |
| --- | --- | --- |
| `read` | `path`, `offset`, `limit` | Read text with bounded output; supported images are returned as attachments |
| `write` | `path`, `content` | Create or fully overwrite a file and create parent directories |
| `edit` | `path`, `edits[]` | Apply exact text replacements against the original file |
| `bash` | `command`, `timeout` | Run a command in `defaultCwd` and merge stdout/stderr |
| `job_start` | `command`, `cwd` | Start a long-running command and return immediately |
| `job_status` | `jobId` (optional) | Inspect one job or list all jobs |
| `job_send` | `jobId`, `data` or `signal` | Write to stdin or send one Unix signal |

There is intentionally no separate `job_kill` tool. Use `job_send` with a signal such as `SIGINT` or `SIGTERM`.

Job IDs are short 8-character random identifiers. Jobs use ordinary pipes rather than a PTY.

## Working-directory semantics

`defaultCwd` is the only base directory for relative paths:

- Every `bash` call starts in the latest configured `defaultCwd`.
- Relative `read`, `write`, and `edit` paths resolve against `defaultCwd`.
- A one-off directory change should happen inside the command, for example `cd /path && ...`.
- Absolute file paths are used as-is.
- There is no process-level `cd` state shared across calls or conversations.
- If `defaultCwd` does not exist, `bash` and relative file operations fail clearly, while absolute `read`, `write`, and `edit` paths remain usable.

## Edit semantics

The edit implementation is intentionally strict:

- Every `edits[].oldText` is matched against the **original file**, not the result of a previous replacement.
- If exact matching fails, matching falls back to a fuzzy shadow using NFKC normalization, per-line trailing-whitespace trimming, and smart quote/dash/space normalization.
- If any edit requires fuzzy matching, all edits are checked in the same normalized shadow space.
- Fuzzy matching is used only for locating the target. Replacements are mapped back to the original text so unrelated whitespace and Unicode punctuation are preserved.
- `oldText` must be unique.
- Empty, duplicated, overlapping, nested, or no-op edits are rejected.
- A multi-edit batch is atomic: any failure means nothing is written.
- Original CRLF line endings and BOMs are preserved.

Several error messages are kept compatible with pi, for example:

```text
Could not find the exact text in <path>. The old text must match exactly including all whitespace and newlines.
Found 2 occurrences of edits[1] in <path>. Each oldText must be unique. Please provide more context to make it unique.
oldText must not be empty in <path>.
```

## Long-running jobs

Use `bash` for normal commands that complete within the configured timeout.

Use `job_start` for long builds, tests, servers, or other commands that should not keep one MCP request open:

```text
job_start -> returns job id, pid, cwd, and log path
job_status -> returns state and the latest output tail
job_send -> writes stdin or sends a signal
```

Job state is kept in the current `code-mcp` process. Restarting the process terminates running jobs and clears completed-job state.

## Configuration hot reload

The server checks the config file's mtime and size on every tool call.

If the file changes, the server reloads it without restarting the tunnel or MCP process. If the new JSON is invalid, the last valid configuration stays active.

To force a reload even when mtime and size are unchanged:

```bash
kill -HUP <code-mcp-pid>
```

When configuration changes, dynamic tool descriptions are updated and `notifications/tools/list_changed` is broadcast.

MCP instructions are different: they are sent once during `initialize`, so they intentionally avoid embedding a fixed absolute workspace path.

## Limits

Default values:

| Setting | Default | Notes |
| --- | ---: | --- |
| `maxLines` | 2000 | Maximum displayed text lines |
| `maxBytes` | 51200 | 50KB display limit |
| `maxWriteBytes` | 1048576 | Maximum write/edit result size |
| `maxImageBytes` | 5242880 | Maximum image read size |
| `defaultBashTimeoutSeconds` | 100 | Used when `bash.timeout` is omitted |
| `maxBashTimeoutSeconds` | 110 | Hard upper bound for `bash` |

Additional hard-coded safety-of-operation limits:

- Whole-file text reads are limited to 8MB.
- Full `bash` spill logs are capped at 100MB.
- Individual job logs are capped at 16MB.
- Even after a spill/log cap is reached, the server continues consuming output and keeps the true output tail.

## Runtime files

### Lifecycle diagnostics (stderr)

Startup, shutdown, and unexpected failures produce single-line JSON records prefixed with `[code-mcp]`. Each record includes a UTC timestamp (`ts`), process ID (`pid`), and `event`. There is no logging dependency, separate log file, or periodic heartbeat.

The main events are:

- `starting` / `ready`: version, Bun version and parent PID at startup, then the active working directory and audit path.
- `signal` / `shutdown`: SIGHUP reloads or termination reasons such as SIGTERM and SIGINT.
- `stdin_end` / `stdin_close` / `transport_closed`: distinguish input EOF from an MCP transport closing.
- `mcp_error` / `stdio_error` / `tool_error` / `fatal`: error messages and stacks for protocol, pipe, internal tool, and unhandled failures.
- `exit`: final exit code, reason, and uptime in milliseconds.

For example, a SIGTERM shutdown ends with records like these:

```text
[code-mcp] {"ts":"2026-09-19T00:00:00.000Z","pid":1234,"event":"shutdown","reason":"SIGTERM","code":0}
[code-mcp] {"ts":"2026-09-19T00:00:00.001Z","pid":1234,"event":"exit","code":0,"reason":"SIGTERM","uptimeMs":120000}
```

SIGINT/SIGTERM retain their normal exit code of `0`. Uncaught exceptions, unhandled promise rejections, and stdout pipe errors are logged and terminate with code `1`; the server does not continue after these failures. Recoverable protocol errors are logged without forcing a restart.

Diagnostics do not deliberately duplicate tool arguments or results. Error messages/stacks can still contain paths or upstream details, so keep stderr logs private. Logging is best-effort: SIGKILL, power loss, and native runtime crashes may leave no final record; check supervisor/kernel logs in those cases.

Your launcher or service manager captures stderr. After changing source files, restart that service to load the new code; configuration hot reload does not reload TypeScript modules.

### Audit log

Default location:

```text
~/.local/state/code-mcp/audit.ndjson
```

Each tool call appends one NDJSON record containing metadata such as:

- tool name and server PID (for correlation with lifecycle diagnostics)
- path/cwd metadata
- byte counts
- short SHA-256 content/command hashes
- duration
- error status
- result types and text byte counts

The audit layer does **not** copy `write`, `edit`, or `bash` payload bodies, and does not copy `read` result contents.

The audit directory is forced to mode `0700`; the file is forced to `0600`.

The audit file is append-only and is not rotated automatically. Configure `logrotate` or another retention mechanism for long-running deployments.

### Temporary command output

By default, bash spill files and job logs are stored under:

```text
$XDG_RUNTIME_DIR/code-mcp/
```

On many Linux systems, `XDG_RUNTIME_DIR` is backed by tmpfs. If it is unavailable, code-mcp falls back to the OS temporary directory.

Override locations with:

- `CODE_MCP_OUTPUT_DIR`
- `CODE_MCP_JOB_DIR`
- `CODE_MCP_AUDIT`
- `CODE_MCP_CONFIG`
- `CODE_MCP_DEFAULT_CWD`

## Security model

There is deliberately no filesystem sandbox or command blocklist.

The effective boundary is the local OS user running `code-mcp`.

That means:

- `read` can read any file that user can read.
- `write` and `edit` can modify any file that user can modify.
- `bash` can execute any command that user can execute.
- `defaultCwd` is a convenience and path-resolution base, not a security boundary.

Run this server only under an account whose permissions match the trust level you want the MCP client to have.

For stronger isolation, use an OS/container boundary or add explicit path and command restrictions before exposing the server.

## OpenAI Secure MCP Tunnel

ChatGPT cannot directly connect to a local stdio MCP process. For a local or private server, OpenAI Secure MCP Tunnel can provide the remote connection without exposing a public inbound endpoint.

A minimal stdio tunnel invocation looks like this:

```bash
tunnel-client run \
  --control-plane.tunnel-id "tunnel_xxxxxxxx" \
  --control-plane.api-key "file:$HOME/.config/tunnel-client/control-plane-api-key" \
  --mcp.command "bun run /absolute/path/to/code-mcp/src/index.ts"
```

Optional health endpoints can be added with your `tunnel-client` version's health flags.

Then configure the corresponding custom MCP app/connection in ChatGPT to use the same Secure MCP Tunnel ID.

Tunnel availability and custom MCP permissions depend on your ChatGPT plan and workspace configuration. See [OpenAI's current MCP documentation](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt) before deployment.

## Tests

The E2E suite uses the real MCP protocol over stdio and does not call a model.

```bash
bun run typecheck
bun run test
```

Or run the suites separately:

```bash
bun run tests/mcp-e2e-test.ts
bun run tests/lifecycle-test.ts
```

The suite covers:

- tool schemas and descriptions
- stateless cwd behavior
- text and image reads
- read truncation and continuation
- exact and fuzzy edits
- overlap/duplicate/no-op edit rejection
- CRLF and BOM preservation
- bash exit codes, stderr merging, timeout, and process-tree termination
- large-output spill behavior
- background jobs, stdin, signals, and log caps
- access outside `defaultCwd`
- configuration loading and hot reload
- SIGHUP reload
- path expansion
- audit metadata and permissions
- lifecycle diagnostics in isolated child processes: SIGINT/SIGTERM, stdin EOF, SIGHUP, protocol errors, stdout EPIPE, uncaught exceptions, and unhandled rejections

## Project layout

| Path | Purpose |
| --- | --- |
| `src/index.ts` | MCP server, tool registration, config hot reload, audit wrapper, lifecycle diagnostics |
| `src/tools.ts` | `read`, `write`, `edit`, and `bash` |
| `src/jobs.ts` | Background job lifecycle and I/O |
| `src/edit-diff.ts` | Exact/fuzzy edit semantics |
| `src/truncate.ts` | Head/tail truncation |
| `src/text.ts` | BOM and line-ending helpers |
| `src/config.ts` | Config loading, clamping, path expansion, hot reload |
| `src/audit.ts` | Append-only redacted audit metadata |
| `tests/mcp-e2e-test.ts` | Real-protocol E2E and regression suite |
| `tests/lifecycle-test.ts` | Isolated process/stdio failure diagnostics regression suite |

## Design notes

- File and subprocess operations are asynchronous, except for the small lifecycle logger: it writes synchronously to stderr so exit diagnostics are not left in an asynchronous buffer.
- Config reloads are deduplicated when multiple calls arrive concurrently.
- Bash output byte counts are accumulated per chunk rather than repeatedly recalculating an ever-growing string.
- Bash timeout terminates the whole POSIX process group: `SIGTERM` first, then `SIGKILL` after 3 seconds if required.
- Output truncation is based on the true total byte/line count, not on an already-truncated tail buffer.

## Known differences from pi

- `bash` has a default timeout and a hard timeout ceiling. This prevents a hung remote command from holding an MCP request indefinitely.
- Fuzzy edit normalization is used only for matching. The final replacement is applied back to the original text range instead of rewriting the normalized shadow.

## Known limitations

- Job state is in-memory and does not survive a server restart.
- Running jobs are terminated when `code-mcp` shuts down.
- Audit logs are not rotated automatically.
- Bash and job spill data can still consume substantial RAM or temporary storage under heavy concurrent output, despite per-task caps.

## Version

Current server version: `0.1.0`.
