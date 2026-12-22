import { pathToFileURL } from "node:url";
import { startHttpServer, startStdio } from "./server.js";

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
  switch (resolveTransport(process.argv, process.env)) {
    case "http":
      await startHttpServer();
      break;
    case "stdio":
      await startStdio();
      break;
    case "both":
      await Promise.all([startHttpServer(), startStdio()]);
      break;
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  await main();
}
