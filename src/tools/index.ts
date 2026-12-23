import type { ServerContext, ToolRegistrar } from "../server.js";
import { registerCommsTools } from "./comms.js";
import { registerDeployTools } from "./deploy.js";
import { registerDraftTools } from "./draft.js";
import { registerInjectTools } from "./inject.js";
import { registerInspectTools } from "./inspect.js";
import { registerLogsTools } from "./logs.js";
import { registerPaletteTools } from "./palette.js";
import { registerSnapshotTools } from "./snapshots.js";

/** Single wiring point for every tool module (#9, #11, #12, … extend this). */
export function registerAllTools(registrar: ToolRegistrar, context: ServerContext): void {
  registerInspectTools(registrar, context);
  registerPaletteTools(registrar, context);
  registerCommsTools(registrar, context);
  registerLogsTools(registrar, context);
  registerDraftTools(registrar, context);
  registerSnapshotTools(registrar, context);
  registerDeployTools(registrar, context);
  registerInjectTools(registrar, context);
}
