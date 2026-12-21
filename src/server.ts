import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ZodRawShape } from "zod";
import { AuditLog } from "./audit.js";
import { ClientStore, type ClientIdentity } from "./auth.js";
import { registerReadPrompts } from "./prompts/read.js";
import { ERR_TIER_FORBIDDEN, TierForbiddenError, ToolRegistry, type Tier } from "./tiers.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  name: string;
  version: string;
};

export const SERVER_NAME = pkg.name;
export const SERVER_VERSION = pkg.version;

export const STDIO_IDENTITY: ClientIdentity = { client: "stdio", tier: "read" };

export interface ServerContext {
  identity: ClientIdentity;
  audit: AuditLog;
  registry: ToolRegistry;
}

export interface CreateMcpServerOptions {
  identity?: ClientIdentity;
  audit?: AuditLog;
  registry?: ToolRegistry;
  registerTools?: (server: McpServer, context: ServerContext) => void;
}

export interface TieredToolDefinition {
  name: string;
  description: string;
  tier: Tier;
  inputSchema?: ZodRawShape;
  handler: (
    args: Record<string, unknown>,
    context: ServerContext,
  ) => CallToolResult | Promise<CallToolResult>;
}

function resultOutcome(result: CallToolResult): string {
  if (!result.isError) return "ok";
  const firstText = result.content?.find((item) => item.type === "text");
  if (!firstText || firstText.type !== "text") return "error";
  try {
    const parsed: unknown = JSON.parse(firstText.text);
    if (typeof parsed === "object" && parsed !== null && "code" in parsed) {
      const code = (parsed as { code?: unknown }).code;
      if (typeof code === "string" && code.startsWith("ERR_")) return code;
    }
  } catch {
    // Non-JSON error content still records as a generic error outcome.
  }
  return "error";
}

export function registerTieredTool(
  server: McpServer,
  context: ServerContext,
  definition: TieredToolDefinition,
): void {
  context.registry.register(definition.name, definition.tier);
  const run = async (rawArgs: unknown): Promise<CallToolResult> => {
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    let outcome = "error";
    try {
      context.registry.require(definition.name, context.identity.tier);
      const result = await definition.handler(args, context);
      outcome = resultOutcome(result);
      return result;
    } catch (err) {
      if (err instanceof TierForbiddenError) {
        outcome = ERR_TIER_FORBIDDEN;
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                code: ERR_TIER_FORBIDDEN,
                tool: err.tool,
                required_tier: err.required,
                caller_tier: err.callerTier,
                message: err.message,
              }),
            },
          ],
        };
      }
      throw err;
    } finally {
      context.audit.record({
        caller: context.identity.client,
        tier: context.identity.tier,
        tool: definition.name,
        args,
        outcome,
      });
    }
  };
  const { inputSchema } = definition;
  server.registerTool(
    definition.name,
    { description: definition.description, ...(inputSchema ? { inputSchema } : {}) },
    inputSchema ? run : () => run({}),
  );
}

export function createMcpServer(options: CreateMcpServerOptions = {}): McpServer {
  const identity = options.identity ?? STDIO_IDENTITY;
  const audit = options.audit ?? AuditLog.fromEnv();
  const registry = options.registry ?? new ToolRegistry();
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const context: ServerContext = { identity, audit, registry };
  registerReadPrompts(server, identity.tier);
  options.registerTools?.(server, context);
  return server;
}

export function loadClientsFromEnv(env: NodeJS.ProcessEnv = process.env): ClientStore {
  const file = env.MCP_CLIENTS_FILE;
  if (!file) {
    throw new Error("node-red-flow-mcp: MCP_CLIENTS_FILE is required to start the HTTP transport");
  }
  return ClientStore.loadFile(file);
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  clients: ClientStore,
  audit: AuditLog,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (req.method === "GET" && url.pathname === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        status: "ok",
        name: SERVER_NAME,
        version: SERVER_VERSION,
        transport: "http",
      }),
    );
    return;
  }

  if (url.pathname !== "/mcp") {
    res.writeHead(404).end();
    return;
  }

  const MAX_BODY_BYTES = 1024 * 1024;

  const identity = clients.authorizeRequest(req);
  if (!identity) {
    res
      .writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": 'Bearer realm="mcp"',
      })
      .end(JSON.stringify({ error: "unauthorized", message: "missing or invalid bearer token" }));
    return;
  }

  const server = createMcpServer({ identity, audit });
  // Stateless transport, one per request (same shape as chit's /mcp):
  // sessionIdGenerator undefined means no session id is handed out.
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on("close", () => void server.close());
  await server.connect(transport);

  let body: unknown;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413, { "content-type": "text/plain", connection: "close" }).end("payload too large");
        req.destroy();
        return;
      }
      chunks.push(buf);
    }
    body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
  } catch {
    res.writeHead(400).end("invalid json");
    return;
  }
  await transport.handleRequest(req, res, body);
}

export async function startHttpServer(port = Number(process.env.PORT ?? 3000)): Promise<Server> {
  const clients = loadClientsFromEnv();
  const audit = AuditLog.fromEnv();
  const http = createServer((req, res) => {
    handle(req, res, clients, audit).catch((err: unknown) => {
      console.error("node-red-flow-mcp: request failed:", err);
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" }).end("internal error");
      else res.destroy();
    });
  });

  return new Promise((resolve, reject) => {
    http.on("error", (err) => reject(err));
    http.listen(port, () => {
      const address = http.address();
      const bound = typeof address === "object" && address ? address.port : port;
      console.log(`node-red-flow-mcp: listening on :${bound} (/mcp, /healthz)`);
      resolve(http);
    });
  });
}

export async function startStdio(): Promise<void> {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
}
