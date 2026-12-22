import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildDraftExport } from "../src/diff/index.js";
import { draftPatch } from "../src/draft/patch.js";
import { draftBegin } from "../src/draft/session.js";
import { DraftStore } from "../src/draft/store.js";
import { NodeRedClient } from "../src/nodered/client.js";
import type { NodeRedNode } from "../src/nodered/types.js";

// Runs only in integration.yml against the real Node-RED 5.0.10 container; skips locally without Docker.
const TOKEN = process.env.NODE_RED_TOKEN;
const BASE_URL = process.env.NODE_RED_URL ?? "http://127.0.0.1:1880";
const integration = TOKEN ? describe : describe.skip;

function makeClient(): NodeRedClient {
  if (!TOKEN) throw new Error("NODE_RED_TOKEN is not set");
  return new NodeRedClient({ baseUrl: BASE_URL, token: TOKEN });
}

integration("draft_export into real Node-RED", () => {
  it("exports paste-ready JSON that imports and round-trips through the container", async () => {
    const client = makeClient();
    const original = await client.getFlows();
    const work = mkdtempSync(join(tmpdir(), "export-integration-"));
    const store = new DraftStore({ dir: join(work, "drafts"), persist: false, sweepIntervalMs: 0 });
    const owner = { client: "integration", tier: "stage" as const };
    try {
      const begun = await draftBegin(
        { store, client },
        { owner, flow_ids: ["tab_integration"], description: "export integration" },
      );
      const stamp = Date.now();
      const label = `Export IT ${stamp}`;
      const func = `msg.payload = ${stamp};\nreturn msg;`;
      await draftPatch(
        { store },
        {
          draft_id: begun.draft_id,
          ownerClient: owner.client,
          callerTier: "stage",
          ops: [
            { op: "update_tab", id: "tab_integration", fields: { label } },
            { op: "update_node", id: "fn_fixture", fields: { func } },
          ],
        },
      );

      const exported = buildDraftExport(store.get(begun.draft_id, owner.client), "tab_integration");
      expect(exported.flow_ids).toEqual(["tab_integration"]);
      const imported = JSON.parse(JSON.stringify(exported.flows)) as NodeRedNode[];
      const importedIds = imported.map((node) => node.id);
      expect(importedIds).toEqual([
        "subflow_fixture",
        "tab_integration",
        "fn_fixture",
        "mqtt_in_fixture",
        "sf_fn_fixture",
        "sf_instance_fixture",
        "sw_fixture",
        "cfg_mqtt_fixture",
      ]);
      expect(importedIds.filter((id) => id === "cfg_mqtt_fixture")).toHaveLength(1);

      // Node-RED editor import merges nodes by id; deploy the imported array into the container.
      const merged = new Map(original.flows.map((node) => [node.id, node] as const));
      for (const node of imported) merged.set(node.id, node);
      const before = await client.getFlows();
      await client.postFlows({ flows: [...merged.values()], rev: before.rev, deploymentType: "nodes" });

      const after = await client.getFlows();
      expect(after.rev).not.toBe(before.rev);
      const exportedIds = new Set(importedIds);
      const scopedAfter = after.flows.filter((node) => exportedIds.has(node.id));
      expect(scopedAfter.map((node) => node.id).sort()).toEqual([...importedIds].sort());
      for (const exportedNode of imported) {
        const afterNode = after.flows.find((node) => node.id === exportedNode.id);
        expect(afterNode, `node ${exportedNode.id} after import`).toEqual(exportedNode);
      }
      expect(after.flows.find((node) => node.id === "tab_integration")?.label).toBe(label);
      expect(after.flows.find((node) => node.id === "fn_fixture")?.func).toBe(func);
      expect(after.flows.find((node) => node.id === "fn_fixture")?.wires).toEqual([["sw_fixture"]]);
      expect(after.flows.find((node) => node.id === "mqtt_in_fixture")?.broker).toBe("cfg_mqtt_fixture");
      expect(after.flows.find((node) => node.id === "sf_instance_fixture")?.type).toBe(
        "subflow:subflow_fixture",
      );
      expect(after.flows.find((node) => node.id === "sf_fn_fixture")?.z).toBe("subflow_fixture");
    } finally {
      try {
        const latest = await client.getFlows();
        await client.postFlows({ flows: original.flows, rev: latest.rev, deploymentType: "nodes" });
      } catch {
        // best-effort restore; the container is discarded after the job
      }
      store.close();
      rmSync(work, { recursive: true, force: true });
    }
  });
});
