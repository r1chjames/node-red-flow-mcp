import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import { stopSharedDraftStore } from "./draft/store.js";
import { SERVER_NAME, SERVER_VERSION, startHttpServer, startStdio } from "./server.js";
import { gracefulShutdown } from "./shutdown.js";
import { stopSharedCommsClient } from "./tools/comms.js";
import { registerAllTools } from "./tools/index.js";

export type Transport = "http" | "stdio" | "both";

export function resolveTransport(
  argv: string[],
  env: NodeJS.ProcessEnv,
  defaultTransport: Transport = "http",
): Transport {
  const hasStdio = argv.includes("--stdio");
  const hasHttp = argv.includes("--http");
  if (hasStdio && hasHttp) {
    throw new Error("node-red-flow-mcp: pass --stdio or --http, not both");
  }
  const transport = hasStdio ? "stdio" : hasHttp ? "http" : (env.MCP_TRANSPORT ?? defaultTransport);

  switch (transport) {
    case "http":
    case "stdio":
    case "both":
      return transport;
    case "none":
      throw new Error("node-red-flow-mcp: both transports disabled (MCP_TRANSPORT=none); refusing to start");
    default:
      throw new Error(
        `node-red-flow-mcp: unknown transport "${transport}"; valid options are http, stdio, both, none`,
      );
  }
}

export function usageText(defaultTransport: Transport): string {
  return [
    `${SERVER_NAME} v${SERVER_VERSION}`,
    "",
    "Usage: node-red-flow-mcp [--stdio | --http] [--help] [--version]",
    "",
    `Default transport for this entrypoint: ${defaultTransport}.`,
    "",
    "Options:",
    "  --stdio        Serve MCP over stdio (default when invoked via npx)",
    "  --http         Serve MCP over Streamable HTTP (/mcp, /healthz)",
    "  -v, --version  Print the version and exit",
    "  -h, --help     Print this help and exit",
    "",
    "Key environment variables:",
    "  NODERED_URL               Node-RED base URL (default: http://127.0.0.1:1880)",
    "  NODERED_USERNAME          Node-RED login username (set with NODERED_PASSWORD)",
    "  NODERED_PASSWORD          Node-RED login password",
    "  NODERED_TOKEN             Static Node-RED token (alternative to username/password)",
    "  NODE_RED_PROTECTED_FLOWS  Comma-separated protected tab ids/names, or 'none'",
    "  MCP_STDIO_TIER            stdio tier: read (default), stage, deploy or admin",
    "  MCP_TOKEN                 Bearer token for HTTP mode (single client)",
    "  MCP_CLIENTS_FILE          JSON file of bearer tokens and tiers for HTTP mode",
    "  DATA_DIR                  Directory for audit log, drafts, deploy state and snapshots",
  ].join("\n");
}

export interface RunCliOptions {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  defaultTransport?: Transport;
}

export async function runCli(options: RunCliOptions = {}): Promise<void> {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const defaultTransport = options.defaultTransport ?? "http";

  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${usageText(defaultTransport)}\n`);
    return;
  }

  let http: Server | undefined;
  let shuttingDown = false;
  process.on("SIGTERM", () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void gracefulShutdown({
      close: () => {
        http?.close();
        http?.closeIdleConnections();
      },
      cleanup: () => {
        stopSharedCommsClient();
        stopSharedDraftStore();
      },
    });
  });

  switch (resolveTransport(argv, env, defaultTransport)) {
    case "http":
      http = await startHttpServer(undefined, registerAllTools);
      break;
    case "stdio":
      await startStdio(registerAllTools);
      break;
    case "both":
      http = await startHttpServer(undefined, registerAllTools);
      await startStdio(registerAllTools);
      break;
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  await runCli({ defaultTransport: "http" });
}
