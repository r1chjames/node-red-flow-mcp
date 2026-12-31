import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import { stopSharedDraftStore } from "./draft/store.js";
import { startHttpServer, startStdio } from "./server.js";
import { gracefulShutdown } from "./shutdown.js";
import { stopSharedCommsClient } from "./tools/comms.js";
import { registerAllTools } from "./tools/index.js";

export type Transport = "http" | "stdio" | "both";

export function resolveTransport(argv: string[], env: NodeJS.ProcessEnv): Transport {
  const transport = argv.includes("--stdio") ? "stdio" : (env.MCP_TRANSPORT ?? "http");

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

async function main(): Promise<void> {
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
  switch (resolveTransport(process.argv, process.env)) {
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
  await main();
}
