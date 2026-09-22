/**
 * code-mcp end-to-end tests exercise read / write / edit / bash through the real MCP protocol over stdio.
 *
 * No model calls are involved; the suite is deterministic and completes quickly.
 * This file also follows the project rule of avoiding synchronous APIs: file and subprocess operations are fully async.
 *
 *   bun run tests/mcp-e2e-test.ts
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createConfigStore, expandPath } from "../src/config.ts";

const pExec = promisify(execFile);
const SCRATCH = "/tmp/code-mcp-e2e";
const WS = `${SCRATCH}/ws`;
const OUT = `${SCRATCH}/outside`;
const CONFIG_PATH = `${SCRATCH}/config.json`;
const SERVER = new URL("../src/index.ts", import.meta.url).pathname;

async function writeConfig(obj: unknown) {
  await writeFile(CONFIG_PATH, JSON.stringify(obj, null, 2));
}

async function exists(p: string): Promise<boolean> {
  try {
    await readFile(p);
    return true;
  } catch {
    return false;
  }
}

// ---- Prepare the temporary workspace ----
await rm(SCRATCH, { recursive: true, force: true });
await mkdir(`${WS}/src`, { recursive: true });
await mkdir(OUT, { recursive: true });
await mkdir(`${WS}/deep/nested`, { recursive: true });
await writeFile(`${WS}/src/hello.ts`, "export const hello = 1;\n");
await writeConfig({ defaultCwd: WS });
await pExec("git", ["init", "-q"], { cwd: WS });
await pExec("git", ["add", "-A"], { cwd: WS });
await pExec("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: WS });

const transport = new StdioClientTransport({
  command: "bun",
  args: ["run", SERVER],
  env: {
    ...process.env,
    CODE_MCP_CONFIG: CONFIG_PATH,
    // Keep audit, bash spill, and job logs inside the temporary directory so tests do not touch production data.
    CODE_MCP_AUDIT: `${SCRATCH}/audit.ndjson`,
    CODE_MCP_OUTPUT_DIR: `${SCRATCH}/output`,
    CODE_MCP_JOB_DIR: `${SCRATCH}/jobs`,
  },
  stderr: "inherit",
});
const client = new Client({ name: "code-mcp-e2e", version: "1.0.0" });
await client.connect(transport);

let pass = 0;
let fail = 0;
function check(name: string, got: boolean) {
  got ? pass++ : fail++;
  console.log(`${got ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"}  ${name}`);
}
function section(t: string) {
  console.log(`\n──────── ${t} ────────`);
}

async function call(name: string, args: any = {}): Promise<{ text: string; isError: boolean; blocks: any[]; structured: any }> {
  const r: any = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
  const blocks = r.content ?? [];
  const text = blocks.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
  return { text, isError: !!r.isError, blocks, structured: r.structuredContent ?? null };
}

const disk = (p: string) => readFile(`${WS}/${p}`, "utf8");

// ---------------------------------------------------------------------------
section("Tool surface: 4 coding tools + 2 job-control tools");
const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
console.log("Tools:", names.join(", "));
check("exactly 6 tools", tools.length === 6);
check(
  "tool names are read/write/edit/bash + job_status/job_send",
  JSON.stringify(names) === JSON.stringify(["bash", "edit", "job_send", "job_status", "read", "write"]),
);
check("cd/job_start/job_kill are not exposed", !names.includes("cd") && !names.includes("job_start") && !names.includes("job_kill"));

const byName = Object.fromEntries(tools.map((t) => [t.name, t as any]));
check("read parameters include optional SSH target", JSON.stringify(Object.keys(byName.read.inputSchema.properties).sort()) === JSON.stringify(["limit", "offset", "path", "target"]));
check("write parameters include optional SSH target", JSON.stringify(Object.keys(byName.write.inputSchema.properties).sort()) === JSON.stringify(["content", "path", "target"]));
check("bash parameters include target/cwd/mode/timeout", JSON.stringify(Object.keys(byName.bash.inputSchema.properties).sort()) === JSON.stringify(["command", "cwd", "mode", "target", "timeout"]));
check("edit parameters include optional SSH target", JSON.stringify(Object.keys(byName.edit.inputSchema.properties).sort()) === JSON.stringify(["edits", "path", "target"]));
check("job_status has optional jobId", JSON.stringify(Object.keys(byName.job_status.inputSchema.properties)) === JSON.stringify(["jobId"]));
check("every tool declares an output schema", tools.every((tool: any) => tool.outputSchema?.type === "object"));
check("read output schema mirrors model-visible Pi content", JSON.stringify(Object.keys(byName.read.outputSchema?.properties ?? {}).sort()) === JSON.stringify(["mimeType", "text"]));
check("write output schema exposes only the model-visible result text", JSON.stringify(Object.keys(byName.write.outputSchema?.properties ?? {})) === JSON.stringify(["result"]));
check("edit output schema exposes only the model-visible result text", JSON.stringify(Object.keys(byName.edit.outputSchema?.properties ?? {})) === JSON.stringify(["result"]));
check("bash output schema keeps foreground output and generated background ids only", JSON.stringify(Object.keys(byName.bash.outputSchema?.properties ?? {}).sort()) === JSON.stringify(["jobId", "logPath", "output"]));
check("job_status declares structured output schema", JSON.stringify(Object.keys(byName.job_status.outputSchema?.properties ?? {}).sort()) === JSON.stringify(["job", "jobs"]));
check("job_send output schema exposes only result text", JSON.stringify(Object.keys(byName.job_send.outputSchema?.properties ?? {})) === JSON.stringify(["result"]));
check("job_send parameters are jobId/data/signal", JSON.stringify(Object.keys(byName.job_send.inputSchema.properties).sort()) === JSON.stringify(["data", "jobId", "signal"]));
check("read description includes 2000 lines or 50KB", byName.read.description.includes("2000 lines or 50KB"));
check("bash description mentions SSH targets", byName.bash.description.includes("SSH target"));
check("edit description preserves exact-replacement semantics", byName.edit.description.includes("exact text replacement"));

// ---------------------------------------------------------------------------
section("Working directory has no cross-call state");
await mkdir(`${WS}/sub`, { recursive: true });
await writeFile(`${WS}/sub/inner.txt`, "inner-content\n");
const pwdInitial = await call("bash", { command: "pwd -P" });
check("bash starts in defaultCwd", pwdInitial.text.includes(WS));
const pwdOneShot = await call("bash", { command: "cd sub && pwd -P" });
check("bash can cd temporarily within one call", !pwdOneShot.isError && pwdOneShot.text.includes(`${WS}/sub`));
const pwdAfter = await call("bash", { command: "pwd -P" });
check("the next call starts from defaultCwd again", pwdAfter.text.includes(WS) && !pwdAfter.text.includes(`${WS}/sub`));
const rdRel = await call("read", { path: "sub/inner.txt" });
check("read resolves relative paths against defaultCwd", !rdRel.isError && rdRel.text.includes("inner-content"));

const bashCwd = await call("bash", { cwd: "sub", command: "pwd -P" });
check("bash cwd resolves relative to defaultCwd", !bashCwd.isError && bashCwd.text.includes(`${WS}/sub`));

// ---------------------------------------------------------------------------
section("read");
const rd = await call("read", { path: "src/hello.ts" });
check("read returns file contents", rd.text.includes("export const hello = 1;"));
check("read returns only primary text when not truncated", rd.structured?.text?.includes("export const hello = 1;") && Object.keys(rd.structured ?? {}).join(",") === "text");
await writeFile(`${WS}/src/many.txt`, Array.from({ length: 50 }, (_, i) => `line-${i + 1}`).join("\n") + "\n");
await writeFile(`${WS}/src/big.txt`, Array.from({ length: 3000 }, (_, i) => `${i + 1}`).join("\n") + "\n");
const rd2 = await call("read", { path: "src/many.txt", offset: 10, limit: 5 });
console.log(rd2.text);
check("offset/limit take effect", rd2.text.startsWith("line-10") && rd2.text.includes("line-14") && !rd2.text.includes("line-15"));
check("remaining content includes an offset continuation hint", /\[\d+ more lines in file\. Use offset=\d+ to continue\.\]/.test(rd2.text));
const rd3 = await call("read", { path: "src/nope.ts" });
check("missing file returns an error", rd3.isError && rd3.text.includes("File not found"));

section("read — oversized single line must not create an offset loop");
await writeFile(`${WS}/src/one-long-line.txt`, "x".repeat(60 * 1024) + "\n");
const longLine = await call("read", { path: "src/one-long-line.txt" });
check("oversized single line returns a clear error", longLine.isError && longLine.text.includes("read does not return partial lines"));
check("does not suggest retrying the same offset=1", !longLine.text.includes("Use offset=1 to continue"));

section("read — more than 2000 lines must report truncation instead of truncating silently");
const big = await call("read", { path: "src/big.txt" });
check("reports Showing lines 1-2000 of 3000", /\[Showing lines 1-2000 of 3000\. Use offset=2001 to continue\.\]/.test(big.text));
const bigTail = await call("read", { path: "src/big.txt", offset: 2998 });
check("continuation reaches the end", bigTail.text.includes("3000"));
const absReadSamePath = await call("read", { path: `${WS}/src/hello.ts` });
check("absolute read also avoids path metadata", Object.keys(absReadSamePath.structured ?? {}).join(",") === "text");

section("read images as attachments");
// 1x1 PNG
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
await writeFile(`${WS}/dot.png`, png);
const rdImg = await call("read", { path: "dot.png" });
check("returns an image block", rdImg.blocks.some((b: any) => b.type === "image" && b.mimeType === "image/png"));
check("image read returns only MIME metadata", rdImg.structured?.mimeType === "image/png" && Object.keys(rdImg.structured ?? {}).join(",") === "mimeType");

// ---------------------------------------------------------------------------
section("write");
const wr = await call("write", { path: "src/new.ts", content: "export const x = 1;\n" });
console.log(wr.text);
check("creates a new file", !wr.isError && (await disk("src/new.ts")) === "export const x = 1;\n");
check("write returns only concise model-visible result text", typeof wr.structured?.result === "string" && wr.structured.result.includes("Wrote") && Object.keys(wr.structured ?? {}).join(",") === "result");
await call("write", { path: "deep/a/b.txt", content: "nested\n" });
check("creates parent directories automatically", (await disk("deep/a/b.txt")) === "nested\n");

// ---------------------------------------------------------------------------
section("edit — basics and exact pi-compatible error messages");
await writeFile(`${WS}/src/e.txt`, "alpha\nbeta\ngamma\n");
const e1 = await call("edit", { path: "src/e.txt", edits: [{ oldText: "beta", newText: "BETA" }] });
check("single replacement succeeds", !e1.isError && (await disk("src/e.txt")) === "alpha\nBETA\ngamma\n");
check("edit returns only concise model-visible result text", typeof e1.structured?.result === "string" && e1.structured.result.includes("1 replacement(s) applied") && Object.keys(e1.structured ?? {}).join(",") === "result");

const e2 = await call("edit", { path: "src/e.txt", edits: [{ oldText: "zzz", newText: "x" }] });
check("not found → exact pi error message",
  e2.isError && e2.text === "Could not find the exact text in src/e.txt. The old text must match exactly including all whitespace and newlines.");

// The file contains only one "alpha"; both edits target the same range, so this is overlap rather than duplication.
const e3 = await call("edit", { path: "src/e.txt", edits: [{ oldText: "alpha", newText: "A" }, { oldText: "alpha", newText: "B" }] });
check("editing the same range twice → overlap error", e3.isError && e3.text.includes("Overlapping"));

// Actual duplication: oldText occurs twice in the file.
await writeFile(`${WS}/src/dup.txt`, "alpha\nbeta\nalpha\n");
const e4 = await call("edit", { path: "src/dup.txt", edits: [{ oldText: "beta", newText: "B" }, { oldText: "alpha", newText: "A" }] });
check("multiple matches in a multi-edit call → exact pi error message",
  e4.isError && e4.text === "Found 2 occurrences of edits[1] in src/dup.txt. Each oldText must be unique. Please provide more context to make it unique.");
const e5 = await call("edit", { path: "src/dup.txt", edits: [{ oldText: "alpha", newText: "A" }] });
check("multiple matches in a single-edit call → exact pi error message",
  e5.isError && e5.text === "Found 2 occurrences of the text in src/dup.txt. The text must be unique. Please provide more context to make it unique.");

const e6 = await call("edit", { path: "src/e.txt", edits: [{ oldText: "", newText: "x" }] });
check("empty oldText → exact pi error message",
  e6.isError && e6.text === "oldText must not be empty in src/e.txt.");

const e7 = await call("edit", { path: "src/e.txt", edits: [{ oldText: "BETA", newText: "BETA" }] });
check("no content change → exact pi error message", e7.isError && e7.text.includes("No changes made to src/e.txt."));

section("edit — multiple replacements match the original file, not incrementally");
await writeFile(`${WS}/src/ni.txt`, "one two\n");
// If edits were incremental, edit1 would change one→three and edit2 could then match "three two".
// Pi semantics match every edit against the original file, so edit2 must fail.
const ni = await call("edit", {
  path: "src/ni.txt",
  edits: [{ oldText: "one", newText: "three" }, { oldText: "three two", newText: "four" }],
});
console.log(ni.text);
check("second edit matches original content → error", ni.isError && ni.text.includes("Could not find edits[1]"));
check("failed batch does not write to disk", (await disk("src/ni.txt")) === "one two\n");

section("edit — overlap detection");
await writeFile(`${WS}/src/ov.txt`, "alpha\nbeta\n");
const ov = await call("edit", { path: "src/ov.txt", edits: [{ oldText: "alpha\nbeta", newText: "X" }, { oldText: "beta", newText: "Y" }] });
console.log(ov.text);
check("overlapping edit is rejected", ov.isError && ov.text.includes("Overlapping"));

section("edit — multiple non-overlapping replacements in one call");
await writeFile(`${WS}/src/multi.txt`, "aaa\nbbb\nccc\n");
const mu = await call("edit", {
  path: "src/multi.txt",
  edits: [{ oldText: "aaa", newText: "AAA" }, { oldText: "ccc", newText: "CCC" }],
});
check("two replacements succeed together", !mu.isError && (await disk("src/multi.txt")) === "AAA\nbbb\nCCC\n");

section("edit — fuzzy matching changes only the target range");
await writeFile(`${WS}/src/fz.txt`, "const s = \u2018hello\u2019;\nUNRELATED   \nconst q = \u201ckeep\u201d;\n");
const fz = await call("edit", { path: "src/fz.txt", edits: [{ oldText: "const s = 'hello';", newText: "const s = 'world';" }] });
console.log(fz.text);
const fzDisk = await disk("src/fz.txt");
check("smart quotes can be matched fuzzily", !fz.isError && fzDisk.includes("'world'") && fz.structured?.result?.includes("fuzzy match used"));
check("fuzzy matching preserves unrelated trailing spaces", fzDisk.includes("UNRELATED   \n"));
check("fuzzy matching preserves unrelated smart quotes", fzDisk.includes("const q = \u201ckeep\u201d;"));

await writeFile(`${WS}/src/nfkc.txt`, "before café after\n");
const nfkc = await call("edit", {
  path: "src/nfkc.txt",
  edits: [{ oldText: "cafe\u0301", newText: "CAFE" }],
});
check("fuzzy matching handles composed/decomposed Unicode", !nfkc.isError && (await disk("src/nfkc.txt")) === "before CAFE after\n");

section("edit — preserve CRLF and BOM");
await writeFile(`${WS}/src/crlf.txt`, "line1\r\nline2\r\nline3\r\n");
await call("edit", { path: "src/crlf.txt", edits: [{ oldText: "line2", newText: "LINE2" }] });
check("CRLF remains CRLF", (await disk("src/crlf.txt")) === "line1\r\nLINE2\r\nline3\r\n");
await writeFile(`${WS}/src/bom.txt`, "\uFEFFabc\n");
await call("edit", { path: "src/bom.txt", edits: [{ oldText: "abc", newText: "xyz" }] });
check("BOM is preserved", (await disk("src/bom.txt")) === "\uFEFFxyz\n");

// ---------------------------------------------------------------------------
section("bash");
const b1 = await call("bash", { command: "echo hello && ls src | head -3" });
console.log(b1.text);
check("stdout is returned", !b1.isError && b1.text.includes("hello"));
check("foreground bash keeps primary output but omits echoed execution inputs", !b1.isError && b1.structured?.output?.includes("hello") && !("cwd" in (b1.structured ?? {})) && !("target" in (b1.structured ?? {})) && !("jobId" in (b1.structured ?? {})));
const b2 = await call("bash", { command: "echo oops >&2; exit 3" });
console.log(b2.text);
check("non-zero exit code is marked as an error", b2.isError && b2.text.includes("Exit code: 3"));
check("stderr is merged into the result", b2.text.includes("oops"));

section("bash — output truncation and full-log spill");
const b3 = await call("bash", { command: "seq 1 3000" });
console.log(b3.text.slice(-320));
const m = b3.text.match(/Full output \([^)]+\) saved to (\S+) —/);
check("returns the full-output file path", !!m);
check("truncated bash exposes only model-visible output text", b3.structured?.output?.includes("3000") && b3.structured?.output?.includes("Full output") && Object.keys(b3.structured ?? {}).join(",") === "output");
if (m) {
  const saved = m[1]!;
  const rdSaved = await call("read", { path: saved });
  check("spill file can be read", !rdSaved.isError && /Showing lines 1-\d+ of 3000/.test(rdSaved.text));
  check("truncation preserves the tail with 3000 as the last line", b3.text.includes("3000"));
  check("truncation notice reports retained lines", b3.text.includes("Output truncated to last"));
  const spillMode = (await stat(saved)).mode & 0o777;
  check("spill file permissions are 0600", spillMode === 0o600);
  check("spill directory permissions are 0700", ((await stat(`${SCRATCH}/output`)).mode & 0o777) === 0o700);
}

section("bash — large-output tail must be the true tail (regression test)");
// The old implementation buffered only the first 400KB and then tailed that prefix, which meant
// the true final lines, often the build error, were never visible.
const big2 = await call("bash", { command: "seq 1 200000; echo END-MARKER-42", timeout: 60 });
check("displayed output contains the true final marker", big2.text.includes("END-MARKER-42"));
check("truncation notice is shown", big2.text.includes("Output truncated to last"));
const meta = big2.text.match(/Full output \((\S+), (\d+) lines\) saved to (\S+?) —/);
check("reports complete output size and line count", !!meta);
if (meta) {
  console.log(`    Full output: ${meta[1]}, ${meta[2]} lines → ${meta[3]}`);
  check("line count is accurate (200000 + 1 lines)", meta[2] === "200001");
  check("output size exceeds the display limit, confirming truncation", !meta[1].startsWith("0"));
  // Inspect the spill tail with bash instead of loading the complete output into the test process.
  const saved = meta[3]!;
  const probe = await call("bash", { command: `tail -c 40 ${saved} | tr '\\n' '~'; echo; wc -l < ${saved}` });
  check("spill file also contains the final marker", probe.text.includes("END-MARKER-42"));
  check("spill file has the complete line count (200001)", probe.text.includes("200001"));
}

section("bash — no command blocklist");
const okc = await call("bash", { command: "git status --porcelain | head -2" });
check("git command works", !okc.isError);
const outsideBash = await call("bash", { command: `echo via-bash > ${OUT}/bash.txt && cat ${OUT}/bash.txt` });
check("bash can write outside the workspace", !outsideBash.isError && outsideBash.text.includes("via-bash"));
const rootList = await call("bash", { command: "ls / | head -3" });
check("bash can access outside the workspace", !rootList.isError && rootList.text.trim().length > 0);

section("bash — timeout parameter and process-tree termination");
const t1 = await call("bash", { command: "sleep 5", timeout: 1 });
console.log(t1.text);
check("timeout takes effect", t1.isError && t1.text.includes("timed out after 1s") && t1.structured?.output?.includes("timed out after 1s") && Object.keys(t1.structured ?? {}).join(",") === "output");
const survivor = `${SCRATCH}/timeout-child-survived.txt`;
const t2 = await call("bash", { command: `(sleep 2; echo survived > ${survivor}) & sleep 10`, timeout: 1 });
check("timeout also triggers with background child processes", t2.isError && t2.text.includes("timed out after 1s"));
await new Promise((r) => setTimeout(r, 2500));
check("background child does not survive after timeout", !(await exists(survivor)));

section("jobs — async long-running tasks, status, stdin, and signals");
const emptyJobs = await call("job_status", {});
check("job_status lists jobs when id is omitted", !emptyJobs.isError && Array.isArray(emptyJobs.structured?.jobs) && emptyJobs.structured.jobs.length === 0 && !("job" in (emptyJobs.structured ?? {})));
check("job_status text content is JSON", (() => { try { const parsed = JSON.parse(emptyJobs.text); return Array.isArray(parsed.jobs) && !("job" in parsed); } catch { return false; } })());
const j1 = await call("bash", { mode: "background", command: "echo JOB-START; sleep 1; echo JOB-END" });
const j1Id = j1.structured?.jobId as string | undefined;
check("background bash returns only generated job metadata", !j1.isError && j1Id?.length === 8 && typeof j1.structured?.logPath === "string" && Object.keys(j1.structured ?? {}).sort().join(",") === "jobId,logPath");
if (j1Id) {
  const listJobs = await call("job_status", {});
  check("job_status list contains the started job without internal pid", listJobs.structured?.jobs?.some((job: any) => job.jobId === j1Id && !("pid" in job)));
  const s1 = await call("job_status", { jobId: j1Id });
  check("job_status can inspect a running job without echoing jobId", !s1.isError && s1.structured?.job?.status === "running" && !("jobId" in (s1.structured?.job ?? {})) && !("jobs" in (s1.structured ?? {})));
  await new Promise((r) => setTimeout(r, 1300));
  const s2 = await call("job_status", { jobId: j1Id });
  check("completed long-running job records exitCode=0 without internal pid fields", !s2.isError && s2.structured?.job?.status === "exited" && s2.structured?.job?.exitCode === 0 && !("pid" in (s2.structured?.job ?? {})) && !("transportPid" in (s2.structured?.job ?? {})));
  check("job_status tail contains the true end", s2.structured?.job?.tail?.includes("JOB-END"));
  const logPath = s2.structured?.job?.logPath as string | undefined;
  check("job log path exists", !!logPath && (await exists(logPath)));
  if (logPath) {
    check("job log uses the dedicated temporary directory", logPath.startsWith(`${SCRATCH}/jobs/`));
    check("job log permissions are 0600", ((await stat(logPath)).mode & 0o777) === 0o600);
    check("job log directory permissions are 0700", ((await stat(`${SCRATCH}/jobs`)).mode & 0o777) === 0o700);
  }
}

const j2 = await call("bash", { mode: "background", command: "read line; echo GOT:$line; sleep 30" });
const j2Id = j2.structured?.jobId as string | undefined;
check("interactive job starts successfully", !j2.isError && !!j2Id);
if (j2Id) {
  const invalidBoth = await call("job_send", { jobId: j2Id, data: "x\n", signal: "SIGINT" });
  check("job_send requires exactly one of data/signal", invalidBoth.isError && invalidBoth.text.includes("exactly one"));
  const sendData = await call("job_send", { jobId: j2Id, data: "hello-job\n" });
  check("job_send can write stdin with concise model-visible result", !sendData.isError && sendData.structured?.result?.includes("stdin") && Object.keys(sendData.structured ?? {}).join(",") === "result");
  let s3 = await call("job_status", { jobId: j2Id });
  const stdinDeadline = Date.now() + 2000;
  while (!s3.structured?.job?.tail?.includes("GOT:hello-job") && Date.now() < stdinDeadline) {
    await new Promise((r) => setTimeout(r, 50));
    s3 = await call("job_status", { jobId: j2Id });
  }
  check("stdin data appears in job output", s3.structured?.job?.tail?.includes("GOT:hello-job"));
  const sendSignal = await call("job_send", { jobId: j2Id, signal: "SIGTERM" });
  check("job_send can send a signal with concise model-visible result", !sendSignal.isError && sendSignal.structured?.result?.includes("SIGTERM") && Object.keys(sendSignal.structured ?? {}).join(",") === "result");
  await new Promise((r) => setTimeout(r, 300));
  const s4 = await call("job_status", { jobId: j2Id });
  check("job exits after signal", s4.structured?.job?.status === "exited" && s4.structured?.job?.signal === "SIGTERM");
}

// Process state follows `exit`, not stdio `close`: the grandchild keeps inherited stdout open.
const j3 = await call("bash", {
  mode: "background",
  command: `python3 -c 'import subprocess; subprocess.Popen(["sleep","3"]); print("PARENT-EXIT")'`,
});
const j3Id = j3.structured?.jobId as string | undefined;
check("job with a descendant inheriting stdio starts successfully", !j3.isError && !!j3Id);
if (j3Id) {
  await new Promise((r) => setTimeout(r, 300));
  const s5 = await call("job_status", { jobId: j3Id });
  check("parent exit marks the job exited without waiting for stdio close", s5.structured?.job?.status === "exited" && s5.structured?.job?.exitCode === 0);
}

const j4 = await call("bash", {
  mode: "background",
  command: `python3 -c 'import sys; sys.stdout.write("x"*(17*1024*1024)); sys.stdout.write("\\nJOB-CAP-END\\n")'`,
});
const j4Id = j4.structured?.jobId as string | undefined;
check("large-output job starts successfully", !j4.isError && !!j4Id);
if (j4Id) {
  await new Promise((r) => setTimeout(r, 1000));
  const s6 = await call("job_status", { jobId: j4Id });
  check("job full-log cap is 16MB", s6.structured?.job?.logCapped === true);
  check("job retains the true tail after hitting the log cap", s6.structured?.job?.tail?.includes("JOB-CAP-END"));
  const logPath = s6.structured?.job?.logPath as string | undefined;
  if (logPath) check("job log file does not exceed 16MB", (await stat(logPath)).size === 16 * 1024 * 1024);
}

const j5 = await call("bash", { mode: "background", command: "sleep 30", timeout: 1 });
const j5Id = j5.structured?.jobId as string | undefined;
check("background bash does not echo explicit timeout", !j5.isError && !!j5Id && !("timeoutSeconds" in (j5.structured ?? {})));
if (j5Id) {
  await new Promise((r) => setTimeout(r, 1400));
  const s7 = await call("job_status", { jobId: j5Id });
  check("background timeout terminates the job", s7.structured?.job?.status === "exited");
  check("background timeout is recorded", s7.structured?.job?.timeoutSeconds === 1 && s7.structured?.job?.timedOut === true);
}

section("Operations outside the workspace (no sandbox)");
const o1 = await call("write", { path: `${OUT}/file.txt`, content: "outside\n" });
check("write can write outside the workspace", !o1.isError && (await readFile(`${OUT}/file.txt`, "utf8")) === "outside\n");
const o2 = await call("edit", { path: `${OUT}/file.txt`, edits: [{ oldText: "outside", newText: "OUTSIDE" }] });
check("edit can modify outside the workspace", !o2.isError && (await readFile(`${OUT}/file.txt`, "utf8")) === "OUTSIDE\n");
const o3 = await call("read", { path: "/etc/hostname" });
check("read can read outside the workspace (/etc/hostname)", !o3.isError && o3.text.trim().length > 0);
const o4 = await call("write", { path: ".env", content: "SECRET=1" });
check(".env is not specially protected", !o4.isError && (await disk(".env")) === "SECRET=1");
const o5 = await call("write", { path: `${WS}/.pi/extensions/x.ts`, content: "// x\n" });
check(".pi/ is not specially protected", !o5.isError);

// ---------------------------------------------------------------------------
section("Config loading — custom path and timeout invariant");
const CUSTOM_CONFIG = `${SCRATCH}/custom-config.json`;
const CUSTOM_CWD = `${SCRATCH}/custom-cwd`;
await mkdir(CUSTOM_CWD, { recursive: true });
await writeFile(
  CUSTOM_CONFIG,
  JSON.stringify({ defaultCwd: CUSTOM_CWD, limits: { defaultBashTimeoutSeconds: 2, maxBashTimeoutSeconds: 1 } }),
);
const customStore = createConfigStore(CUSTOM_CONFIG);
const customCfg = await customStore.get();
check("createConfigStore(path) reads the supplied path", customCfg.defaultCwd === CUSTOM_CWD);
check("default bash timeout never exceeds the hard limit", customCfg.limits.defaultBashTimeoutSeconds === 1 && customCfg.limits.maxBashTimeoutSeconds === 1);

section("Config hot reload without restarting the process");
const WS2 = `${SCRATCH}/workspace-two`;
await mkdir(WS2, { recursive: true });

const pwd1 = await call("bash", { command: "pwd -P" });
check("initial cwd = original workspace", pwd1.text.includes(WS));

// Rewrite config with a path of different length so both file size and mtime change.
await writeConfig({ defaultCwd: WS2 });
const pwd2 = await call("bash", { command: "pwd -P" });
check("hot reload changes cwd to the new workspace", pwd2.text.includes(WS2) && !pwd2.text.includes(WS));

const hotWrite = await call("write", { path: "hot.txt", content: "hot\n" });
check("relative paths follow the new workspace", !hotWrite.isError && (await exists(`${WS2}/hot.txt`)));

// Malformed config must keep the last valid config instead of falling back to defaults.
await writeFile(CONFIG_PATH, "{ this is not valid JSON");
const pwd3 = await call("bash", { command: "pwd -P" });
check("malformed config preserves the previous valid config", pwd3.text.includes(WS2));

// Restore
await writeConfig({ defaultCwd: WS });
const pwd4 = await call("bash", { command: "pwd -P" });
check("restoring config returns to the original workspace", pwd4.text.includes(WS));

section("SIGHUP forces reload when mtime is unchanged");
// Construct a config whose contents change while size and mtime stay unchanged:
// Use equal-length paths, then pin mtime back to the same whole-second timestamp with utimes.
const WSA = `${SCRATCH}/wsa`;
const WSB = `${SCRATCH}/wsb`;
await mkdir(WSA, { recursive: true });
await mkdir(WSB, { recursive: true });
const pinned = new Date(Math.floor(Date.now() / 1000) * 1000);

await writeConfig({ defaultCwd: WSA });
await utimes(CONFIG_PATH, pinned, pinned);
const a1 = await call("bash", { command: "pwd -P" });
check("setup: cwd = wsa", a1.text.includes(WSA));

await writeConfig({ defaultCwd: WSB });
await utimes(CONFIG_PATH, pinned, pinned); // pin mtime back to the original value; size is unchanged too
const a2 = await call("bash", { command: "pwd -P" });
check("unchanged mtime/size → no reload (still wsa)", a2.text.includes(WSA));

const pid = (transport as any).pid as number | null;
check("server process pid is available", typeof pid === "number" && pid > 0);
if (typeof pid === "number") {
  process.kill(pid, "SIGHUP");
  await new Promise((r) => setTimeout(r, 300));
  const a3 = await call("bash", { command: "pwd -P" });
  check("SIGHUP forced reload changes cwd to wsb", a3.text.includes(WSB));
  const alive = await call("bash", { command: "echo alive" });
  check("SIGHUP does not terminate the process", !alive.isError && alive.text.includes("alive"));
}

section("Path expansion (~/ and $HOME)");
const HOME_DIR = process.env.HOME!;
check("~/x expands", expandPath("~/project") === `${HOME_DIR}/project`);
check("bare ~ expands", expandPath("~") === HOME_DIR);
check("$HOME/x expands", expandPath("$HOME/x") === `${HOME_DIR}/x`);
check("${HOME}/x expands", expandPath("${HOME}/x") === `${HOME_DIR}/x`);
check("absolute path is unchanged", expandPath("/tmp/x") === "/tmp/x");

// End to end: when workspace is "~", bash cwd should resolve to HOME.
await writeConfig({ defaultCwd: "~" });
const tildePwd = await call("bash", { command: "pwd -P" });
check("with workspace='~', bash cwd = HOME", tildePwd.text.includes(HOME_DIR));

section("Missing workspace returns a clear error instead of a misleading spawn error");
await writeConfig({ defaultCwd: "/tmp/definitely-not-here-xyz" });
const missBash = await call("bash", { command: "echo hi" });
console.log(missBash.text);
check("bash reports the missing workspace", missBash.isError && missBash.text.includes("Working directory does not exist"));
check("misleading posix_spawn error is absent", !missBash.text.includes("posix_spawn"));
const missRead = await call("read", { path: "README.md" });
check("relative read returns the same workspace error", missRead.isError && missRead.text.includes("Working directory does not exist"));
const absRead = await call("read", { path: "/etc/hostname" });
check("absolute read still works with an invalid defaultCwd", !absRead.isError && absRead.text.trim().length > 0);
const absWritePath = `${OUT}/bad-cwd-absolute.txt`;
const absWrite = await call("write", { path: absWritePath, content: "absolute\n" });
check("absolute write still works with an invalid defaultCwd", !absWrite.isError && (await readFile(absWritePath, "utf8")) === "absolute\n");
const absEdit = await call("edit", { path: absWritePath, edits: [{ oldText: "absolute", newText: "ABSOLUTE" }] });
check("absolute edit still works with an invalid defaultCwd", !absEdit.isError && (await readFile(absWritePath, "utf8")) === "ABSOLUTE\n");

// Cleanup: restore config
await writeConfig({ defaultCwd: WS });

section("Audit log — do not copy sensitive payloads and keep restrictive permissions");
const auditSecret = "AUDIT_SECRET_DO_NOT_PERSIST_42";
await call("write", { path: `${OUT}/audit-secret.txt`, content: auditSecret });
await call("bash", { command: `printf '%s' '${auditSecret}' >/dev/null` });
const auditPath = `${SCRATCH}/audit.ndjson`;
const auditText = await readFile(auditPath, "utf8");
check("audit does not contain sensitive write/bash payloads", !auditText.includes(auditSecret));
check("audit still records content-hash metadata", auditText.includes("contentHash") && auditText.includes("commandHash"));
const auditCalls = auditText.trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.event === "tool_call");
check("audit PID matches the server process", auditCalls.length > 0 && auditCalls.every((entry) => entry.pid === pid));
check("audit file permissions are 0600", ((await stat(auditPath)).mode & 0o777) === 0o600);

await client.close();
await rm(SCRATCH, { recursive: true, force: true });

console.log(`\n════════ Result: ${pass} passed / ${fail} failed ( ${pass + fail} total)════════`);
process.exit(fail === 0 ? 0 : 1);
