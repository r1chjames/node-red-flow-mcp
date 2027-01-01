import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog } from "../../src/audit.js";
import { createMcpServer, STDIO_IDENTITY } from "../../src/server.js";
import { SnapshotStore } from "../../src/snapshots/store.js";
import { ToolRegistry } from "../../src/tiers.js";
import { registerAllTools } from "../../src/tools/index.js";

let tmp: string;
let workRepo: string;
let savedRepoPath: string | undefined;
let cleanup: Array<() => Promise<void>> = [];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "snapshots-tools-"));
  const bare = join(tmp, "node-red-flows.git");
  workRepo = join(tmp, "node-red-flows");
  git(tmp, ["init", "--bare", "--initial-branch=main", bare]);
  git(tmp, ["clone", bare, workRepo]);
  savedRepoPath = process.env.SNAPSHOT_REPO_PATH;
  process.env.SNAPSHOT_REPO_PATH = workRepo;
  cleanup = [];
});

afterEach(async () => {
  for (const fn of cleanup) await fn();
  if (savedRepoPath === undefined) delete process.env.SNAPSHOT_REPO_PATH;
  else process.env.SNAPSHOT_REPO_PATH = savedRepoPath;
  rmSync(tmp, { recursive: true, force: true });
});

interface Connected {
  client: Client;
  registry: ToolRegistry;
}

async function connect(): Promise<Connected> {
  const registry = new ToolRegistry();
  const server = createMcpServer({
    identity: STDIO_IDENTITY,
    registry,
    audit: new AuditLog(join(tmp, "audit.jsonl")),
    registerTools: (registrar, context) => registerAllTools(registrar, context),
  });
  const client = new Client({ name: "snapshots-test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  return { client, registry };
}

interface ToolResponse {
  isError: boolean;
  json: Record<string, unknown>;
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResponse> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const first = result.content[0];
  const text = first && first.type === "text" ? first.text : "";
  return {
    isError: result.isError === true,
    json: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
  };
}

describe("list_snapshots tool", () => {
  it("is registered at read tier with an optional bounded limit", async () => {
    const { client, registry } = await connect();
    expect(registry.tierOf("list_snapshots")).toBe("read");

    const listed = await client.listTools();
    const tool = listed.tools.find((candidate) => candidate.name === "list_snapshots");
    expect(tool).toBeDefined();
    const schema = tool?.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties)).toEqual(["limit"]);
    expect(schema.properties.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 100 });
    expect(schema.required).toBeUndefined();
  });

  it("returns snapshot metadata newest-first with default and explicit limit", async () => {
    let clock = Date.parse("2025-02-01T00:00:00.000Z");
    const store = new SnapshotStore({ repoPath: workRepo, now: () => (clock += 1000) });
    const flows = [{ id: "tab-1", type: "tab", label: "Heating" }];
    const first = store.commitSnapshot({
      flows,
      metadata: {
        caller: "client-a",
        tier: "deploy",
        note: "first",
        diff_summary: "+1 node",
        chit_request_id: "chit-1",
        deployment_type: "nodes",
        rev_before: "rev-1",
      },
    });
    const second = store.commitSnapshot({
      flows,
      metadata: {
        caller: "client-b",
        tier: "deploy",
        note: "second",
        diff_summary: "+2 nodes",
        chit_request_id: "chit-2",
        deployment_type: "full",
        rev_before: "rev-2",
      },
    });

    const { client } = await connect();
    const all = await callTool(client, "list_snapshots");
    expect(all.isError).toBe(false);
    expect(all.json.count).toBe(2);
    const snapshots = all.json.snapshots as Array<Record<string, unknown>>;
    expect(snapshots.map((s) => s.id)).toEqual([second.id, first.id]);
    expect(snapshots[0]).toMatchObject({
      id: second.id,
      caller: "client-b",
      tier: "deploy",
      note: "second",
      diff_summary: "+2 nodes",
      chit_request_id: "chit-2",
      deployment_type: "full",
      rev_before: "rev-2",
    });

    const limited = await callTool(client, "list_snapshots", { limit: 1 });
    expect(limited.isError).toBe(false);
    expect(limited.json.count).toBe(1);
    expect((limited.json.snapshots as Array<Record<string, unknown>>)[0]?.id).toBe(second.id);
  });

  it("rejects invalid limits with ERR_SCHEMA_VALIDATION", async () => {
    const { client } = await connect();
    for (const limit of [0, 101, 1.5, "5"]) {
      const result = await callTool(client, "list_snapshots", { limit });
      expect(result.isError).toBe(true);
      expect(result.json.code).toBe("ERR_SCHEMA_VALIDATION");
    }
  });

  it("reports a clear error when SNAPSHOT_REPO_PATH holds something else", async () => {
    const other = join(tmp, "photos");
    mkdirSync(other);
    writeFileSync(join(other, "cat.jpg"), "");
    process.env.SNAPSHOT_REPO_PATH = other;
    const { client } = await connect();
    const result = await callTool(client, "list_snapshots");
    expect(result.isError).toBe(true);
    expect(String(result.json.message)).toContain("not a usable git repository");
  });
});
