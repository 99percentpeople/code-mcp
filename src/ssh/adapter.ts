import { gzipSync } from "node:zlib";
import { posix, win32 } from "node:path";
import type { OpenSshClient, SshRunOptions, SshRunResult } from "./transport.ts";

export type RemotePlatform = "unix" | "windows";
export type RemoteShell = "bash" | "sh" | "pwsh" | "powershell";

export interface RemoteWorkspace {
  platform: RemotePlatform;
  shell: RemoteShell;
  home: string;
  cwd: string;
}

export interface RemoteStat {
  exists: boolean;
  isDirectory: boolean;
  size: number;
}

export interface ResolvedRemotePath {
  native: string;
  display: string;
}

export interface RemoteAdapter {
  readonly client: OpenSshClient;
  readonly workspace: RemoteWorkspace;
  /** Whether timeout is enforced on the remote host rather than only by closing the local SSH channel. */
  readonly supportsRemoteTimeout: boolean;
  resolvePath(path: string): ResolvedRemotePath;
  stat(path: string): Promise<RemoteStat>;
  readFile(path: string, maxBytes: number): Promise<Buffer>;
  writeFile(path: string, content: string | Buffer): Promise<void>;
  buildShellCommand(command: string, cwd?: string, timeoutSeconds?: number): string;
  runShell(command: string, cwd: string | undefined, options: SshRunOptions): Promise<SshRunResult>;
  /** Build a long-running job command that emits `${marker}\\t<pid>` on stderr before user code runs. */
  buildJobCommand(command: string, cwd: string | undefined, marker: string): string;
  /** Send a control signal to the remote job/process tree. */
  sendJobSignal(pid: number, signal: NodeJS.Signals): Promise<void>;
}

function displayPath(native: string, cwd: string, api: typeof posix | typeof win32): string {
  const relative = api.relative(cwd, native);
  if (relative === "") return ".";
  if (!relative.startsWith("..") && !api.isAbsolute(relative)) return relative.replace(/\\/g, "/");
  return native;
}

function shellQuote(value: string): string {
  if (value.includes("\0")) throw new Error("Shell value contains a NUL byte");
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function normalizeUnixPath(value: string, home: string, cwd: string): string {
  let expanded = value;
  if (expanded === "~") expanded = home;
  else if (expanded.startsWith("~/")) expanded = posix.join(home, expanded.slice(2));
  else if (expanded.startsWith("~")) throw new Error(`Remote ~user paths are not supported: ${value}`);
  return posix.isAbsolute(expanded) ? posix.normalize(expanded) : posix.resolve(cwd, expanded);
}

function isWindowsAbsolute(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value);
}

function normalizeWindowsPath(value: string, home: string, cwd: string): string {
  let expanded = value;
  if (expanded === "~") expanded = home;
  else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = win32.resolve(home, expanded.slice(2));
  } else if (expanded.startsWith("~")) {
    throw new Error(`Remote ~user paths are not supported: ${value}`);
  }
  if (/^[A-Za-z]:[^\\/]/.test(expanded)) {
    throw new Error(`Drive-relative Windows paths are not supported: ${value}`);
  }
  return win32.normalize(isWindowsAbsolute(expanded) ? expanded : win32.resolve(cwd, expanded));
}

function utf8Expression(value: string): string {
  const encoded = Buffer.from(value, "utf8").toString("base64");
  return `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`;
}

function powerShellSingleQuoted(value: string): string {
  if (value.includes("\0")) throw new Error("PowerShell value contains a NUL byte");
  return `'${value.replace(/'/g, "''")}'`;
}

export function encodePowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function encodePowerShellPayload(script: string): string {
  let encoded = encodePowerShell(script);
  if (encoded.length > 6_000) {
    const compressed = gzipSync(Buffer.from(script, "utf8")).toString("base64");
    const loader = `
$data = [Convert]::FromBase64String('${compressed}')
$inputStream = New-Object IO.MemoryStream(,$data)
$gzip = New-Object IO.Compression.GzipStream($inputStream, [IO.Compression.CompressionMode]::Decompress)
$reader = New-Object IO.StreamReader($gzip, [Text.Encoding]::UTF8)
try { $source = $reader.ReadToEnd() } finally { $reader.Dispose(); $gzip.Dispose(); $inputStream.Dispose() }
& ([ScriptBlock]::Create($source))
`;
    encoded = encodePowerShell(loader);
  }
  if (encoded.length > 7_500) {
    throw new Error("PowerShell command exceeds the Windows command-line limit");
  }
  return encoded;
}

export function buildPowerShellInvocation(shell: "pwsh" | "powershell", script: string): string {
  const executable = shell === "pwsh" ? "pwsh.exe" : "powershell.exe";
  const encoded = encodePowerShellPayload(script);
  return `${executable} -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

function wrapPowerShell(body: string): string {
  return `
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
[Console]::InputEncoding = New-Object Text.UTF8Encoding($false)
$ProgressPreference = 'SilentlyContinue'
if (Get-Variable -Name PSStyle -ErrorAction SilentlyContinue) { $PSStyle.OutputRendering = 'PlainText' }
${body}
`;
}

function parseStat(text: string): RemoteStat {
  const [kind, rawSize] = text.trim().split("\t", 2);
  if (kind === "M") return { exists: false, isDirectory: false, size: 0 };
  if (kind !== "F" && kind !== "D") throw new Error(`Invalid remote stat response: ${JSON.stringify(text)}`);
  const size = Number(rawSize ?? "0");
  if (!Number.isFinite(size) || size < 0) throw new Error(`Invalid remote file size: ${rawSize}`);
  return { exists: true, isDirectory: kind === "D", size };
}

class UnixAdapter implements RemoteAdapter {
  readonly workspace: RemoteWorkspace;

  constructor(
    readonly client: OpenSshClient,
    home: string,
    cwd: string,
    shell: "bash" | "sh",
    readonly supportsRemoteTimeout: boolean,
  ) {
    this.workspace = { platform: "unix", shell, home, cwd };
  }

  resolvePath(path: string): ResolvedRemotePath {
    const native = normalizeUnixPath(path, this.workspace.home, this.workspace.cwd);
    return { native, display: displayPath(native, this.workspace.cwd, posix) };
  }

  async stat(path: string): Promise<RemoteStat> {
    const { native } = this.resolvePath(path);
    const q = shellQuote(native);
    const result = await this.client.runChecked(
      `if [ -d ${q} ]; then printf 'D\\t0'; elif [ -f ${q} ]; then n=$(wc -c < ${q}); printf 'F\\t%s' "$n"; else printf 'M\\t0'; fi`,
      { timeoutSeconds: 15, maxOutputBytes: 4096 },
    );
    return parseStat(result.stdout.toString("utf8"));
  }

  async readFile(path: string, maxBytes: number): Promise<Buffer> {
    const { native } = this.resolvePath(path);
    return (await this.client.runChecked(`cat -- ${shellQuote(native)}`, {
      timeoutSeconds: 120,
      maxOutputBytes: maxBytes,
    })).stdout;
  }

  async writeFile(path: string, content: string | Buffer): Promise<void> {
    const { native } = this.resolvePath(path);
    const parent = posix.dirname(native);
    await this.client.runChecked(
      `mkdir -p -- ${shellQuote(parent)} && cat > ${shellQuote(native)}`,
      { input: content, timeoutSeconds: 120, maxOutputBytes: 64 * 1024 },
    );
  }

  buildShellCommand(command: string, cwd?: string, timeoutSeconds?: number): string {
    const nativeCwd = cwd
      ? normalizeUnixPath(cwd, this.workspace.home, this.workspace.cwd)
      : this.workspace.cwd;
    const shell = this.workspace.shell;
    const invocation = `${shell} -c ${shellQuote(command)}`;
    if (timeoutSeconds === undefined || !this.supportsRemoteTimeout) {
      return `cd -- ${shellQuote(nativeCwd)} && exec ${invocation}`;
    }
    const seconds = Math.max(1, Math.trunc(timeoutSeconds));
    return `cd -- ${shellQuote(nativeCwd)} && exec timeout -k 3s ${seconds}s ${invocation}`;
  }

  async runShell(command: string, cwd: string | undefined, options: SshRunOptions): Promise<SshRunResult> {
    return this.client.run(this.buildShellCommand(command, cwd, options.timeoutSeconds), {
      ...options,
      timeoutSeconds: options.timeoutSeconds === undefined
        ? undefined
        : options.timeoutSeconds + (this.supportsRemoteTimeout ? 5 : 0),
    });
  }

  buildJobCommand(command: string, cwd: string | undefined, marker: string): string {
    const nativeCwd = cwd
      ? normalizeUnixPath(cwd, this.workspace.home, this.workspace.cwd)
      : this.workspace.cwd;
    const shell = this.workspace.shell;
    const launch = shell === "bash"
      // Bash monitor mode gives the child its own process group while explicit <&0 preserves
      // the SSH stdin stream. Turn monitor mode back off immediately to suppress job notices.
      ? `set -m; ${shell} -c ${shellQuote(command)} <&0 & pid=$!; set +m`
      // POSIX sh fallback keeps stdin working, but can only signal the tracked child pid.
      : `${shell} -c ${shellQuote(command)} <&0 & pid=$!`;
    const body =
      `${launch}; printf '%s\\t%s\\n' ${shellQuote(marker)} "$pid" >&2; ` +
      `wait "$pid"; code=$?; ` +
      `printf '%s\\t%s\\n' ${shellQuote(`${marker}_DONE`)} "$code" >&2; exit "$code"`;
    return `cd -- ${shellQuote(nativeCwd)} && exec ${shell} -c ${shellQuote(body)}`;
  }

  async sendJobSignal(pid: number, signal: NodeJS.Signals): Promise<void> {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid remote job pid: ${pid}`);
    if (!/^SIG[A-Z0-9]+$/.test(signal)) throw new Error(`Invalid remote signal: ${signal}`);
    const target = this.workspace.shell === "bash" ? `-${pid}` : String(pid);
    await this.client.runChecked(`kill -${signal.slice(3)} -- ${target}`, {
      timeoutSeconds: 15,
      maxOutputBytes: 16 * 1024,
    });
  }
}

class WindowsAdapter implements RemoteAdapter {
  readonly workspace: RemoteWorkspace;
  readonly supportsRemoteTimeout = true;

  constructor(
    readonly client: OpenSshClient,
    home: string,
    cwd: string,
    shell: "pwsh" | "powershell",
  ) {
    this.workspace = { platform: "windows", shell, home, cwd };
  }

  resolvePath(path: string): ResolvedRemotePath {
    const native = normalizeWindowsPath(path, this.workspace.home, this.workspace.cwd);
    return { native, display: displayPath(native, this.workspace.cwd, win32) };
  }

  private runScript(script: string, options: SshRunOptions = {}): Promise<SshRunResult> {
    return this.client.runChecked(
      buildPowerShellInvocation(this.workspace.shell as "pwsh" | "powershell", wrapPowerShell(script)),
      options,
    );
  }

  async stat(path: string): Promise<RemoteStat> {
    const { native } = this.resolvePath(path);
    const result = await this.runScript(`
$path = ${utf8Expression(native)}
if ([IO.Directory]::Exists($path)) {
  [Console]::Out.Write("D" + [char]9 + "0")
} elseif ([IO.File]::Exists($path)) {
  $length = ([IO.FileInfo]::new($path)).Length
  [Console]::Out.Write("F" + [char]9 + $length)
} else {
  [Console]::Out.Write("M" + [char]9 + "0")
}
`, { timeoutSeconds: 15, maxOutputBytes: 4096 });
    return parseStat(result.stdout.toString("utf8"));
  }

  async readFile(path: string, maxBytes: number): Promise<Buffer> {
    const { native } = this.resolvePath(path);
    const result = await this.runScript(`
$path = ${utf8Expression(native)}
$bytes = [IO.File]::ReadAllBytes($path)
$stdout = [Console]::OpenStandardOutput()
$stdout.Write($bytes, 0, $bytes.Length)
`, { timeoutSeconds: 120, maxOutputBytes: maxBytes });
    return result.stdout;
  }

  async writeFile(path: string, content: string | Buffer): Promise<void> {
    const { native } = this.resolvePath(path);
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    await this.runScript(`
$path = ${utf8Expression(native)}
$parent = [IO.Path]::GetDirectoryName($path)
if ($parent) { [void][IO.Directory]::CreateDirectory($parent) }
$remaining = [long]${bytes.length}
$inputStream = [Console]::OpenStandardInput()
$outputStream = [IO.File]::Open($path, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::Read)
try {
  $buffer = New-Object byte[] 65536
  while ($remaining -gt 0) {
    $count = [int][Math]::Min([long]$buffer.Length, $remaining)
    $read = $inputStream.Read($buffer, 0, $count)
    if ($read -le 0) { throw "stdin closed before the declared file payload was received" }
    $outputStream.Write($buffer, 0, $read)
    $remaining -= $read
  }
} finally {
  $outputStream.Dispose()
}
`, { input: bytes, timeoutSeconds: 120, maxOutputBytes: 64 * 1024 });
  }

  buildShellCommand(command: string, cwd?: string, timeoutSeconds?: number): string {
    const nativeCwd = cwd
      ? normalizeWindowsPath(cwd, this.workspace.home, this.workspace.cwd)
      : this.workspace.cwd;
    const cwdExpression = utf8Expression(nativeCwd);
    const userBody = wrapPowerShell(`
$global:LASTEXITCODE = 0
${command}
$__codeMcpOk = $?
$__codeMcpExit = $global:LASTEXITCODE
if ($__codeMcpExit -is [int] -and $__codeMcpExit -ne 0) { exit $__codeMcpExit }
if (-not $__codeMcpOk) { exit 1 }
exit 0
`);

    let execution: string;
    if (timeoutSeconds === undefined) {
      execution = userBody;
    } else {
      const seconds = Math.max(1, Math.trunc(timeoutSeconds));
      const executable = this.workspace.shell === "pwsh" ? "pwsh.exe" : "powershell.exe";
      const userSource = powerShellSingleQuoted(userBody);
      execution = `
$__codeMcpSource = ${userSource}
$__codeMcpStartInfo = [Diagnostics.ProcessStartInfo]::new()
$__codeMcpStartInfo.FileName = '${executable}'
$__codeMcpStartInfo.Arguments = '-NoLogo -NoProfile -NonInteractive -Command -'
$__codeMcpStartInfo.UseShellExecute = $false
$__codeMcpStartInfo.RedirectStandardInput = $true
$__codeMcpProcess = [Diagnostics.Process]::new()
$__codeMcpProcess.StartInfo = $__codeMcpStartInfo
[void]$__codeMcpProcess.Start()
$__codeMcpProcess.StandardInput.Write($__codeMcpSource)
$__codeMcpProcess.StandardInput.Close()
if (-not $__codeMcpProcess.WaitForExit(${seconds * 1000})) {
  & taskkill.exe /PID $__codeMcpProcess.Id /T /F *> $null
  exit 124
}
exit $__codeMcpProcess.ExitCode
`;
    }

    const body = `
try {
  Set-Location -LiteralPath (${cwdExpression}) -ErrorAction Stop
} catch {
  [Console]::Error.WriteLine("Working directory does not exist or cannot be accessed: " + (${cwdExpression}))
  exit 1
}
${execution}
`;
    return buildPowerShellInvocation(
      this.workspace.shell as "pwsh" | "powershell",
      wrapPowerShell(body),
    );
  }

  async runShell(command: string, cwd: string | undefined, options: SshRunOptions): Promise<SshRunResult> {
    return this.client.run(this.buildShellCommand(command, cwd, options.timeoutSeconds), {
      ...options,
      timeoutSeconds: options.timeoutSeconds === undefined ? undefined : options.timeoutSeconds + 5,
    });
  }

  buildJobCommand(command: string, cwd: string | undefined, marker: string): string {
    const nativeCwd = cwd
      ? normalizeWindowsPath(cwd, this.workspace.home, this.workspace.cwd)
      : this.workspace.cwd;
    const cwdExpression = utf8Expression(nativeCwd);
    const body = `
try {
  Set-Location -LiteralPath (${cwdExpression}) -ErrorAction Stop
} catch {
  [Console]::Error.WriteLine("Working directory does not exist or cannot be accessed: " + (${cwdExpression}))
  exit 1
}
[Console]::Error.WriteLine(${powerShellSingleQuoted(marker)} + [char]9 + $PID)
$global:LASTEXITCODE = 0
${command}
$__codeMcpOk = $?
$__codeMcpExit = $global:LASTEXITCODE
if ($__codeMcpExit -is [int] -and $__codeMcpExit -ne 0) { exit $__codeMcpExit }
if (-not $__codeMcpOk) { exit 1 }
exit 0
`;
    return buildPowerShellInvocation(
      this.workspace.shell as "pwsh" | "powershell",
      wrapPowerShell(body),
    );
  }

  async sendJobSignal(pid: number, signal: NodeJS.Signals): Promise<void> {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid remote job pid: ${pid}`);
    if (!(["SIGINT", "SIGTERM", "SIGKILL"] as string[]).includes(signal)) {
      throw new Error(`Remote Windows jobs support SIGINT, SIGTERM, and SIGKILL; received ${signal}`);
    }
    await this.runScript(`
$pidToStop = ${pid}
& taskkill.exe /PID $pidToStop /T /F
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
`, { timeoutSeconds: 15, maxOutputBytes: 16 * 1024 });
  }
}

function parseWindowsProbe(text: string): { home: string; cwd: string } | undefined {
  const marker = "CODE_MCP_WINDOWS_ENV\t";
  const line = text.split(/\r?\n/).find((value) => value.startsWith(marker));
  if (!line) return undefined;
  const [, homeB64, cwdB64] = line.split("\t");
  if (!homeB64 || !cwdB64) return undefined;
  return {
    home: Buffer.from(homeB64, "base64").toString("utf8"),
    cwd: Buffer.from(cwdB64, "base64").toString("utf8"),
  };
}

async function probeWindows(
  client: OpenSshClient,
  shell: "pwsh" | "powershell",
): Promise<WindowsAdapter | undefined> {
  const script = wrapPowerShell(`
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { exit 43 }
$home = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
$cwd = (Get-Location).ProviderPath
$home64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($home))
$cwd64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($cwd))
[Console]::Out.WriteLine("CODE_MCP_WINDOWS_ENV" + [char]9 + $home64 + [char]9 + $cwd64)
`);
  const result = await client.run(buildPowerShellInvocation(shell, script), {
    timeoutSeconds: 15,
    maxOutputBytes: 16 * 1024,
  }).catch(() => undefined);
  if (!result || result.exitCode !== 0) return undefined;
  const environment = parseWindowsProbe(result.stdout.toString("utf8"));
  if (!environment) return undefined;
  return new WindowsAdapter(client, environment.home, environment.cwd, shell);
}

async function probeUnix(client: OpenSshClient): Promise<UnixAdapter> {
  const environment = await client.runChecked(
    `printf 'CODE_MCP_UNIX_ENV\\t%s\\t%s\\n' "$HOME" "$(pwd -P)"`,
    { timeoutSeconds: 15, maxOutputBytes: 16 * 1024 },
  );
  const line = environment.stdout.toString("utf8").split(/\r?\n/).find((value) => value.startsWith("CODE_MCP_UNIX_ENV\t"));
  const parts = line?.split("\t");
  if (!parts || parts.length < 3 || !parts[1] || !parts[2]) {
    throw new Error("Could not determine remote Unix HOME and working directory");
  }
  const shellProbe = await client.run(`command -v bash >/dev/null 2>&1`, {
    timeoutSeconds: 10,
    maxOutputBytes: 4096,
  });
  const timeoutProbe = await client.run(`command -v timeout >/dev/null 2>&1`, {
    timeoutSeconds: 10,
    maxOutputBytes: 4096,
  });
  return new UnixAdapter(
    client,
    parts[1],
    parts[2],
    shellProbe.exitCode === 0 ? "bash" : "sh",
    timeoutProbe.exitCode === 0,
  );
}

export async function detectRemoteAdapter(client: OpenSshClient): Promise<RemoteAdapter> {
  await client.ensureMaster();
  const pwsh = await probeWindows(client, "pwsh");
  if (pwsh) return pwsh;
  const powershell = await probeWindows(client, "powershell");
  if (powershell) return powershell;
  return probeUnix(client);
}
