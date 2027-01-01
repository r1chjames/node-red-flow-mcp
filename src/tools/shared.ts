import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { CommsAuthError, CommsUnavailableError } from "../comms/client.js";
import { isMcpError } from "../errors.js";
import { UpstreamError } from "../nodered/client.js";
import type { ServerContext, ToolRegistrar } from "../server.js";
import type { Tier } from "../tiers.js";

export function ok(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

export function errorResult(payload: Record<string, unknown>): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
}

export interface InvokeOptions {
  /** Extra fields added to non-MCP failure payloads (e.g. /comms client state). */
  errorContext?: (error: unknown) => Record<string, unknown>;
  /** Mark plain errors as upstream (comms socket failures are always upstream). */
  upstream?: boolean;
}

export async function invoke(
  action: () => Promise<unknown>,
  options: InvokeOptions = {},
): Promise<CallToolResult> {
  try {
    return ok(await action());
  } catch (error) {
    if (isMcpError(error)) return errorResult(error.toJSON());
    const context = options.errorContext?.(error) ?? {};
    if (error instanceof CommsAuthError) {
      return errorResult({ upstream: true, auth_failed: true, ...context, message: error.message });
    }
    if (error instanceof CommsUnavailableError) {
      return errorResult({
        upstream: true,
        method: "WS",
        path: "/comms",
        ...context,
        message: error.message,
      });
    }
    if (error instanceof UpstreamError) {
      return errorResult({
        message: error.message,
        upstream: true,
        status: error.status,
        method: error.method,
        path: error.path,
      });
    }
    const upstream = options.upstream === true ? { upstream: true } : {};
    if (error instanceof Error) return errorResult({ ...upstream, ...context, message: error.message });
    return errorResult({ ...upstream, ...context, message: String(error) });
  }
}

export function readTool<S extends z.ZodRawShape>(
  registrar: ToolRegistrar,
  name: string,
  description: string,
  shape: S,
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>,
): void {
  tool(registrar, "read", name, description, shape, (args) => handler(args));
}

export function tool<S extends z.ZodRawShape>(
  registrar: ToolRegistrar,
  tier: Tier,
  name: string,
  description: string,
  shape: S,
  handler: (args: z.infer<z.ZodObject<S>>, context: ServerContext) => Promise<CallToolResult>,
): void {
  const schema = z.object(shape).strict();
  registrar.registerTool({
    name,
    description,
    tier,
    inputSchema: shape,
    handler: (rawArgs: Record<string, unknown>, context: ServerContext) => {
      const parsed = schema.safeParse(rawArgs);
      if (!parsed.success) {
        return Promise.resolve(
          errorResult({
            code: "ERR_SCHEMA_VALIDATION",
            tool: name,
            message: `invalid arguments for tool "${name}"`,
            issues: parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
          }),
        );
      }
      return handler(parsed.data, context);
    },
  });
}
