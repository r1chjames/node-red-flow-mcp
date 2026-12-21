import { startHttpServer, startStdio } from "./server.js";

const transport = process.argv.includes("--stdio") ? "stdio" : (process.env.MCP_TRANSPORT ?? "http");

switch (transport) {
  case "http":
    await startHttpServer();
    break;
  case "stdio":
    await startStdio();
    break;
  case "both":
    await Promise.all([startHttpServer(), startStdio()]);
    break;
  case "none":
    throw new Error("node-red-flow-mcp: both transports disabled (MCP_TRANSPORT=none); refusing to start");
  default:
    throw new Error(
      `node-red-flow-mcp: unknown transport "${transport}"; valid options are http, stdio, both, none`,
    );
}
