import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  name: string;
  version: string;
};

export const SERVER_NAME = pkg.name;
export const SERVER_VERSION = pkg.version;

// Bootstrap stub: no tools yet. Read-tier inspection tools land first (M1); the
// bearer-token -> tier gate and audit log land in #13. Until then the server exposes
// no write path of any kind.
export function createMcpServer(): McpServer {
  return new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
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

  const server = createMcpServer();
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

export function startHttpServer(port = Number(process.env.PORT ?? 3000)): Promise<Server> {
  const http = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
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
