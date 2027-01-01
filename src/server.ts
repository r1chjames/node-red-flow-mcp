import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z, type ZodRawShape } from "zod";
import { AuditLog, hashArgs } from "./audit.js";
import { ClientStore, type ClientIdentity } from "./auth.js";
import { warnUnresolvedProtectedFlows } from "./config/protected.js";
import { connectionFromEnv } from "./nodered/connection.js";
import { registerAuthoringPrompts } from "./prompts/authoring.js";
import { registerHygienePrompts } from "./prompts/hygiene.js";
import { registerReadPrompts } from "./prompts/read.js";
import { ERR_TIER_FORBIDDEN, isTier, TierForbiddenError, ToolRegistry, type Tier } from "./tiers.js";
import { stopSharedDraftStore } from "./draft/store.js";
import { stopSharedCommsClient } from "./tools/comms.js";
import { errorResult } from "./tools/shared.js";
import { shutdown } from "./shutdown.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  name: string;
  version: string;
};

export const ERR_SCHEMA_VALIDATION = "ERR_SCHEMA_VALIDATION";

export const SERVER_NAME = pkg.name;
export const SERVER_VERSION = pkg.version;

export const STDIO_IDENTITY: ClientIdentity = { client: "stdio", tier: "read" };

/** stdio has no token, so a write tier must be granted with MCP_STDIO_TIER. */
export function stdioIdentityFromEnv(env: NodeJS.ProcessEnv = process.env): ClientIdentity {
  const tier = env.MCP_STDIO_TIER?.trim() || STDIO_IDENTITY.tier;
  if (!isTier(tier)) {
    throw new Error("node-red-flow-mcp: MCP_STDIO_TIER must be one of read, stage, deploy, admin");
  }
  return { ...STDIO_IDENTITY, tier };
}

const WRITE_TIERS = new Set<Tier>(["deploy", "admin"]);

export interface ServerContext {
  identity: ClientIdentity;
  audit: AuditLog;
  registry: ToolRegistry;
}

export interface ToolRegistrar {
  registerTool(definition: TieredToolDefinition): void;
}

export interface CreateMcpServerOptions {
  identity?: ClientIdentity;
  audit?: AuditLog;
  registry?: ToolRegistry;
  registerTools?: RegisterTools;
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
  if (!result.isError) {
    // A deploy that settles as failed is a successful call but not an ok outcome.
    const text = result.content?.find((item) => item.type === "text");
    if (text && text.type === "text") {
      try {
        const parsed: unknown = JSON.parse(text.text);
        // Only a settled deploy result carries both deploy_id and status.
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          (parsed as { status?: unknown }).status === "failed" &&
          "deploy_id" in parsed
        ) {
          return "failed";
        }
      } catch {
        // Non-JSON success content still records as ok.
      }
    }
    return "ok";
  }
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

function registerTieredTool(
  server: McpServer,
  context: ServerContext,
  definition: TieredToolDefinition,
): void {
  context.registry.register(definition.name, definition.tier);
  const validate = definition.inputSchema ? z.object(definition.inputSchema).strict() : undefined;
  // The SDK parses declared input schemas before invoking the callback, which would
  // turn a forbidden caller's malformed args into a schema error instead of a tier
  // refusal. Register permissively and enforce tier, audit and zod validation here.
  const permissiveSchema = z.object({}).passthrough();
  const run = async (rawArgs: unknown): Promise<CallToolResult> => {
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    let argsHash: string | undefined;
    let outcome = "error";
    let result: CallToolResult | undefined;
    let thrown: unknown;
    let didThrow = false;
    // deploy/admin writes record an intent first and refuse if the audit log is
    // unavailable, so even a crash or kill during the call still leaves a trace.
    const runHandler = async (handlerArgs: Record<string, unknown>): Promise<void> => {
      if (WRITE_TIERS.has(definition.tier)) {
        try {
          context.audit.record({
            caller: context.identity.client,
            tier: context.identity.tier,
            tool: definition.name,
            args,
            argsHash,
            outcome: "intent",
          });
        } catch {
          outcome = "audit_unavailable";
          result = errorResult({
            error: "audit_unavailable",
            tool: definition.name,
            message: `audit log unavailable: refusing ${definition.tier} tool "${definition.name}"`,
          });
          return;
        }
      }
      result = await shutdown.track(Promise.resolve(definition.handler(handlerArgs, context)));
      outcome = resultOutcome(result);
    };

    try {
      context.registry.require(definition.name, context.identity.tier);
      // Hashed before the handler runs so a handler mutating its args cannot change the audit hash.
      try {
        argsHash = hashArgs(args);
      } catch {
        argsHash = hashArgs("[unhashable]");
      }
      if (validate) {
        const parsed = validate.safeParse(args);
        if (!parsed.success) {
          outcome = ERR_SCHEMA_VALIDATION;
          result = errorResult({
            code: ERR_SCHEMA_VALIDATION,
            tool: definition.name,
            message: `invalid arguments for tool "${definition.name}"`,
            issues: parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
          });
        } else {
          await runHandler(parsed.data);
        }
      } else {
        await runHandler(args);
      }
    } catch (err) {
      if (err instanceof TierForbiddenError) {
        outcome = ERR_TIER_FORBIDDEN;
        result = errorResult({
          code: ERR_TIER_FORBIDDEN,
          tool: err.tool,
          required_tier: err.required,
          caller_tier: err.callerTier,
          message: err.message,
        });
      } else {
        didThrow = true;
        thrown = err;
      }
    }

    try {
      context.audit.record({
        caller: context.identity.client,
        tier: context.identity.tier,
        tool: definition.name,
        args,
        argsHash,
        outcome,
      });
    } catch (err) {
      // A failed audit write must never mask the tool's own result.
      console.error("node-red-flow-mcp: audit write failed:", err);
    }

    if (didThrow) throw thrown;
    if (result === undefined) {
      throw new Error(`tool "${definition.name}" produced no result`);
    }
    return result;
  };
  server.registerTool(
    definition.name,
    { description: definition.description, inputSchema: permissiveSchema },
    run,
  );
}

export function createMcpServer(options: CreateMcpServerOptions = {}): McpServer {
  const identity = options.identity ?? STDIO_IDENTITY;
  const audit = options.audit ?? AuditLog.fromEnv();
  const registry = options.registry ?? new ToolRegistry();
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const context: ServerContext = { identity, audit, registry };
  const advertised: Array<{ name: string; description: string; inputSchema?: ZodRawShape }> = [];
  const registrar: ToolRegistrar = {
    registerTool: (definition) => {
      advertised.push({
        name: definition.name,
        description: definition.description,
        inputSchema: definition.inputSchema,
      });
      registerTieredTool(server, context, definition);
    },
  };
  registerReadPrompts(server, identity.tier);
  registerAuthoringPrompts(server, identity.tier);
  registerHygienePrompts(server, identity.tier);
  options.registerTools?.(registrar, context);
  // The SDK runtime keeps the permissive schema so tier refusal happens before zod
  // validation, but tools/list must advertise each tool's declared input schema.
  if (advertised.length > 0) {
    server.server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: advertised.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema
          ? (z.toJSONSchema(z.object(tool.inputSchema).strict(), {
              target: "draft-07",
              io: "input",
            }) as { type: "object" } & Record<string, unknown>)
          : { type: "object" as const },
      })),
    }));
  }
  return server;
}

/** Clients come from MCP_CLIENTS_FILE, or from MCP_TOKEN when there is just one. */
export function loadClientsFromEnv(env: NodeJS.ProcessEnv = process.env): ClientStore {
  const file = env.MCP_CLIENTS_FILE?.trim();
  const token = env.MCP_TOKEN?.trim();
  if (file && token) {
    throw new Error("node-red-flow-mcp: set MCP_CLIENTS_FILE or MCP_TOKEN, not both");
  }
  if (file) return ClientStore.loadFile(file);
  if (!token) {
    throw new Error(
      "node-red-flow-mcp: the HTTP transport needs client tokens; set MCP_TOKEN for one client or MCP_CLIENTS_FILE for several",
    );
  }
  const tier = env.MCP_TOKEN_TIER?.trim() || "read";
  if (!isTier(tier)) {
    throw new Error("node-red-flow-mcp: MCP_TOKEN_TIER must be one of read, stage, deploy, admin");
  }
  return new ClientStore([{ token, client: "default", tier }]);
}

type RegisterTools = (registrar: ToolRegistrar, context: ServerContext) => void;

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  clients: ClientStore,
  audit: AuditLog,
  registerTools?: RegisterTools,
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

  if (shutdown.shuttingDown) {
    res
      .writeHead(503, { "content-type": "application/json", connection: "close" })
      .end(JSON.stringify({ error: "shutting_down", message: "sidecar is shutting down" }));
    return;
  }

  const MAX_BODY_BYTES = 1024 * 1024;

  const identity = clients.authorizeRequest(req);
  if (!identity) {
    // Rejected authentication is recorded, with no token material in the record.
    try {
      audit.record({
        caller: "unauthenticated",
        tier: "none",
        tool: "http",
        args: {},
        outcome: "unauthorized",
      });
    } catch (err) {
      console.error("node-red-flow-mcp: audit write failed:", err);
    }
    res
      .writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": 'Bearer realm="mcp"',
      })
      .end(JSON.stringify({ error: "unauthorized", message: "missing or invalid bearer token" }));
    return;
  }

  const server = createMcpServer({ identity, audit, registerTools });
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
    let oversized = false;
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      size += buf.length;
      // Drain the rest of an oversized body instead of leaving the loop, which would
      // destroy the socket and can RST before the 413 flushes.
      if (oversized) continue;
      if (size > MAX_BODY_BYTES) {
        oversized = true;
        chunks.length = 0;
        res.writeHead(413, { "content-type": "text/plain", connection: "close" }).end("payload too large");
        continue;
      }
      chunks.push(buf);
    }
    if (oversized) return;
    body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
  } catch {
    res.writeHead(400).end("invalid json");
    return;
  }
  await transport.handleRequest(req, res, body);
}

export async function startHttpServer(
  port = Number(process.env.PORT ?? 3000),
  registerTools?: RegisterTools,
): Promise<Server> {
  connectionFromEnv();
  const clients = loadClientsFromEnv();
  const audit = AuditLog.fromEnv();
  startProtectedFlowsCheck();
  const http = createServer((req, res) => {
    handle(req, res, clients, audit, registerTools).catch((err: unknown) => {
      console.error("node-red-flow-mcp: request failed:", err);
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" }).end("internal error");
      else res.destroy();
    });
  });
  // Release the shared /comms socket and draft store timer when the HTTP server shuts down.
  http.on("close", () => {
    stopSharedCommsClient();
    stopSharedDraftStore();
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

/** Best-effort #31 startup check; warns on unmatched allowlist entries, never fails startup. */
export function startProtectedFlowsCheck(): void {
  void warnUnresolvedProtectedFlows().catch((error: unknown) => {
    console.error("node-red-flow-mcp: protected-flow startup check failed:", error);
  });
}

/** Stops the shared /comms client when stdio stdin ends or closes; idempotent cleanup. */
export function watchStdinShutdown(
  stream: Pick<NodeJS.ReadableStream, "on" | "off"> = process.stdin,
): () => void {
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    stream.off("end", stop);
    stream.off("close", stop);
    stopSharedCommsClient();
    stopSharedDraftStore();
  };
  stream.on("end", stop);
  stream.on("close", stop);
  return stop;
}

export async function startStdio(registerTools?: RegisterTools): Promise<void> {
  connectionFromEnv();
  const server = createMcpServer({ identity: stdioIdentityFromEnv(), registerTools });
  startProtectedFlowsCheck();
  const transport = new StdioServerTransport();
  // Release the shared /comms socket on transport close or stdin EOF (SDK transport
  // does not fire onclose for stdin end/close on its own).
  const stop = watchStdinShutdown();
  transport.onclose = stop;
  await server.connect(transport);
}
