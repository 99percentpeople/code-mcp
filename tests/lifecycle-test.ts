/** Lifecycle regression tests use isolated child processes, never the running service. */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = await mkdtemp(join(tmpdir(), "code-mcp-lifecycle-"));
const config = join(scratch, "config.json");
const serverUrl = new URL("../src/index.ts", import.meta.url).href;
await writeFile(config, JSON.stringify({ defaultCwd: scratch }));

type Log = { ts: string; pid: number; event: string; [key: string]: any };
interface Probe {
  child: ChildProcessWithoutNullStreams;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  logs(): Log[];
  stdout(): string;
  waitFor(check: () => boolean): Promise<void>;
}
let passed = 0;

async function runCase(name: string, check: (probe: Probe) => Promise<void>, afterImport = ""): Promise<void> {
  const child = spawn(process.execPath, ["--eval", `await import(${JSON.stringify(serverUrl)}); ${afterImport}`], {
    cwd: scratch,
    env: {
      ...process.env,
      CODE_MCP_CONFIG: config,
      CODE_MCP_AUDIT: join(scratch, "audit.ndjson"),
      CODE_MCP_OUTPUT_DIR: join(scratch, "output"),
      CODE_MCP_JOB_DIR: join(scratch, "jobs"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const probe: Probe = {
    child,
    exit,
    stdout: () => stdout,
    logs: () => stderr.split("\n").flatMap((line) => {
      if (!line.startsWith("[code-mcp] {")) return [];
      try { return [JSON.parse(line.slice("[code-mcp] ".length)) as Log]; }
      catch { return []; } // A pipe chunk may end in the middle of a log line.
    }),
    async waitFor(predicate) {
      const deadline = Date.now() + 4000;
      while (!predicate()) {
        assert.ok(Date.now() < deadline, `Timed out waiting in ${name}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        await probe.waitFor(() => probe.logs().some((log) => log.event === "ready"));
        await check(probe);
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out in ${name}`)), 6000);
      }),
    ]);
    for (const log of probe.logs()) {
      assert.equal(log.pid, child.pid);
      assert.ok(Number.isFinite(Date.parse(log.ts)));
    }
    console.log(`PASS  ${name}`);
    passed++;
  } catch (error) {
    console.error(`FAIL  ${name}\n${stderr}`);
    throw error;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  }
}

function send(probe: Probe, message: unknown): void {
  probe.child.stdin.write(`${JSON.stringify(message)}\n`);
}
async function verifyProtocol(probe: Probe): Promise<void> {
  send(probe, { jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "lifecycle-test", version: "1" },
  } });
  await probe.waitFor(() => probe.stdout().includes('"id":1'));
  send(probe, { jsonrpc: "2.0", method: "notifications/initialized" });
  send(probe, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  await probe.waitFor(() => probe.stdout().includes('"id":2'));
  const messages = probe.stdout().trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(messages.every((message) => message.jsonrpc === "2.0"));
  assert.equal(messages.find((message) => message.id === 2).result.tools.length, 7);
  assert.ok(!probe.stdout().includes("[code-mcp]"), "Diagnostics must not contaminate stdout");
}
function verifyExit(probe: Probe, reason: string, code: number): void {
  const exits = probe.logs().filter((log) => log.event === "exit");
  assert.equal(exits.length, 1);
  assert.equal(exits[0]!.reason, reason);
  assert.equal(exits[0]!.code, code);
  assert.ok(exits[0]!.uptimeMs >= 0);
}

try {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    await runCase(`${signal}: reason, exit code, startup metadata, clean MCP stdout`, async (probe) => {
      const starting = probe.logs().find((log) => log.event === "starting")!;
      assert.equal(starting.version, "0.1.0");
      assert.equal(starting.ppid, process.pid);
      assert.equal(starting.bun, process.versions.bun);
      await verifyProtocol(probe);
      probe.child.kill(signal);
      assert.deepEqual(await probe.exit, { code: 0, signal: null });
      assert.ok(probe.logs().some((log) => log.event === "shutdown" && log.reason === signal));
      verifyExit(probe, signal, 0);
    });
  }
  await runCase("stdin EOF: distinct event and normal exit", async (probe) => {
    probe.child.stdin.end();
    assert.deepEqual(await probe.exit, { code: 0, signal: null });
    assert.ok(probe.logs().some((log) => log.event === "stdin_end"));
    verifyExit(probe, "stdin_end", 0);
  });
  await runCase("SIGHUP: logged reload without terminating the server", async (probe) => {
    probe.child.kill("SIGHUP");
    await probe.waitFor(() => probe.logs().some((log) => log.event === "signal" && log.signal === "SIGHUP"));
    await verifyProtocol(probe);
    probe.child.stdin.end();
    assert.equal((await probe.exit).code, 0);
  });
  await runCase("malformed MCP input: error stack logged, next request still works", async (probe) => {
    probe.child.stdin.write("{broken-json}\n");
    await probe.waitFor(() => probe.logs().some((log) => log.event === "mcp_error"));
    assert.ok(probe.logs().some((log) => log.event === "mcp_error" && log.error.includes("Error")));
    await verifyProtocol(probe);
    probe.child.stdin.end();
    assert.equal((await probe.exit).code, 0);
    assert.ok(!probe.logs().some((log) => log.event === "fatal"));
  });
  await runCase("closed stdout pipe: EPIPE logged and nonzero exit", async (probe) => {
    const closed = new Promise<void>((resolve) => probe.child.stdout.once("close", resolve));
    probe.child.stdout.destroy();
    await closed;
    send(probe, { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.deepEqual(await probe.exit, { code: 1, signal: null });
    assert.ok(probe.logs().some((log) => log.event === "stdio_error" && log.error.includes("EPIPE")));
    verifyExit(probe, "stdout_error", 1);
  });
  for (const [reason, code] of [
    ["uncaughtException", 'setTimeout(() => { throw new Error("LIFECYCLE_TEST_FAILURE"); }, 50);'],
    ["unhandledRejection", 'setTimeout(() => { void Promise.reject(new Error("LIFECYCLE_TEST_FAILURE")); }, 50);'],
  ]) {
    await runCase(`${reason}: stack preserved and nonzero exit`, async (probe) => {
      assert.deepEqual(await probe.exit, { code: 1, signal: null });
      const fatal = probe.logs().find((log) => log.event === "fatal")!;
      assert.equal(fatal.reason, reason);
      assert.ok(fatal.error.includes("LIFECYCLE_TEST_FAILURE") && fatal.error.includes("at "));
      verifyExit(probe, reason!, 1);
    }, code);
  }
  console.log(`\nLifecycle: ${passed} passed, 0 failed`);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
