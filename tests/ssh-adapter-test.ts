import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { detectRemoteAdapter } from "../src/ssh/adapter.ts";
import type { OpenSshClient, SshRunResult } from "../src/ssh/transport.ts";

function result(stdout = "", exitCode = 0): SshRunResult {
  return {
    stdout: Buffer.from(stdout),
    stderr: Buffer.alloc(0),
    exitCode,
  };
}

function fakeUnixClient(home: string, cwd: string, hasTimeout: boolean, hasSetsid = true): OpenSshClient {
  const client = {
    ensureMaster: async () => {},
    run: async (command: string) => {
      if (command.startsWith("pwsh.exe ") || command.startsWith("powershell.exe ")) return result("", 1);
      if (command.includes("command -v bash")) return result("", 0);
      if (command.includes("command -v timeout")) return result("", hasTimeout ? 0 : 1);
      if (command.includes("command -v setsid")) return result("", hasSetsid ? 0 : 1);
      throw new Error(`Unexpected fake Unix run command: ${command}`);
    },
    runChecked: async (command: string) => {
      if (command.includes("CODE_MCP_UNIX_ENV")) {
        return result(`CODE_MCP_UNIX_ENV\t${home}\t${cwd}\n`);
      }
      throw new Error(`Unexpected fake Unix runChecked command: ${command}`);
    },
  };
  return client as unknown as OpenSshClient;
}

function fakeWindowsClient(home: string, cwd: string): OpenSshClient {
  const marker =
    "CODE_MCP_WINDOWS_ENV\t" +
    Buffer.from(home).toString("base64") +
    "\t" +
    Buffer.from(cwd).toString("base64") +
    "\r\n";
  const client = {
    ensureMaster: async () => {},
    run: async (command: string) => {
      if (command.startsWith("pwsh.exe ")) return result(marker, 0);
      throw new Error(`Unexpected fake Windows run command: ${command}`);
    },
  };
  return client as unknown as OpenSshClient;
}

function decodePowerShellInvocation(command: string): string {
  const match = command.match(/-EncodedCommand ([A-Za-z0-9+/=]+)$/);
  assert.ok(match, "PowerShell command should use -EncodedCommand");
  let script = Buffer.from(match[1], "base64").toString("utf16le");
  const compressed = script.match(/\$data = \[Convert\]::FromBase64String\('([^']+)'\)/);
  if (compressed) {
    script = gunzipSync(Buffer.from(compressed[1], "base64")).toString("utf8");
  }
  return script;
}

const scratch = await mkdtemp(join(tmpdir(), "code-mcp-ssh-adapter-"));
try {
  const lateFile = join(scratch, "late.txt");
  const unix = await detectRemoteAdapter(fakeUnixClient(scratch, scratch, true));
  assert.equal(unix.workspace.platform, "unix");
  assert.equal(unix.supportsRemoteTimeout, true);

  const unixCommand = unix.buildShellCommand(
    `(sleep 3; printf late > '${lateFile}') & wait`,
    undefined,
    1,
  );
  assert.match(unixCommand, /timeout -k 3s 1s/);
  const unixJobCommand = unix.buildJobCommand("printf job-ok", undefined, "JOB_MARKER");
  assert.match(unixJobCommand, /set -m/);
  assert.match(unixJobCommand, /<&0/);
  assert.match(unixJobCommand, /JOB_MARKER/);
  assert.match(unixJobCommand, /JOB_MARKER_DONE/);

  const child = Bun.spawn(["bash", "-c", unixCommand], {
    stdout: "pipe",
    stderr: "pipe",
  });
  assert.equal(await child.exited, 124, "remote Unix timeout wrapper should return 124");
  await Bun.sleep(3500);
  assert.equal(await stat(lateFile).catch(() => null), null, "timed-out Unix descendants must not survive");

  const unixWithoutTimeout = await detectRemoteAdapter(fakeUnixClient(scratch, scratch, false));
  assert.equal(unixWithoutTimeout.supportsRemoteTimeout, false);
  assert.doesNotMatch(
    unixWithoutTimeout.buildShellCommand("printf ok", undefined, 1),
    /timeout -k/,
    "Unix hosts without timeout should retain the local-channel fallback instead of failing every command",
  );

  const windows = await detectRemoteAdapter(
    fakeWindowsClient("C:\\Users\\tester", "C:\\Users\\tester"),
  );
  assert.equal(windows.workspace.platform, "windows");
  assert.equal(windows.supportsRemoteTimeout, true);

  const windowsCommand = windows.buildShellCommand(
    "Write-Output 'SHOULD_NOT_RUN'",
    "C:\\definitely-missing",
    1,
  );
  const windowsScript = decodePowerShellInvocation(windowsCommand);
  assert.match(windowsScript, /Set-Location -LiteralPath .* -ErrorAction Stop/);
  assert.match(windowsScript, /Working directory does not exist or cannot be accessed/);
  assert.match(windowsScript, /RedirectStandardInput = \$true/);
  assert.match(windowsScript, /WaitForExit\(1000\)/);
  assert.match(windowsScript, /taskkill\.exe \/PID/);
  assert.match(windowsScript, /SHOULD_NOT_RUN/);

  const windowsJobScript = decodePowerShellInvocation(
    windows.buildJobCommand("Write-Output 'job-ok'", undefined, "JOB_MARKER"),
  );
  assert.match(windowsJobScript, /JOB_MARKER/);
  assert.match(windowsJobScript, /\$PID/);
  assert.match(windowsJobScript, /Write-Output 'job-ok'/);

  console.log("SSH adapter regression tests: PASS");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
