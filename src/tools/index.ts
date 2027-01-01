import type { ServerContext, ToolRegistrar } from "../server.js";
import { registerAdminTools } from "./admin.js";
import { registerCommsTools } from "./comms.js";
import { registerDeployTools } from "./deploy.js";
import { registerDraftTools } from "./draft.js";
import { registerInjectTools } from "./inject.js";
import { registerInspectTools } from "./inspect.js";
import { registerLogsTools } from "./logs.js";
import { getSharedPaletteCache, registerPaletteTools } from "./palette.js";
import { registerSnapshotTools } from "./snapshots.js";
import { registerTraceTools } from "./trace.js";
import { registerWatchTools } from "./watch.js";

/** Single wiring point for every tool module (#9, #11, #12, … extend this). */
export function registerAllTools(registrar: ToolRegistrar, context: ServerContext): void {
  // Palette read tools and admin tools that invalidate the palette must share one cache.
  const paletteCache = getSharedPaletteCache();
  registerInspectTools(registrar, context);
  registerPaletteTools(registrar, context, { cache: paletteCache });
  registerCommsTools(registrar, context);
  registerLogsTools(registrar, context);
  registerDraftTools(registrar, context, { cache: paletteCache });
  registerSnapshotTools(registrar, context);
  registerWatchTools(registrar, context);
  registerTraceTools(registrar, context);
  registerDeployTools(registrar, context, { cache: paletteCache });
  registerInjectTools(registrar, context);
  registerAdminTools(registrar, context, { cache: paletteCache });
}
