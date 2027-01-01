import { McpError } from "../errors.js";
import type { RollbackOptions, RollbackResult } from "./rollback.js";
import { rollbackFlows } from "./rollback.js";

export type AutoRollbackPolicy = "off" | "propose" | "auto";

export interface AutoRollbackPolicyConfig {
  /** off = never touch rollback; propose = offer + keep snapshot id; auto = execute. */
  mode: AutoRollbackPolicy;
  /** Error events on touched nodes within the health watch window required to trip. */
  threshold: number;
}

export const DEFAULT_AUTO_ROLLBACK_MODE: AutoRollbackPolicy = "propose";
export const DEFAULT_AUTO_ROLLBACK_THRESHOLD = 1;

export function autoRollbackPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): AutoRollbackPolicyConfig {
  const mode = (env.AUTO_ROLLBACK?.trim().toLowerCase() || DEFAULT_AUTO_ROLLBACK_MODE) as string;
  if (mode !== "off" && mode !== "propose" && mode !== "auto") {
    throw new Error('node-red-flow-mcp: AUTO_ROLLBACK must be "off", "propose" or "auto"');
  }
  const raw = env.AUTO_ROLLBACK_THRESHOLD?.trim();
  if (raw === undefined || raw === "") {
    return { mode, threshold: DEFAULT_AUTO_ROLLBACK_THRESHOLD };
  }
  const threshold = Number(raw);
  if (!Number.isFinite(threshold) || !Number.isInteger(threshold) || threshold < 1) {
    throw new Error("node-red-flow-mcp: AUTO_ROLLBACK_THRESHOLD must be an integer >= 1");
  }
  return { mode, threshold };
}

export interface AutoRollbackRequest extends RollbackOptions {
  /** Error events on touched nodes seen by the post-deploy health watch. */
  errors: number;
  /** Caller-facing deploy id for the failed deploy. */
  deployId: string;
  /** Snapshot id captured before the failing deploy. */
  snapshotId: string;
  /** rev before the failing deploy. */
  revBefore: string;
  /** rev after the failing deploy. */
  revAfter: string;
}

export interface AutoRollbackDecision {
  mode: AutoRollbackPolicy;
  /** true when the error count meets the policy threshold. */
  tripped: boolean;
  /** auto only: the executed rollback result. */
  result?: RollbackResult;
  /** propose/off: the one-call rollback offer for the agent or human. */
  offer?: { tool: "rollback"; args: { snapshot_id: string } };
}

/**
 * Threshold policy on ERR_POST_DEPLOY_ERRORS (issue #32).
 *
 * - off: never rolls back; the deploy error keeps its rollback offer.
 * - propose (default): re-offers rollback and keeps the deploy snapshot id; never executes.
 * - auto: executes rollbackFlows, which snapshots the current live flows first (invariant 4)
 *   and never skips that safety snapshot; protected flows still require a protected note.
 *
 * Blast-radius caveat: auto mode restores the pre-deploy snapshot wholesale, which can
 * revert unrelated nodes sharing a tab with the touched ones — see docs/deploy.md.
 */
export function evaluateAutoRollback(
  request: AutoRollbackRequest,
  config: AutoRollbackPolicyConfig = {
    mode: DEFAULT_AUTO_ROLLBACK_MODE,
    threshold: DEFAULT_AUTO_ROLLBACK_THRESHOLD,
  },
): Promise<AutoRollbackDecision> | AutoRollbackDecision {
  if (!Number.isInteger(config.threshold) || config.threshold < 1) {
    throw new McpError("ERR_SCHEMA_VALIDATION", "auto_rollback threshold must be an integer >= 1", {
      threshold: config.threshold,
    });
  }
  if (config.mode !== "off" && config.mode !== "propose" && config.mode !== "auto") {
    // Fail closed: an unknown mode must never fall through to the auto branch.
    throw new McpError("ERR_SCHEMA_VALIDATION", "auto_rollback mode must be off, propose or auto", {
      mode: config.mode as string,
    });
  }
  const tripped = request.errors >= config.threshold;
  if (!tripped || config.mode === "off") {
    return {
      mode: config.mode,
      tripped,
      offer: { tool: "rollback", args: { snapshot_id: request.snapshotId } },
    };
  }
  if (config.mode === "propose") {
    return {
      mode: "propose",
      tripped: true,
      offer: { tool: "rollback", args: { snapshot_id: request.snapshotId } },
    };
  }
  return rollbackFlows({
    ...request,
    snapshotId: request.snapshotId,
    note: `protected: auto-rollback deploy ${request.deployId} after post-deploy errors; restoring ${request.snapshotId}`,
  }).then((result) => {
    if ("status" in result) {
      throw new McpError(
        "ERR_APPROVAL_DENIED",
        `auto-rollback to ${result.restored_snapshot_id} approval still pending; no restore executed`,
        {
          request_id: result.request_id,
          restored_snapshot_id: result.restored_snapshot_id,
          rollback: {
            tool: "rollback",
            args: { snapshot_id: result.restored_snapshot_id, request_id: result.request_id },
          },
          ...(result.approval.chit_request_id !== undefined
            ? { chit_request_id: result.approval.chit_request_id }
            : {}),
        },
      );
    }
    return {
      mode: "auto",
      tripped: true,
      result,
      offer: { tool: "rollback", args: { snapshot_id: request.snapshotId } },
    };
  });
}
