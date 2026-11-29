import { lstat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Config } from "./config.ts";
import { readInputSchema, readOutputSchema } from "./read-tool.ts";
import { toolRead } from "./tools.ts";

const PATH = "/mcp";
const METADATA_PATH = "/.well-known/oauth-protected-resource";
const READ_SCOPE = "mcp:read";
const HOST_SCOPE = "mcp:host";
const FIXTURE = "status.txt";
const FIXTURE_MAX_BODY_BYTES = 64 * 1024;
const HOST_BRIDGE_MAX_BODY_BYTES = 2 * 1024 * 1024;
const loopbackHost = /^(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?$/;
const invalidTokenCodes = new Set([
  "ERR_JWT_INVALID", "ERR_JWT_CLAIM_VALIDATION_FAILED", "ERR_JWT_EXPIRED", "ERR_JWS_INVALID",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED", "ERR_JOSE_ALG_NOT_ALLOWED", "ERR_JOSE_NOT_SUPPORTED", "ERR_JWKS_NO_MATCHING_KEY",
]);

type Env = Readonly<Record<string, string | undefined>>;
interface HttpConfig {
  resource: URL;
  issuer: string;
  jwks: URL;
  clientId: string;
  subjects: ReadonlySet<string>;
  origins: ReadonlySet<string>;
  listen: "127.0.0.1" | "0.0.0.0";
  port: number;
  bridgeSocket?: string;
}

function required(env: Env, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`${key} is required`);
  return value;
}

function httpsUrl(value: string, key: string): URL {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || /[?#]/.test(value)) {
    throw new Error(`${key} must be a HTTPS URL without credentials, query or fragment`);
  }
  return url;
}

const csv = (s: string) => s.split(",").map((v) => v.trim()).filter(Boolean);

export function loadHttpConfig(env: Env = process.env): HttpConfig {
  const resourceValue = required(env, "MCP_RESOURCE_URL");
  const resource = httpsUrl(resourceValue, "MCP_RESOURCE_URL");
  if (resource.href !== resourceValue || resource.pathname !== PATH) throw new Error("MCP_RESOURCE_URL must be the canonical /mcp endpoint");
  const issuer = required(env, "MCP_ISSUER");
  httpsUrl(issuer, "MCP_ISSUER");
  const jwks = httpsUrl(required(env, "MCP_JWKS_URI"), "MCP_JWKS_URI");
  const clientId = required(env, "MCP_CLIENT_ID");
  const subjects = new Set(csv(required(env, "MCP_ALLOWED_SUBJECTS")));
  if (!subjects.size || [...subjects].some((s) => /[\s\x00-\x1f]/.test(s) || s.length > 255)) throw new Error("MCP_ALLOWED_SUBJECTS is invalid");
  const origins = new Set([resource.origin]);
  for (const origin of csv(env.MCP_ALLOWED_ORIGINS ?? "")) {
    if (httpsUrl(origin, "MCP_ALLOWED_ORIGINS").origin !== origin) throw new Error("Origins must be exact HTTPS origins");
    origins.add(origin);
  }
  const listen = env.MCP_BIND_HOST ?? "127.0.0.1";
  if (listen !== "127.0.0.1" && listen !== "0.0.0.0") throw new Error("Invalid MCP_BIND_HOST");
  const port = Number(env.MCP_BIND_PORT ?? 8091);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid MCP_BIND_PORT");
  if (env.MCP_JWT_ALG && env.MCP_JWT_ALG !== "RS256") throw new Error("This HTTP entrypoint requires RS256 access tokens");
  const bridgeSocket = env.CODE_MCP_HOST_BRIDGE_SOCKET;
  if (bridgeSocket !== undefined && (!isAbsolute(bridgeSocket) || resolve(bridgeSocket) !== bridgeSocket || subjects.size !== 1)) {
    throw new Error("Host-tool mode requires an absolute Unix socket path and exactly one approved subject");
  }
  return { resource, issuer, jwks, clientId, subjects, origins, listen, port, bridgeSocket };
}

type Auth = "read" | "host" | "absent" | "invalid" | "forbidden" | "scope" | "unavailable";

async function authorize(request: Request, cfg: HttpConfig, keys: JWTVerifyGetKey): Promise<Auth> {
  const header = request.headers.get("Authorization");
  if (header === null) return "absent";
  const token = header.length <= 8200 ? /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(header)?.[1] : undefined;
  if (!token) return "invalid";
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer: cfg.issuer, audience: cfg.resource.href, typ: "at+jwt", algorithms: ["RS256"],
      requiredClaims: ["sub", "client_id", "exp", "iat"], maxTokenAge: 15 * 60, clockTolerance: 5,
    });
    if (payload.client_id !== cfg.clientId || typeof payload.sub !== "string" || !cfg.subjects.has(payload.sub)) return "forbidden";
    const scopes = typeof payload.scope === "string" ? payload.scope.split(/\s+/) : [];
    if (cfg.bridgeSocket && scopes.includes(HOST_SCOPE)) return "host";
    return scopes.includes(READ_SCOPE) ? "read" : "scope";
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    return code && invalidTokenCodes.has(code) ? "invalid" : "unavailable";
  }
}

export function createFixtureConfig(fixtureDir: string): Config {
  return {
    defaultCwd: fixtureDir,
    limits: {
      maxLines: 2000,
      maxBytes: 50 * 1024,
      maxWriteBytes: 1024 * 1024,
      maxImageBytes: 5 * 1024 * 1024,
      defaultBashTimeoutSeconds: 100,
      maxBashTimeoutSeconds: 110,
    },
    ssh: { idleTimeoutSeconds: 600, connectTimeoutSeconds: 10, maxSessions: 8 },
    auditFile: "",
  };
}

function publicServer(fixtureConfig: Config): McpServer {
  const server = new McpServer({ name: "code-mcp", version: "0.1.0" }, {
    instructions: `This is a connection test. The original read tool can only read ${FIXTURE}; no other tools or targets are available here.`,
  });
  server.registerTool("read", {
    description: `Read the approved connection-test file ${FIXTURE}. Do not pass target.`,
    inputSchema: readInputSchema, outputSchema: readOutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    if (args.path !== FIXTURE || args.target !== undefined) {
      return { content: [{ type: "text", text: `Only ${FIXTURE} without an SSH target is allowed.` }], isError: true };
    }
    try {
      // Never pass caller-controlled path or target into the original implementation.
      const file = await lstat(join(fixtureConfig.defaultCwd, FIXTURE));
      if (!file.isFile() || file.size > 4096) throw new Error("Invalid fixture");
      const result = await toolRead({ cfg: fixtureConfig, cwd: fixtureConfig.defaultCwd }, {
        path: FIXTURE, offset: args.offset, limit: args.limit,
      });
      return { ...result };
    } catch {
      return { content: [{ type: "text", text: "Test file unavailable." }], isError: true };
    }
  });
  return server;
}

export function createHttpGateway(cfg: HttpConfig, fixtureConfig: Config, keys: JWTVerifyGetKey = createRemoteJWKSet(cfg.jwks, {
  timeoutDuration: 3000, cooldownDuration: 30_000, cacheMaxAge: 300_000,
})): (request: Request) => Promise<Response> {
  const resourceMetadata = `${METADATA_PATH}${PATH}`;
  const metadataUrl = new URL(resourceMetadata, cfg.resource.origin).href;
  const challenge = `Bearer resource_metadata="${metadataUrl}", scope="${cfg.bridgeSocket ? HOST_SCOPE : READ_SCOPE}"`;
  let requests = 0;
  return async (request) => {
    const url = new URL(request.url);
    const host = (request.headers.get("Host") ?? url.host).toLowerCase();
    const localHost = loopbackHost.test(host);
    if (!localHost && host !== cfg.resource.host) return Response.json({ error: "wrong_host" }, { status: 421 });
    const origin = request.headers.get("Origin");
    if (origin !== null && !cfg.origins.has(origin)) return Response.json({ error: "origin_not_allowed" }, { status: 403 });
    const finish = (response: Response): Response => {
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      headers.set("X-Content-Type-Options", "nosniff");
      headers.append("Vary", "Origin");
      if (origin !== null) {
        headers.set("Access-Control-Allow-Origin", origin);
        headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, MCP-Protocol-Version");
        headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Protocol-Version");
      }
      return new Response(request.method === "HEAD" ? null : response.body, { status: response.status, headers });
    };
    const json = (status: number, body: object, headers?: Record<string, string>) => finish(Response.json(body, { status, headers }));
    if (url.pathname === "/healthz" && localHost && request.method === "GET") {
      if (cfg.bridgeSocket) {
        const ready = await fetch("http://localhost/healthz", { unix: cfg.bridgeSocket, redirect: "error", signal: AbortSignal.timeout(2000) })
          .then((r) => r.status === 204, () => false);
        if (!ready) return json(503, { error: "host_bridge_unavailable" });
      }
      return json(200, { status: "ok" });
    }
    const metadata = url.pathname === METADATA_PATH || url.pathname === resourceMetadata;
    if (!metadata && url.pathname !== PATH) return json(404, { error: "not_found" });
    if (request.method === "OPTIONS" && origin !== null) return finish(new Response(null, { status: 204 }));
    if (metadata) {
      if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
      return json(200, { resource: cfg.resource.href, authorization_servers: [cfg.issuer],
        scopes_supported: cfg.bridgeSocket ? [HOST_SCOPE, READ_SCOPE] : [READ_SCOPE],
        bearer_methods_supported: ["header"], resource_name: "code-mcp" });
    }
    if (requests >= 16) return json(503, { error: "busy" }, { "Retry-After": "2" });
    requests++;
    try {
      const auth = await authorize(request, cfg, keys);
      switch (auth) {
        case "absent": return json(401, { error: "unauthorized" }, { "WWW-Authenticate": challenge });
        case "invalid": return json(401, { error: "unauthorized" }, { "WWW-Authenticate": `${challenge}, error="invalid_token"` });
        case "forbidden": return json(403, { error: "forbidden" });
        case "scope": return json(403, { error: "insufficient_scope" }, { "WWW-Authenticate": `${challenge}, error="insufficient_scope"` });
        case "unavailable": return json(503, { error: "authorization_unavailable" }, { "Retry-After": "5" });
        case "read": case "host": break;
      }
      if (request.method !== "POST") return json(405, { error: "method_not_allowed" }, { Allow: "POST" });
      if (auth === "host" && cfg.bridgeSocket) {
        // Forward only MCP framing, never Authorization, cookies, Origin or forwarded identity headers.
        const headers = new Headers();
        for (const name of ["Accept", "Content-Type", "MCP-Protocol-Version"]) {
          const value = request.headers.get(name);
          if (value !== null) headers.set(name, value);
        }
        try {
          return finish(await fetch("http://localhost/mcp", {
            unix: cfg.bridgeSocket, method: "POST", headers, body: await request.arrayBuffer(),
            redirect: "error", signal: AbortSignal.timeout(120_000),
          }));
        } catch (error) {
          console.error("[code-mcp-http] host bridge request failed:", error instanceof Error ? error.message : String(error));
          return json(503, { error: "host_bridge_unavailable" });
        }
      }
      const server = publicServer(fixtureConfig);
      try {
        const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
        await server.connect(transport);
        return finish(await transport.handleRequest(request));
      } finally { await server.close(); }
    } catch (error) {
      console.error("[code-mcp-http] internal error:", error instanceof Error ? error.message : String(error));
      return json(500, { error: "internal_error" });
    } finally { requests--; }
  };
}

if (import.meta.main) {
  const cfg = loadHttpConfig();
  const fixtureDir = resolve(import.meta.dir, "../fixtures/http");
  const fixture = await lstat(join(fixtureDir, FIXTURE));
  if (!fixture.isFile() || fixture.size > 4096) throw new Error("Expected a small regular test fixture");
  const fixtureConfig = createFixtureConfig(fixtureDir);
  const server = Bun.serve({ hostname: cfg.listen, port: cfg.port, idleTimeout: cfg.bridgeSocket ? 125 : 10,
    maxRequestBodySize: cfg.bridgeSocket ? HOST_BRIDGE_MAX_BODY_BYTES : FIXTURE_MAX_BODY_BYTES, fetch: createHttpGateway(cfg, fixtureConfig) });
  console.info(`[code-mcp-http] ready on ${server.hostname}:${server.port}`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void server.stop());
}
