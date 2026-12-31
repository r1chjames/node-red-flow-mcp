import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/audit.js";
import { CommsClient, commsUrlFromBaseUrl } from "../src/comms/client.js";
import { NodeRedDeployExecutor } from "../src/deploy/executor.js";
import { DeployStateStore, NoneApprovalBackend } from "../src/deploy/state.js";
import { DraftStore } from "../src/draft/store.js";
import { NodeRedClient } from "../src/nodered/client.js";
import type { NodeRedNode } from "../src/nodered/types.js";
import type { ServerContext, TieredToolDefinition, ToolRegistrar } from "../src/server.js";
import { SnapshotStore } from "../src/snapshots/store.js";
import { ToolRegistry } from "../src/tiers.js";
import { registerDeployTools } from "../src/tools/deploy.js";
import { registerDraftTools } from "../src/tools/draft.js";
import { registerInjectTools } from "../src/tools/inject.js";
import { stripCredentialValues } from "../src/diff/diff.js";

// Runs only in integration.yml against the real Node-RED 5.0.10 container; skips locally without Docker.
const TOKEN = process.env.NODE_RED_TOKEN;
const BASE_URL = (process.env.NODE_RED_URL ?? "http://127.0.0.1:1880").replace(/\/+$/, "");
const dataDir = process.env.NODE_RED_DATA_DIR;
const integration = TOKEN ? describe : describe.skip;

const CFG_ID = "cfg_rollback_cred";
const CREDENTIALS = { user: "fixture-user", password: "fixture-password" };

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

function normalizeFlows(flows: NodeRedNode[]): NodeRedNode[] {
  const stripped = stripCredentialValues(flows) as NodeRedNode[];
  return [...stripped]
    .map((node) => JSON.parse(JSON.stringify(node)) as NodeRedNode)
    .sort((a, b) => a.id.localeCompare(b.id));
}

function readCredentialFile(): Record<string, Record<string, unknown>> | undefined {
  if (!dataDir) return undefined;
  const path = join(dataDir, "flows_cred.json");
  if (!existsSync(path)) return undefined;
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  return parsed as Record<string, Record<string, unknown>>;
}

integration("rollback against real Node-RED", () => {
  it("deploys a change, rolls back to the pre-deploy snapshot byte-equal and preserves credentials", async () => {
    if (!TOKEN) throw new Error("NODE_RED_TOKEN is not set");
    const work = mkdtempSync(join(tmpdir(), "rollback-integration-"));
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
    registerInjectTools(registrar, context, {
      client,
      snapshotStore,
      comms,
      protectedFlows: () => new Set(),
      eventWindowMs: 0,
      healthWatchMs: 500,
      healthPollIntervalMs: 50,
      healthConnectTimeoutMs: 1000,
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

    let restoreFlows: NodeRedNode[] | undefined;
    try {
      const seeded = await client.getFlows();
      restoreFlows = stripCredentialValues(seeded.flows);
      // Seed a dedicated credential-bearing config node so a wipe across the rollback round-trip is detectable.
      const templateBroker = seeded.flows.find((node) => node.id === "cfg_mqtt_fixture");
      const credentialNode: NodeRedNode = {
        ...(templateBroker ?? { id: CFG_ID, type: "mqtt-broker", broker: "127.0.0.1", port: "1883" }),
        id: CFG_ID,
        type: "mqtt-broker",
        name: "Rollback credential broker",
        credentials: CREDENTIALS,
      };
      await client.postFlows({
        flows: [...seeded.flows, credentialNode],
        rev: seeded.rev,
        deploymentType: "flows",
      });
      const base = await client.getFlows();
      expect(base.flows.some((node) => node.id === CFG_ID)).toBe(true);
      const baseline = normalizeFlows(base.flows);

      const begun = asRecord(
        await call("draft_begin", { description: "rollback integration" }),
        "draft_begin",
      );
      const draftId = String(begun.draft_id);
      const patched = asRecord(
        await call("draft_patch", {
          draft_id: draftId,
          ops: [
            {
              op: "add_node",
              ref: "$rollback_fn",
              z: "tab_integration",
              type: "function",
              fields: { name: "Rollback IT fn", func: "return msg;", outputs: 1 },
            },
          ],
        }),
        "draft_patch",
      );
      const refs = asRecord(patched.refs, "draft_patch.refs");
      const addedNodeId = String(refs["$rollback_fn"]);

      const deploy = asRecord(
        await call("draft_deploy", { draft_id: draftId, note: "rollback integration deploy" }),
        "draft_deploy",
      );
      const awaited = asRecord(
        await call("await_deploy", { deploy_id: deploy.deploy_id, timeout_s: 25 }),
        "await_deploy",
      );
      expect(awaited.status).toBe("executed");
      const preDeploySnapshotId = String(awaited.snapshot_id);
      expect(preDeploySnapshotId).toMatch(/^snap-/);

      const preDeploySnapshot = snapshotStore.readSnapshot(preDeploySnapshotId);
      expect(normalizeFlows(preDeploySnapshot.flows)).toEqual(baseline);

      const deployed = await client.getFlows();
      expect(deployed.flows.some((node) => node.id === addedNodeId)).toBe(true);

      const rolled = asRecord(await call("rollback", {}), "rollback");
      expect(rolled.restored_snapshot_id).toBe(preDeploySnapshotId);
      expect(typeof rolled.snapshot_id).toBe("string");
      expect(rolled.rev_before).toBe(deployed.rev);
      expect(rolled.rev_after).not.toBe(deployed.rev);
      expect(rolled.health_watch).toMatchObject({ skipped: false });

      const after = await client.getFlows();
      expect(after.flows.some((node) => node.id === addedNodeId)).toBe(false);
      expect(normalizeFlows(after.flows)).toEqual(baseline);
      expect(normalizeFlows(preDeploySnapshot.flows)).toEqual(normalizeFlows(after.flows));

      const safety = snapshotStore.readSnapshot(String(rolled.snapshot_id));
      expect(safety.metadata).toMatchObject({
        caller: "integration",
        tier: "deploy",
        deployment_type: "flows",
        rev_before: deployed.rev,
        snapshot_kind: "rollback",
      });
      expect(safety.metadata.note).toContain(preDeploySnapshotId);

      const credentialFile = readCredentialFile();
      if (credentialFile !== undefined) {
        expect(credentialFile[CFG_ID], JSON.stringify(Object.keys(credentialFile))).toMatchObject(
          CREDENTIALS,
        );
      } else {
        const cfg = after.flows.find((node) => node.id === CFG_ID);
        const creds = cfg?.credentials as Record<string, unknown> | undefined;
        expect(Object.keys(creds ?? {})).toEqual(expect.arrayContaining(["user", "password"]));
      }
    } finally {
      if (restoreFlows !== undefined) {
        try {
          const latest = await client.getFlows();
          await client.postFlows({ flows: restoreFlows, rev: latest.rev, deploymentType: "flows" });
        } catch {
          // best-effort restore; the container is discarded after the job
        }
      }
      comms.stop();
      draftStore.close();
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("refuses a protected rollback with ERR_PROTECTED_FLOW before approval or POST", async () => {
    if (!TOKEN) throw new Error("NODE_RED_TOKEN is not set");
    const work = mkdtempSync(join(tmpdir(), "rollback-protected-integration-"));
    const repoPath = join(work, "snapshots");
    initSnapshotRepo(repoPath);
    const client = new NodeRedClient({ baseUrl: BASE_URL, token: TOKEN });
    const snapshotStore = new SnapshotStore({ repoPath });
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
    registerInjectTools(registrar, context, {
      client,
      snapshotStore,
      backend: new NoneApprovalBackend(),
      eventWindowMs: 0,
      healthWatchMs: 0,
      protectedFlows: () => new Set(["tab_integration"]),
    });

    try {
      const live = await client.getFlows();
      const drifted = live.flows.map((node) =>
        node.id === "tab_integration" ? { ...node, label: "Integration (snapshot)" } : node,
      );
      snapshotStore.commitSnapshot({
        flows: stripCredentialValues(drifted),
        metadata: {
          caller: "integration",
          tier: "deploy",
          note: "protected rollback target",
          diff_summary: "0 added, 0 modified, 0 removed",
          deployment_type: "flows",
          rev_before: live.rev,
          snapshot_kind: "deploy",
        },
      });

      const definition = tools.get("rollback");
      if (!definition) throw new Error("tool rollback is not registered");
      const result = await definition.handler({}, context);
      expect(result.isError).toBe(true);
      expect(asRecord(parseResult(result), "rollback refusal")).toMatchObject({
        code: "ERR_PROTECTED_FLOW",
        details: {
          restored_snapshot_id: expect.stringMatching(/^snap-/),
          protected_tabs: ["tab_integration"],
          backend: "none",
        },
      });
      const after = await client.getFlows();
      expect(after.rev).toBe(live.rev);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
