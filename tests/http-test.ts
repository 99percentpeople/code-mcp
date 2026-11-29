import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { loadConfig } from "../src/config.ts";
import { hostBridgeHandler } from "../src/host-bridge.ts";
import { createFixtureConfig, createHttpGateway, loadHttpConfig } from "../src/http.ts";

const env = {
  MCP_RESOURCE_URL: "https://mcp.example.test/mcp",
  MCP_ISSUER: "https://issuer.example.test/",
  MCP_JWKS_URI: "https://issuer.example.test/jwks.json",
  MCP_ALLOWED_SUBJECTS: "owner",
  MCP_CLIENT_ID: "example-web",
  MCP_ALLOWED_ORIGINS: "https://gemini.google.com",
};
const fixture = resolve(import.meta.dir, "../fixtures/http");
let endpoint: URL;
let stop: () => Promise<void>;
let privateKey: CryptoKey;
let verifyWith: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const keypair = await generateKeyPair("RS256", { extractable: true });
  privateKey = keypair.privateKey;
  verifyWith = createLocalJWKSet({ keys: [{ ...await exportJWK(keypair.publicKey), alg: "RS256", kid: "test" }] });
  const fixtureConfig = createFixtureConfig(fixture);
  const gateway = createHttpGateway(loadHttpConfig(env), fixtureConfig, verifyWith);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: gateway });
  endpoint = new URL("/mcp", server.url);
  stop = () => server.stop(true);
});
afterAll(async () => { await stop?.(); });

function token(claims: JWTPayload = {}, typ = "at+jwt"): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: env.MCP_ISSUER, aud: env.MCP_RESOURCE_URL, client_id: env.MCP_CLIENT_ID, sub: "owner",
    iat: now, exp: now + 300, scope: "mcp:read", ...claims })
    .setProtectedHeader({ alg: "RS256", typ, kid: "test" }).sign(privateKey);
}

test("HTTP config is fail-closed and the challenge advertises Gemini's original resource", async () => {
  for (const name of ["MCP_CLIENT_ID", "MCP_JWKS_URI", "MCP_ALLOWED_SUBJECTS"]) {
    expect(() => loadHttpConfig({ ...env, [name]: "" })).toThrow(name);
  }
  expect(() => loadHttpConfig({ ...env, MCP_ALLOWED_SUBJECTS: "owner,other", CODE_MCP_HOST_BRIDGE_SOCKET: "/run/private.sock" })).toThrow("exactly one approved subject");
  expect(() => loadHttpConfig({ ...env, CODE_MCP_HOST_BRIDGE_SOCKET: "relative.sock" })).toThrow("absolute Unix socket");
  for (const method of ["GET", "HEAD", "POST"]) {
    const response = await fetch(endpoint, { method });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(`${env.MCP_RESOURCE_URL.replace(/\/mcp$/, "")}/.well-known/oauth-protected-resource/mcp`);
  }
  for (const suffix of ["", "/mcp"]) {
    const url = new URL(`/.well-known/oauth-protected-resource${suffix}`, endpoint);
    const resp = await fetch(url);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ resource: env.MCP_RESOURCE_URL, scopes_supported: ["mcp:read"], authorization_servers: [env.MCP_ISSUER] });
    expect((await fetch(url, { method: "HEAD" })).status).toBe(200);
  }
  expect((await fetch(endpoint, { headers: { Origin: "https://untrusted.example.test" } })).status).toBe(403);
  expect((await fetch(endpoint, { method: "OPTIONS", headers: { Origin: "https://gemini.google.com" } })).status).toBe(204);
});

test("HTTP rejects invalid tokens and tokens without the exact user, issuer, client and scope", async () => {
  const cases: [number, string][] = [[401, "not-valid"], [401, await token({}, "JWT")], [401, await token({ exp: 1 })],
    [401, await token({ aud: "https://other.example.test/mcp" })], [401, await token({ iss: "https://other.example.test/" })],
    [403, await token({ client_id: "different" })], [403, await token({ sub: "different" })], [403, await token({ scope: "openid" })]];
  for (const [status, t] of cases) {
    expect((await fetch(endpoint, { method: "POST", headers: { Authorization: `Bearer ${t}` } })).status).toBe(status);
  }
});

test("authenticated HTTP exposes only the original read tool on the baked-in fixture", async () => {
  const client = new Client({ name: "http-test", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { Authorization: `Bearer ${await token()}`, Origin: "https://gemini.google.com" } },
    }));
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["read"]);
    expect(tools[0]?.annotations?.readOnlyHint).toBe(true);
    const result = await client.callTool({ name: "read", arguments: { path: "status.txt", limit: 1 } });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ text: expect.stringContaining("code-mcp HTTPS connection test OK.") });
    for (const args of [{ path: "config.json" }, { path: "../status.txt" }, { path: "/etc/passwd" }, { path: "status.txt", target: "fixture-target" }]) {
      expect((await client.callTool({ name: "read", arguments: args })).isError).toBe(true);
    }
  } finally { await client.close(); }
});

test("approved HTTP login reaches the same six stdio tools through the private Unix socket", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-mcp-bridge-test-"));
  const socket = join(root, "mcp.sock");
  const configPath = join(root, "config.json");
  await writeFile(configPath, JSON.stringify({ defaultCwd: root, auditFile: join(root, "audit.ndjson") }));
  const upstream = new Client({ name: "bridge-test-host", version: "1" });
  const web = new Client({ name: "bridge-test-web", version: "1" });
  let local: Bun.Server<undefined> | undefined;
  let outer: Bun.Server<undefined> | undefined;
  let forwards = 0;
  try {
    await upstream.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--no-env-file", resolve(import.meta.dir, "../src/index.ts")], cwd: root, stderr: "pipe",
      env: { CODE_MCP_CONFIG: configPath, XDG_RUNTIME_DIR: root },
    }));
    await upstream.listTools();
    const bridge = hostBridgeHandler(upstream);
    local = Bun.serve({ unix: socket, fetch: (request) => {
      forwards++;
      if (request.headers.has("Authorization") || request.headers.has("Cookie")) {
        return new Response("Gateway forwarded private headers", { status: 500 });
      }
      return bridge(request);
    } });
    const fixtureConfig = { ...await loadConfig({ path: configPath }), defaultCwd: fixture };
    outer = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch: createHttpGateway(loadHttpConfig({ ...env, CODE_MCP_HOST_BRIDGE_SOCKET: socket }), fixtureConfig, verifyWith),
    });
    const addr = new URL("/mcp", outer.url);
    const challenge = await fetch(addr, { method: "POST" });
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("www-authenticate")).toContain('scope="mcp:host"');
    const wrongUser = await token({ sub: "other", scope: "mcp:host" });
    expect((await fetch(addr, { method: "POST", headers: { Authorization: `Bearer ${wrongUser}` } })).status).toBe(403);
    const stale = new Client({ name: "previous-read-only-connection", version: "1" });
    try {
      await stale.connect(new StreamableHTTPClientTransport(addr, { requestInit: {
        headers: { Authorization: `Bearer ${await token()}` },
      } }));
      expect((await stale.listTools()).tools.map(({ name }) => name)).toEqual(["read"]);
      expect((await stale.callTool({ name: "bash", arguments: { command: "printf should-not-run" } })).isError).toBe(true);
    } finally { await stale.close(); }
    expect(forwards).toBe(0);
    const hostToken = await token({ scope: "mcp:host" });
    await web.connect(new StreamableHTTPClientTransport(addr, { requestInit: {
      headers: { Authorization: `Bearer ${hostToken}`, Cookie: "fixture=not-forwarded" },
    } }));
    const { tools } = await web.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["bash", "edit", "job_send", "job_status", "read", "write"]);
    expect(tools.find((tool) => tool.name === "read")?.inputSchema.properties).toHaveProperty("target");
    expect((await web.callTool({ name: "write", arguments: { path: "test.txt", content: "before\n" } })).isError).not.toBe(true);
    expect((await web.callTool({ name: "edit", arguments: { path: "test.txt", edits: [{ oldText: "before", newText: "after" }] } })).isError).not.toBe(true);
    const result = await web.callTool({ name: "read", arguments: { path: "test.txt" } });
    expect(result.structuredContent).toMatchObject({ text: expect.stringContaining("after") });
    const command = await web.callTool({ name: "bash", arguments: { command: "printf bridge-ok" } });
    expect(command.structuredContent).toMatchObject({ output: expect.stringContaining("bridge-ok") });
    const job = await web.callTool({ name: "bash", arguments: { command: "read line; printf '%s' \"$line\"", mode: "background", timeout: 4 } });
    const id = (job.structuredContent as { jobId?: string } | undefined)?.jobId;
    expect(typeof id).toBe("string");
    expect((await web.callTool({ name: "job_send", arguments: { jobId: id, data: "fixture-line\n" } })).isError).not.toBe(true);
    expect((await web.callTool({ name: "job_status", arguments: { jobId: id } })).isError).not.toBe(true);
    expect(forwards).toBeGreaterThan(0);
    await local.stop(true);
    local = undefined;
    expect((await fetch(addr, { method: "POST", headers: { Authorization: `Bearer ${hostToken}` } })).status).toBe(503);
  } finally {
    await web.close();
    await outer?.stop(true);
    await local?.stop(true);
    await upstream.close();
    await rm(root, { recursive: true, force: true });
  }
});
