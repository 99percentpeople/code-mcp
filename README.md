# code-mcp

An MCP server for local and SSH-targeted coding operations, usable over stdio or via a shared OAuth HTTPS endpoint.

```text
ChatGPT / Gemini -> HTTPS + Auth0 -> private host bridge -> stdio code-mcp
Local MCP clients --------------------------------------> stdio code-mcp
```

The clients call the same tool implementation directly; there is no intermediate coding agent.

> [!WARNING]
> **code-mcp has no sandbox.** The tools can read, modify, and execute anything available to the local OS user that runs the server. Do not expose this server to untrusted clients.

## Features

- Pi-style `read`, `write`, `edit`, and `bash` tools
- Optional `target` on all four coding tools for Unix or Windows hosts over SSH
- Reuses normal OpenSSH aliases/configuration and keeps authenticated ControlMaster sessions warm between calls
- Windows remote commands use encoded PowerShell; file payloads travel through SSH stdin/stdout instead of shell strings
- Unified `bash` foreground/background execution plus two job-control tools
- Every tool declares an MCP `outputSchema` and returns validated `structuredContent` on success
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
- System OpenSSH client (`ssh`) when using remote targets; normal `~/.ssh/config`, agent, keys, ProxyJump, and host-key settings are reused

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
  },

  // Optional. These are already the defaults.
  // Leave configFile unset to use normal ~/.ssh/config and system OpenSSH defaults.
  "ssh": {
    "idleTimeoutSeconds": 600,
    "connectTimeoutSeconds": 10,
    "maxSessions": 8
  }
}
```

Then start the stdio MCP server:

```bash
bun run start
```

The server writes MCP protocol traffic to stdout and operational logs to stderr.

## OAuth HTTPS entrypoint

The same project provides an opt-in **OAuth-protected Streamable HTTP** entrypoint (`src/http.ts`) for ChatGPT and Gemini. The base Compose file serves only the bundled synthetic `status.txt` through the original `read` tool. Local `bun run start` still starts the stdio entrypoint.

Set `MCP_HTTP_ENV_FILE` to a private environment file containing `MCP_RESOURCE_URL` (canonical public HTTPS `/mcp` URL), `MCP_ISSUER`, `MCP_JWKS_URI`, `MCP_CLIENT_ID`, `MCP_ALLOWED_SUBJECTS`, and `MCP_ALLOWED_ORIGINS` (include `https://gemini.google.com`). Do not store an OAuth client secret in this file. The configured Auth0 application must be pre-registered with Gemini's exact callback and an RS256 RFC 9068 access token for the resource with `mcp:read`.

```sh
bun test ./tests/http-test.ts
MCP_HTTP_ENV_FILE="$HOME/.config/code-mcp/http.env" docker compose -f compose.http.yaml up -d --build --wait
```

The container uses the existing `caddy_default` network. Proxy only `/mcp` and the two `/.well-known/oauth-protected-resource` paths to `code-mcp-http:8091`; the published host port binds only to `127.0.0.1`. In ChatGPT, use **Server URL + OAuth** for a custom MCP connection; in Gemini Web, use **Connected Apps → Custom apps**. Both can use the same Auth0 client if it lists each connection's exact callback URI.

### Explicit host-tool mode

> [!WARNING]
> The optional host mode is **not a sandbox**. The one allowlisted OAuth user can execute commands and access files and SSH capabilities available to the local service account. Do not use it with shared, third-party or untrusted identities. Keep the OAuth challenge and exact token checks enabled.

On the Raspberry Pi, install `ops/code-mcp-host-bridge.service` as a user service and start it. It launches a **separate instance** of the original stdio server with the same user's permissions, then listens on a mode-0600 Unix socket inside a mode-0700 directory. The Compose overlay mounts only that directory, read-only. The gateway verifies each token before proxying any MCP request and does not forward authorization or cookies. HTTP clients use the same host-bridge process and job list; separate local stdio instances do not share those jobs.

```sh
install -Dm644 ops/code-mcp-host-bridge.service "$HOME/.config/systemd/user/code-mcp-host-bridge.service"
systemctl --user daemon-reload
systemctl --user enable --now code-mcp-host-bridge.service
MCP_HTTP_ENV_FILE="$HOME/.config/code-mcp/http.env" docker compose -f compose.http.yaml -f compose.host-bridge.yaml up -d --build --wait
```

In Auth0, add the `mcp:host` permission to the existing MCP API and grant it only to the dedicated Gemini app's User-Delegated access (and to the approved user if API RBAC is enabled). Reconnect OAuth in Gemini and refresh its tool discovery. A token with only the old `mcp:read` scope still sees the read-only test fixture and cannot call the host process. To revoke host access, stop `code-mcp-host-bridge.service` (host-scope tool requests fail closed); redeploy without `-f compose.host-bridge.yaml` to return to the test file.

## Tool surface

| Tool | Parameters | Purpose |
| --- | --- | --- |
| `read` | `path`, `offset`, `limit`, `target?` | Read local or SSH-targeted text/images with bounded output |
| `write` | `path`, `content`, `target?` | Create or fully overwrite a local/remote file and create parent directories |
| `edit` | `path`, `edits[]`, `target?` | Apply exact text replacements against the original local/remote file |
| `bash` | `command`, `mode?`, `timeout?`, `target?`, `cwd?` | Run in foreground (default) or start a background job |
| `job_status` | `jobId` (optional) | Return structured JSON for one background bash job or the current job list |
| `job_send` | `jobId`, `data` or `signal` | Write to stdin or send one control signal |

There is intentionally no separate `job_kill` tool. Use `job_send` with a signal such as `SIGINT` or `SIGTERM`.

All six tools declare MCP `outputSchema`. Their result design follows what Pi Coding Agent 0.85.1 actually sends to the model: `read` exposes file text, foreground `bash` exposes command output, and mutating/control tools expose only concise success text. Pi's UI-only `details` (for example edit diffs or truncation metadata) are intentionally not mirrored into MCP structured output. Inputs such as `path`, `target`, `cwd`, `mode`, and `timeout` are not echoed back. Error results remain normal MCP errors and are not required to carry structured output.

Job IDs are short 8-character random identifiers. Jobs use ordinary pipes rather than a PTY. Start them with `bash` using `mode: "background"`. The returned job id remembers whether it is local or remote, so `job_status` and `job_send` use only `jobId`.

## SSH targets

Pass an OpenSSH destination or Host alias as `target`:

```text
bash  { target: "yzzpc", cwd: "D:\\project", command: "Get-Process kicad" }
read  { target: "yzzpc", path: "C:\\Users\\zyearz\\project\\main.py" }
write { target: "devbox", path: "/srv/app/note.txt", content: "hello\n" }
edit  { target: "devbox", path: "/srv/app/config.ts", edits: [...] }
bash  { target: "yzzpc", cwd: "D:\\project", command: "npm run dev", mode: "background" }
```

By default code-mcp does **not** pass `-F`; the system `ssh` client therefore uses its normal configuration, including `~/.ssh/config`. An alternate file may be set with `ssh.configFile`.

Each target gets one managed OpenSSH ControlMaster. Consecutive tool calls open channels over the same authenticated connection. After the final foreground call, the session remains cached for `ssh.idleTimeoutSeconds` (10 minutes by default), then code-mcp closes the master and removes its socket. When `ssh.maxSessions` is reached, the least-recently-used idle target is evicted first.

The first connection probes the remote platform. Unix hosts use Bash when available, otherwise POSIX `sh`. Windows hosts use PowerShell 7 when available, otherwise Windows PowerShell. Windows scripts are passed with `-EncodedCommand`, and remote file bytes are transferred through SSH stdin/stdout.

For foreground remote `bash`, the timeout is enforced on the remote host whenever possible so killing the local SSH channel does not leave work running. Windows runs the user command in a child PowerShell and uses `taskkill /T` on timeout. Unix uses the remote `timeout` utility when available. On Unix hosts without `timeout`, code-mcp falls back to the local SSH-channel timeout for compatibility; in that fallback mode, independently detached remote descendants cannot be guaranteed to stop. Background `bash` jobs default to unlimited runtime; when an explicit `timeout` is supplied, code-mcp sends `SIGTERM` at expiry and escalates to `SIGKILL` after 3 seconds if the job is still running.

## Working-directory semantics

`bash` accepts optional `cwd` in both foreground and background modes.

Without `target`, `bash.cwd` is local. If omitted it defaults to `defaultCwd`; a relative `cwd` resolves from `defaultCwd`.

With `target`, `bash.cwd` uses the remote platform's native syntax. If omitted it defaults to the SSH login working directory discovered on first connection; a relative remote `cwd` resolves from that directory.

`read`, `write`, and `edit` do not have a `cwd` parameter. Their local relative paths resolve from `defaultCwd`; their remote relative paths resolve from the remote login working directory. Absolute paths are used as-is.

No local or remote `cd` state is retained across calls or conversations.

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

Use foreground `bash` (the default) for normal commands that should return their output directly. Foreground mode uses `defaultBashTimeoutSeconds` when `timeout` is omitted and clamps explicit timeouts to `maxBashTimeoutSeconds`.

Use `bash` with `mode: "background"` for long builds, tests, servers, or other commands that should return immediately. Background mode has no timeout unless one is explicitly supplied:

```text
bash { command: "npm run dev", mode: "background" }
  -> returns only the generated job id and local log path
job_status -> returns MCP structuredContent plus equivalent JSON text
job_send -> writes stdin or sends a signal
```

`job_status` uses mutually exclusive optional fields. Listing jobs returns only `jobs`; querying a specific `jobId` returns only `job`, including status, timeout information, exit code/signal, output counters, log path, and tail. Fields that are not applicable are omitted rather than emitted as `null`. Its text content is the same data formatted as JSON for clients that only render text.

Structured results intentionally mirror what Pi actually sends to the model, not Pi's UI-only `details`. Text `read` returns only `text` (including any continuation/truncation notice already appended to that text); image reads return only MIME metadata while preserving the image content block. `write`, `edit`, and `job_send` return only a concise `result` string so ChatGPT still sees the model-facing success message even when the client prioritizes `structuredContent`. Foreground `bash` returns only `output`, with timeout/exit/truncation notices embedded in that output just as the model would see them in Pi. Background `bash` returns only the generated `jobId` and `logPath`. `job_status` keeps state useful for inspection but hides internal process IDs, and a single-job query does not echo its input `jobId`.

An explicit background `timeout` is measured in seconds and is not clamped by the foreground `maxBashTimeoutSeconds` setting.

Remote jobs keep one SSH channel open for stdin/stdout/stderr while using the managed ControlMaster for control operations. On Unix with Bash, code-mcp creates a dedicated remote process group so signals reach the job and its descendants while stdin remains usable. On Windows, the PowerShell job pid is tracked and termination signals are mapped to `taskkill /T /F` for the full process tree. `SIGINT`, `SIGTERM`, and `SIGKILL` are accepted for remote Windows jobs.

Job state is kept in the current `code-mcp` process. Restarting the process terminates running local and remote jobs and clears completed-job state.

## Configuration hot reload

The server checks the config file's mtime and size on every tool call.

If the file changes, the server reloads it without restarting the MCP process. If the new JSON is invalid, the last valid configuration stays active.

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
| `defaultBashTimeoutSeconds` | 100 | Used when foreground `bash.timeout` is omitted |
| `maxBashTimeoutSeconds` | 110 | Hard upper bound for foreground `bash` |
| `ssh.idleTimeoutSeconds` | 600 | Keep an unused authenticated target cached for 10 minutes |
| `ssh.connectTimeoutSeconds` | 10 | OpenSSH connection setup timeout |
| `ssh.maxSessions` | 8 | Maximum cached target sessions |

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

SSH ControlMaster sockets are kept under:

```text
$XDG_RUNTIME_DIR/code-mcp/ssh/
```

and are removed when their session expires or code-mcp shuts down.

Override locations with:

- `CODE_MCP_OUTPUT_DIR`
- `CODE_MCP_JOB_DIR`
- `CODE_MCP_SSH_DIR`
- `CODE_MCP_AUDIT`
- `CODE_MCP_CONFIG`
- `CODE_MCP_DEFAULT_CWD`

## Security model

There is deliberately no filesystem sandbox or command blocklist.

The effective boundary is the local OS user running `code-mcp` plus whatever SSH identities/configuration that account can use.

That means:

- local tools can access anything available to the code-mcp OS user;
- a `target` can access anything available to the corresponding remote SSH account;
- `~/.ssh/config`, agent identities, ProxyJump rules, and key files can expand the set of reachable machines.
- `defaultCwd` is a convenience and path-resolution base, not a security boundary.

Run this server only under an account whose permissions match the trust level you want the MCP client to have.

For stronger isolation, use an OS/container boundary or add explicit path and command restrictions before exposing the server.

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
| `src/ssh/transport.ts` | Managed OpenSSH ControlMaster transport |
| `src/ssh/session-manager.ts` | Per-target cache, idle timeout, and session eviction |
| `src/ssh/adapter.ts` | Unix/Windows path, file-transfer, shell, and PowerShell adaptation |
| `src/audit.ts` | Append-only redacted audit metadata |
| `tests/mcp-e2e-test.ts` | Real-protocol E2E and regression suite |
| `tests/lifecycle-test.ts` | Isolated process/stdio failure diagnostics regression suite |

## Design notes

- File and subprocess operations are asynchronous, except for the small lifecycle logger: it writes synchronously to stderr so exit diagnostics are not left in an asynchronous buffer.
- Config reloads are deduplicated when multiple calls arrive concurrently.
- Bash output byte counts are accumulated per chunk rather than repeatedly recalculating an ever-growing string.
- Local Bash timeout terminates the whole POSIX process group: `SIGTERM` first, then `SIGKILL` after 3 seconds if required.
- SSH commands are launched as direct argv-based `ssh` processes; code-mcp never wraps them inside `bash -c "ssh ..."`.
- Output truncation is based on the true total byte/line count, not on an already-truncated tail buffer.

## Known differences from pi

- `bash` has a default timeout and a hard timeout ceiling. This prevents a hung remote command from holding an MCP request indefinitely.
- Fuzzy edit normalization is used only for matching. The final replacement is applied back to the original text range instead of rewriting the normalized shadow.

## Known limitations

- Job state is in-memory and does not survive a server restart.
- Remote job state is still in-memory; reconnecting to an already-running job after a code-mcp process restart is not supported.
- Unix remote jobs fall back to signaling only the tracked shell pid when Bash is unavailable; full descendant process-group signaling therefore depends on Bash being available.
- Running jobs are terminated when `code-mcp` shuts down.
- Audit logs are not rotated automatically.
- Bash and job spill data can still consume substantial RAM or temporary storage under heavy concurrent output, despite per-task caps.

## Version

Current server version: `0.1.0`.
