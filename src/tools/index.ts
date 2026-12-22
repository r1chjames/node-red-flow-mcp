import type { ServerContext, ToolRegistrar } from "../server.js";
import { registerCommsTools } from "./comms.js";
import { registerDraftTools } from "./draft.js";
import { registerInspectTools } from "./inspect.js";
import { registerLogsTools } from "./logs.js";
import { registerPaletteTools } from "./palette.js";

/** Single wiring point for every tool module (#9, #11, #12, … extend this). */
export function registerAllTools(registrar: ToolRegistrar, context: ServerContext): void {
  registerInspectTools(registrar, context);
  registerPaletteTools(registrar, context);
  registerCommsTools(registrar, context);
  registerLogsTools(registrar, context);
  registerDraftTools(registrar, context);
}
