import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/audit.js";
import { ChitGatewayClient } from "../src/chit/client.js";
import { CommsClient, commsUrlFromBaseUrl } from "../src/comms/client.js";
import { stripCredentialValues } from "../src/diff/diff.js";
import { NodeRedDeployExecutor } from "../src/deploy/executor.js";
import { ChitApprovalBackend, DeployStateStore } from "../src/deploy/state.js";
import { DraftStore } from "../src/draft/store.js";
import { isMcpError } from "../src/errors.js";
import { NodeRedClient } from "../src/nodered/client.js";
import type { NodeRedNode } from "../src/nodered/types.js";
import type { ServerContext, TieredToolDefinition, ToolRegistrar } from "../src/server.js";
import { SnapshotStore } from "../src/snapshots/store.js";
import { ToolRegistry } from "../src/tiers.js";
import { registerDeployTools } from "../src/tools/deploy.js";
import { registerDraftTools } from "../src/tools/draft.js";
import { registerInjectTools } from "../src/tools/inject.js";

// Runs only in integration.yml against the real Node-RED 5.0.10 container; skips locally without Docker.
const TOKEN = process.env.NODE_RED_TOKEN;
const BASE_URL = (process.env.NODE_RED_URL ?? "http://127.0.0.1:1880").replace(/\/+$/, "");
const dataDir = process.env.NODE_RED_DATA_DIR;
const integration = TOKEN ? describe : describe.skip;

const CFG_ID = "cfg_chit_cycle_cred";
const CREDENTIALS = { user: "fixture-user", password: "fixture-password" };
const CHIT_TOKEN = "fake-chit-token";
const CHIT_AUTH = `Bearer ${CHIT_TOKEN}`;

type GatewayMode = "pending" | "approved" | "denied";

interface FakeChitRequest {
  request_id: string;
  body: Record<string, unknown>;
  authorization: string | undefined;
}

/** In-process Chit HTTP gateway: POST /actions creates a request, GET /actions/:id reads the current mode. */
async function startFakeChit(): Promise<{
  baseUrl: string;
  setMode: (mode: GatewayMode) => void;
  requests: FakeChitRequest[];
  close: () => Promise<void>;
}> {
  let mode: GatewayMode = "pending";
  const requests: FakeChitRequest[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      res.setHeader("content-type", "application/json");
      if (req.headers.authorization !== CHIT_AUTH) {
        res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const url = req.url ?? "";
      if (req.method === "POST" && url === "/actions") {
        let raw = "";
        for await (const chunk of req) raw += String(chunk);
        const body = JSON.parse(raw) as Record<string, unknown>;
        const requestId = `chit-req-${requests.length + 1}`;
        requests.push({ request_id: requestId, body, authorization: req.headers.authorization });
        res
          .writeHead(200)
          .end(JSON.stringify({ request_id: requestId, status: mode === "denied" ? "denied" : "pending" }));
        return;
      }
      if (req.method === "GET" && url.startsWith("/actions/")) {
        const requestId = decodeURIComponent(url.slice("/actions/".length));
        res.writeHead(200).end(
          JSON.stringify({
            request_id: requestId,
            status: mode,
            ...(mode === "denied" ? { reason: "denied by approver" } : {}),
          }),
        );
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: "not found" }));
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("fake chit server has no TCP address");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    setMode: (next) => {
      mode = next;
    },
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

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

integration("Chit-gated deploy/rollback against real Node-RED", () => {
  it("refuses denied and pending requests, then executes approved deploy and rollback preserving credentials", async () => {
    if (!TOKEN) throw new Error("NODE_RED_TOKEN is not set");
    const work = mkdtempSync(join(tmpdir(), "chit-cycle-integration-"));
    const repoPath = join(work, "snapshots");
    initSnapshotRepo(repoPath);
    const fakeChit = await startFakeChit();
    const backend = new ChitApprovalBackend(
      new ChitGatewayClient({ baseUrl: fakeChit.baseUrl, token: CHIT_TOKEN }),
    );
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
      backend,
      executor,
      pollIntervalMs: 10,
    });
    registerInjectTools(registrar, context, {
      client,
      snapshotStore,
      backend,
      comms,
      eventWindowMs: 0,
      healthWatchMs: 500,
      healthPollIntervalMs: 50,
      healthConnectTimeoutMs: 1000,
      approvalTimeoutMs: 5000,
      pollIntervalMs: 10,
    });

    const tool = async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<{ isError: boolean; json: unknown }> => {
      const definition = tools.get(name);
      if (!definition) throw new Error(`tool ${name} is not registered`);
      const result = await definition.handler(args, context);
      return { isError: result.isError === true, json: parseResult(result) };
    };
    const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
      const invoked = await tool(name, args);
      if (invoked.isError) {
        throw new Error(`tool ${name} returned an error: ${JSON.stringify(invoked.json)}`);
      }
      return invoked.json;
    };
    const expectCredentialPreserved = (flows: NodeRedNode[]): void => {
      const credentialFile = readCredentialFile();
      if (credentialFile !== undefined) {
        expect(credentialFile[CFG_ID], JSON.stringify(Object.keys(credentialFile))).toMatchObject(
          CREDENTIALS,
        );
      } else {
        const creds = flows.find((node) => node.id === CFG_ID)?.credentials as
          | Record<string, unknown>
          | undefined;
        expect(Object.keys(creds ?? {})).toEqual(expect.arrayContaining(["user", "password"]));
      }
    };

    let restoreFlows: NodeRedNode[] | undefined;
    try {
      const seeded = await client.getFlows();
      restoreFlows = stripCredentialValues(seeded.flows);
      const templateBroker = seeded.flows.find((node) => node.id === "cfg_mqtt_fixture");
      const credentialNode: NodeRedNode = {
        ...(templateBroker ?? { id: CFG_ID, type: "mqtt-broker", broker: "127.0.0.1", port: "1883" }),
        id: CFG_ID,
        type: "mqtt-broker",
        name: "Chit cycle credential broker",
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
      const baseRev = base.rev;

      const begun = asRecord(
        await call("draft_begin", { description: "chit cycle integration" }),
        "draft_begin",
      );
      const draftId = String(begun.draft_id);
      const patched = asRecord(
        await call("draft_patch", {
          draft_id: draftId,
          ops: [
            {
              op: "add_node",
              ref: "$chit_fn",
              z: "tab_integration",
              type: "function",
              fields: { name: "Chit IT fn", func: "return msg;", outputs: 1 },
            },
          ],
        }),
        "draft_patch",
      );
      const addedNodeId = String(asRecord(patched.refs, "draft_patch.refs")["$chit_fn"]);

      const expectNoMutation = async (): Promise<void> => {
        const live = await client.getFlows();
        expect(live.rev).toBe(baseRev);
        expect(normalizeFlows(live.flows)).toEqual(baseline);
        expect(snapshotStore.listSnapshots()).toHaveLength(0);
      };

      // Denied at request time: draft_deploy refuses with ERR_APPROVAL_DENIED and mutates nothing.
      fakeChit.setMode("denied");
      const deniedDeploy = await tool("draft_deploy", { draft_id: draftId, note: "chit denied deploy" });
      expect(deniedDeploy.isError).toBe(true);
      const deniedDeployJson = asRecord(deniedDeploy.json, "draft_deploy error");
      expect(deniedDeployJson.code).toBe("ERR_APPROVAL_DENIED");
      expect(fakeChit.requests).toHaveLength(1);
      await expectNoMutation();

      // Pending request stays undecided and mutates nothing; a later denial refuses at await_deploy.
      fakeChit.setMode("pending");
      const pendingDeploy = asRecord(
        await call("draft_deploy", { draft_id: draftId, note: "chit pending deploy" }),
        "draft_deploy pending",
      );
      expect(pendingDeploy.status).toBe("pending");
      const pendingRequestId = String(pendingDeploy.chit_request_id);
      expect(pendingRequestId).toMatch(/^chit-req-/);
      const pendingAwait = asRecord(
        await call("await_deploy", { deploy_id: pendingDeploy.deploy_id, timeout_s: 1 }),
        "await_deploy pending",
      );
      expect(pendingAwait.status).toBe("pending");
      await expectNoMutation();

      fakeChit.setMode("denied");
      const deniedAwait = await tool("await_deploy", {
        deploy_id: pendingDeploy.deploy_id,
        timeout_s: 1,
      });
      expect(deniedAwait.isError).toBe(true);
      const deniedAwaitJson = asRecord(deniedAwait.json, "await_deploy error");
      expect(deniedAwaitJson.code).toBe("ERR_APPROVAL_DENIED");
      expect(asRecord(deniedAwaitJson.details, "await_deploy details").chit_request_id).toBe(
        pendingRequestId,
      );
      await expectNoMutation();

      // Approved request: deploy executes, commits a pre-deploy snapshot and advances the rev.
      fakeChit.setMode("approved");
      const approvedDeploy = asRecord(
        await call("draft_deploy", { draft_id: draftId, note: "chit approved deploy" }),
        "draft_deploy approved",
      );
      expect(approvedDeploy.status).toBe("pending");
      const approvedRequestId = String(approvedDeploy.chit_request_id);
      expect(approvedRequestId).not.toBe(pendingRequestId);
      const awaited = asRecord(
        await call("await_deploy", { deploy_id: approvedDeploy.deploy_id, timeout_s: 25 }),
        "await_deploy approved",
      );
      expect(awaited.status).toBe("executed");
      expect(awaited.chit_request_id).toBe(approvedRequestId);
      const preDeploySnapshotId = String(awaited.snapshot_id);
      expect(preDeploySnapshotId).toMatch(/^snap-/);

      const deployed = await client.getFlows();
      expect(deployed.rev).toBe(awaited.rev_after);
      expect(deployed.rev).not.toBe(baseRev);
      expect(deployed.flows.some((node) => node.id === addedNodeId)).toBe(true);
      const preDeploySnapshot = snapshotStore.readSnapshot(preDeploySnapshotId);
      expect(normalizeFlows(preDeploySnapshot.flows)).toEqual(baseline);
      expect(preDeploySnapshot.metadata).toMatchObject({
        caller: "integration",
        tier: "deploy",
        deployment_type: "nodes",
        rev_before: baseRev,
        chit_request_id: approvedRequestId,
      });
      expectCredentialPreserved(deployed.flows);

      // Stale rev: posting with the pre-deploy rev maps Node-RED's 409 to ERR_STALE_REV, no mutation.
      const staleError = await client
        .postFlows({ flows: deployed.flows, rev: baseRev, deploymentType: "nodes" })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(isMcpError(staleError)).toBe(true);
      if (isMcpError(staleError)) {
        expect(staleError.code).toBe("ERR_STALE_REV");
        expect(staleError.details).toMatchObject({ status: 409 });
      }
      expect((await client.getFlows()).rev).toBe(deployed.rev);

      // Rollback: Chit approves the restore, commits a safety snapshot and restores byte-equal.
      const rolled = asRecord(await call("rollback", {}), "rollback");
      const safetySnapshotId = String(rolled.snapshot_id);
      expect(rolled.restored_snapshot_id).toBe(preDeploySnapshotId);
      expect(safetySnapshotId).not.toBe(preDeploySnapshotId);
      expect(rolled.rev_before).toBe(deployed.rev);
      // Restoring the exact pre-deploy flows reproduces Node-RED's content-hash rev.
      expect(rolled.rev_after).not.toBe(deployed.rev);
      expect(rolled.rev_after).toBe(baseRev);
      expect(rolled.health_watch).toMatchObject({ skipped: false });
      const rolloutApproval = asRecord(rolled.approval, "rollback approval");
      expect(rolloutApproval).toMatchObject({ backend: "chit", status: "approved" });
      expect(typeof rolloutApproval.chit_request_id).toBe("string");
      expect(rolloutApproval.chit_request_id).not.toBe(approvedRequestId);

      const after = await client.getFlows();
      expect(after.rev).toBe(rolled.rev_after);
      expect(after.flows.some((node) => node.id === addedNodeId)).toBe(false);
      expect(normalizeFlows(after.flows)).toEqual(baseline);
      expect(normalizeFlows(preDeploySnapshot.flows)).toEqual(normalizeFlows(after.flows));
      expectCredentialPreserved(after.flows);

      const safety = snapshotStore.readSnapshot(safetySnapshotId);
      expect(safety.metadata).toMatchObject({
        caller: "integration",
        tier: "deploy",
        deployment_type: "flows",
        rev_before: deployed.rev,
        snapshot_kind: "rollback",
        chit_request_id: rolloutApproval.chit_request_id,
      });
      expect(safety.metadata.note).toContain(preDeploySnapshotId);
      expect(snapshotStore.listSnapshots()).toHaveLength(2);

      expect(fakeChit.requests).toHaveLength(4);
      expect(fakeChit.requests.every((request) => request.authorization === CHIT_AUTH)).toBe(true);
      expect(fakeChit.requests.every((request) => request.body.action === "deploy_approval")).toBe(true);
      expect(
        fakeChit.requests.every(
          (request) =>
            typeof request.body.binding_hash === "string" && request.body.binding_hash.length === 64,
        ),
      ).toBe(true);
      expect(fakeChit.requests[3]?.body).toMatchObject({
        deploy_id: `rollback-${preDeploySnapshotId}`,
        deployment_type: "flows",
      });
    } finally {
      if (restoreFlows !== undefined) {
        try {
          const latest = await client.getFlows();
          await client.postFlows({
            flows: restoreFlows,
            rev: latest.rev,
            deploymentType: "flows",
          });
        } catch {
          // best-effort restore; the container is discarded after the job
        }
      }
      await fakeChit.close();
      comms.stop();
      draftStore.close();
      rmSync(work, { recursive: true, force: true });
    }
  });
});
