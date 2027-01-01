import { Worker } from "node:worker_threads";
import { McpError } from "../errors.js";
import type { NodeRedSettings, NodeSetInfo } from "../nodered/types.js";
import { extractPalette, type NodeSchema } from "./extractor.js";

export interface ExtractRequest {
  html: string;
  nodeSets: NodeSetInfo[];
  settings?: NodeRedSettings;
}

export const EXTRACT_TIMEOUT_MS = 60_000;

/**
 * Parses the palette in a worker thread. It takes seconds of CPU on a real palette, which
 * on the main thread stops /healthz from answering and gets the pod marked unready.
 */
export function extractInWorker(
  request: ExtractRequest,
  workerUrl: URL = new URL("./worker.js", import.meta.url),
  timeoutMs: number = EXTRACT_TIMEOUT_MS,
): Promise<NodeSchema[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { workerData: request });
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      settle();
    };
    const fail = (reason: string): void =>
      finish(() =>
        reject(new McpError("ERR_SCHEMA_VALIDATION", `could not read the node palette: ${reason}`)),
      );
    const timer = setTimeout(() => fail(`timed out after ${timeoutMs}ms`), timeoutMs);
    worker.once("message", (schemas: NodeSchema[]) => finish(() => resolve(schemas)));
    worker.once("error", (error) => fail(error instanceof Error ? error.message : String(error)));
    worker.once("exit", (code) => fail(`worker exited without a result (code ${code})`));
  });
}

/** Worker threads need compiled JavaScript, so running from TypeScript source (tests) parses inline. */
export const extract: (request: ExtractRequest) => Promise<NodeSchema[]> = import.meta.url.endsWith(".ts")
  ? async ({ html, nodeSets, settings }) => extractPalette(html, nodeSets, settings)
  : (request) => extractInWorker(request);
