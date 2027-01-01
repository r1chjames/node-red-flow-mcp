import { parentPort, workerData } from "node:worker_threads";
import { extractPalette } from "./extractor.js";
import type { ExtractRequest } from "./extract-in-worker.js";

const { html, nodeSets, settings } = workerData as ExtractRequest;
parentPort?.postMessage(extractPalette(html, nodeSets, settings));
