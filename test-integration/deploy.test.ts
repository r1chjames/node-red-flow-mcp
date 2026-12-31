import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/audit.js";
import { CommsClient, commsUrlFromBaseUrl } from "../src/comms/client.js";
import { NodeRedDeployExecutor } from "../src/deploy/executor.js";
import { DeployStateStore } from "../src/deploy/state.js";
import { DraftStore } from "../src/draft/store.js";
import { NodeRedClient } from "../src/nodered/client.js";
import type { NodeRedNode } from "../src/nodered/types.js";
import type { ServerContext, TieredToolDefinition, ToolRegistrar } from "../src/server.js";
import { SnapshotStore } from "../src/snapshots/store.js";
import { ToolRegistry } from "../src/tiers.js";
import { registerDeployTools } from "../src/tools/deploy.js";
import { registerDraftTools } from "../src/tools/draft.js";

// Runs only in integration.yml against the real Node-RED 5.0.10 container; skips locally without Docker.
const TOKEN = process.env.NODE_RED_TOKEN;
const BASE_URL = (process.env.NODE_RED_URL ?? "http://127.0.0.1:1880").replace(/\/+$/, "");
const integration = TOKEN ? describe : describe.skip;

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} expected an object, got ${JSON.stringify(value)}`);
  }
  return value as Record<string, unknown>;
}

function parseResult(result: CallToolResult): unknown {
  const text = result.content.find((item) => item.type === "text");
  if (!text || text.type !== "text") return null;
  return JSON.parse(text.text) as unknown;
}

function initSnapshotRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    ],
    { cwd: dir },
  );
}

integration("deploy executor against real Node-RED", () => {
  it("snapshots pre-deploy flows and applies a disabled new tab via draft_deploy/await_deploy", async () => {
    if (!TOKEN) throw new Error("NODE_RED_TOKEN is not set");
    const work = mkdtempSync(join(tmpdir(), "deploy-integration-"));
    const repoPath = join(work, "snapshots");
    initSnapshotRepo(repoPath);
    const client = new NodeRedClient({ baseUrl: BASE_URL, token: TOKEN });
    const comms = new CommsClient({
      url: commsUrlFromBaseUrl(BASE_URL),
      token: TOKEN,
      logger: () => {},
    });
    const snapshotStore = new SnapshotStore({ repoPath });
    const stateStore = new DeployStateStore({ dir: join(work, "deploys") });
    const draftStore = new DraftStore({ dir: join(work, "drafts"), persist: false, sweepIntervalMs: 0 });
    const executor = new NodeRedDeployExecutor({
      client,
      snapshotStore,
      comms,
      healthWatchMs: 500,
      healthPollIntervalMs: 50,
      healthConnectTimeoutMs: 1000,
    });
    const tools = new Map<string, TieredToolDefinition>();
    const registrar: ToolRegistrar = {
      registerTool: (definition) => {
        tools.set(definition.name, definition);
      },
    };
    const context: ServerContext = {
      identity: { client: "integration", tier: "deploy" },
      audit: new AuditLog(join(work, "audit.jsonl")),
      registry: new ToolRegistry(),
    };
    registerDraftTools(registrar, context, { client, store: draftStore });
    registerDeployTools(registrar, context, {
      store: draftStore,
      client,
      stateStore,
      executor,
      protectedFlows: () => new Set(),
    });

    const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
      const definition = tools.get(name);
      if (!definition) throw new Error(`tool ${name} is not registered`);
      const result = await definition.handler(args, context);
      const parsed = parseResult(result);
      if (result.isError === true) {
        throw new Error(`tool ${name} returned an error: ${JSON.stringify(parsed)}`);
      }
      return parsed;
    };

    let originalFlows: NodeRedNode[] | undefined;
    let applied = false;
    try {
      const original = await client.getFlows();
      originalFlows = original.flows;
      const begun = asRecord(await call("draft_begin", { description: "deploy integration" }), "draft_begin");
      const draftId = String(begun.draft_id);
      const patched = asRecord(
        await call("draft_patch", {
          draft_id: draftId,
          ops: [
            { op: "add_tab", ref: "$newtab", label: "Deploy IT tab" },
            {
              op: "add_node",
              ref: "$fn",
              z: "$newtab",
              type: "function",
              fields: { name: "Deploy IT fn", func: "return msg;", outputs: 1 },
            },
          ],
        }),
        "draft_patch",
      );
      const refs = asRecord(patched.refs, "draft_patch.refs");
      const tabId = String(refs["$newtab"]);
      const fnId = String(refs["$fn"]);

      const deploy = asRecord(
        await call("draft_deploy", { draft_id: draftId, note: "integration deploy" }),
        "draft_deploy",
      );
      expect(deploy.status).toBe("pending");
      const awaited = asRecord(
        await call("await_deploy", { deploy_id: deploy.deploy_id, timeout_s: 25 }),
        "await_deploy",
      );
      expect(awaited.status).toBe("executed");
      applied = true;
      expect(typeof awaited.snapshot_id).toBe("string");
      expect(awaited.rev_after).not.toBe(original.rev);

      const after = await client.getFlows();
      expect(after.rev).toBe(awaited.rev_after);
      expect(after.rev).not.toBe(original.rev);
      expect(after.flows.find((node) => node.id === tabId)).toMatchObject({
        type: "tab",
        label: "Deploy IT tab",
        d: true,
      });
      expect(after.flows.find((node) => node.id === fnId)).toMatchObject({
        type: "function",
        z: tabId,
        name: "Deploy IT fn",
      });

      const snapshots = snapshotStore.listSnapshots();
      expect(snapshots).toHaveLength(1);
      const snapshot = snapshotStore.readSnapshot(snapshots[0]?.id ?? "");
      expect(snapshot.metadata).toMatchObject({
        caller: "integration",
        tier: "deploy",
        note: "integration deploy",
        deployment_type: "nodes",
        rev_before: original.rev,
      });
      expect(snapshot.metadata.diff_summary).toBe("2 added, 0 modified, 0 removed");
      expect(snapshot.flows).toEqual(original.flows);
      expect(snapshot.flows.some((node) => node.id === tabId || node.id === fnId)).toBe(false);
    } finally {
      if (applied && originalFlows !== undefined) {
        try {
          const latest = await client.getFlows();
          await client.postFlows({ flows: originalFlows, rev: latest.rev, deploymentType: "flows" });
        } catch {
          // best-effort restore; the container is discarded after the job
        }
      }
      comms.stop();
      draftStore.close();
      rmSync(work, { recursive: true, force: true });
    }
  });
});
