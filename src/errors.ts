export const ERROR_CODES = [
  "ERR_STALE_REV",
  "ERR_DRAFT_EXPIRED",
  "ERR_UNKNOWN_NODE_TYPE",
  "ERR_SCHEMA_VALIDATION",
  "ERR_WIRE_PORT_OOB",
  "ERR_CROSS_TAB_WIRE",
  "ERR_CONFIG_REF_MISSING",
  "ERR_CREDENTIAL_RISK",
  "ERR_JS_SYNTAX",
  "ERR_JSONATA_SYNTAX",
  "ERR_PROTECTED_FLOW",
  "ERR_TIER_FORBIDDEN",
  "ERR_APPROVAL_DENIED",
  "ERR_POST_DEPLOY_ERRORS",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const ERROR_RECOVERY: Record<ErrorCode, string> = {
  ERR_STALE_REV: "Call `draft_rebase`, inspect conflicts, re-validate and re-submit. Never force.",
  ERR_DRAFT_EXPIRED: "Call `draft_begin` and re-apply patch ops.",
  ERR_UNKNOWN_NODE_TYPE:
    "Call `list_node_types` to pick an installed type, or request `install_module` (`admin`).",
  ERR_SCHEMA_VALIDATION: "Call `get_node_schema(type)` and fix the named fields.",
  ERR_WIRE_PORT_OOB: "Check `switch` rules / `function.outputs` and update node or port.",
  ERR_CROSS_TAB_WIRE: "Move nodes onto one tab or insert `link out` / `link in` nodes.",
  ERR_CONFIG_REF_MISSING: "Call `list_config_nodes(type)` and reuse an existing ID.",
  ERR_CREDENTIAL_RISK:
    "Update the existing node ID in place via `update_node`; omit untouched credential fields.",
  ERR_JS_SYNTAX: "Fix the reported line/column in `func` / `initialize` / `finalize` and re-validate.",
  ERR_JSONATA_SYNTAX: "Fix expression syntax at the reported position and re-validate.",
  ERR_PROTECTED_FLOW:
    "Stop and tell the human the flow is protected. Only the operator can change that setting.",
  ERR_TIER_FORBIDDEN: "Stop and report the required tier to the human.",
  ERR_APPROVAL_DENIED: "Do not retry identically; address feedback or ask the human.",
  ERR_POST_DEPLOY_ERRORS: "Surface error payloads and offer `rollback(snapshot_id)` immediately.",
};

export interface McpErrorDetails {
  [key: string]: unknown;
}

export class McpError extends Error {
  readonly code: ErrorCode;
  readonly recovery: string;
  details?: McpErrorDetails;

  constructor(code: ErrorCode, message: string, details?: McpErrorDetails) {
    super(message);
    this.name = "McpError";
    this.code = code;
    this.recovery = ERROR_RECOVERY[code];
    this.details = details;
  }

  /** Attach extra details (e.g. an executed auto-rollback result) to a raised error. */
  attachDetails(extra: McpErrorDetails): McpError {
    this.details = { ...this.details, ...extra };
    return this;
  }

  toJSON(): { code: ErrorCode; message: string; recovery: string; details?: McpErrorDetails } {
    return {
      code: this.code,
      message: this.message,
      recovery: this.recovery,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function isMcpError(error: unknown): error is McpError {
  return error instanceof McpError;
}
