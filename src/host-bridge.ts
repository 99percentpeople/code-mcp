import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

// This listener is private to the host user and the authenticated gateway. Never bind it to TCP.
export function hostBridgeHandler(client: Client): (request: Request) => Promise<Response> {
  return async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz" && request.method === "GET") return new Response(null, { status: 204 });
    if (pathname !== "/mcp") return new Response(null, { status: 404 });
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const server = new Server(client.getServerVersion() ?? { name: "code-mcp", version: "0.1.0" }, {
      capabilities: { tools: {} }, instructions: client.getInstructions(),
    });
    server.setRequestHandler(ListToolsRequestSchema, ({ params }) => client.listTools(params));
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => client.callTool(
      { name: params.name, arguments: params.arguments }, CallToolResultSchema,
      { timeout: 115_000 },
    ));
    try {
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await server.connect(transport);
      return await transport.handleRequest(request);
    } catch (error) {
      console.error("[code-mcp-host-bridge] request failed:", error instanceof Error ? error.message : String(error));
      return Response.json({ error: "host_bridge_error" }, { status: 502 });
    } finally { await server.close(); }
  };
}

if (import.meta.main) {
  const socket = process.env.CODE_MCP_HOST_BRIDGE_SOCKET;
  if (!socket || !isAbsolute(socket) || resolve(socket) !== socket) throw new Error("Set an absolute private Unix socket path");
  const directory = dirname(socket);
  await mkdir(directory, { mode: 0o700 }).catch((e) => { if (e?.code !== "EEXIST") throw e; });
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700) {
    throw new Error("The host bridge directory must be owned by the process user and have mode 0700");
  }
  const existing = await lstat(socket).catch((e) => {
    if (e?.code !== "ENOENT") throw e;
    return null;
  });
  if (existing) {
    if (!existing.isSocket() || existing.uid !== dir.uid) throw new Error("Refusing to replace an unexpected file at the bridge socket");
    const busy = await fetch("http://localhost/healthz", { unix: socket, signal: AbortSignal.timeout(500) }).then(() => true, () => false);
    if (busy) throw new Error("A host bridge is already serving the socket");
    await unlink(socket);
  }

  const client = new Client({ name: "code-mcp-host-bridge", version: "0.1.0" });
  // The private child receives its normal host configuration, not gateway OAuth settings.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--no-env-file", resolve(import.meta.dir, "index.ts")],
    cwd: process.cwd(),
    env: Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) =>
      typeof value === "string" && (key === "SSH_AUTH_SOCK" || key === "XDG_RUNTIME_DIR" ||
        (key.startsWith("CODE_MCP_") && key !== "CODE_MCP_HOST_BRIDGE_SOCKET")) ? [[key, value] as const] : [])),
  });
  await client.connect(transport);
  await client.listTools();
  const handle = hostBridgeHandler(client);
  const server = Bun.serve({ unix: socket, maxRequestBodySize: 2 * 1024 * 1024, fetch: (request, local) => {
    local.timeout(request, 125);
    return handle(request);
  } });
  await chmod(socket, 0o600);
  let stopping = false;
  client.onclose = () => { if (!stopping) process.exit(1); };
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => {
    stopping = true;
    void server.stop(true);
    void client.close().finally(() => process.exit(0));
  });
  console.info("[code-mcp-host-bridge] ready on private Unix socket");
}
