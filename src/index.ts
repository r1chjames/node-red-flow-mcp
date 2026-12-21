import { startHttpServer, startStdio } from "./server.js";

const useStdio = process.argv.includes("--stdio") || process.env.MCP_TRANSPORT === "stdio";

if (useStdio) {
  await startStdio();
} else {
  await startHttpServer();
}
