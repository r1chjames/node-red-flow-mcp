import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog } from "../../src/audit.js";
import type { ClientIdentity } from "../../src/auth.js";
import { approvalBindingHash } from "../../src/chit/client.js";
import { PendingApprovalStore } from "../../src/deploy/approvals.js";
import {
  NoneApprovalBackend,
  type ApprovalBackend,
  type ApprovalRequest,
  type ApprovalTicket,
} from "../../src/deploy/state.js";
import { DraftStore } from "../../src/draft/store.js";
import { NodeRedClient } from "../../src/nodered/client.js";
import type { NodeRedNode, NodeSetInfo } from "../../src/nodered/types.js";
import { PaletteCache } from "../../src/palette/cache.js";
import { createMcpServer, type ServerContext, type ToolRegistrar } from "../../src/server.js";
import { ToolRegistry } from "../../src/tiers.js";
import { registerAdminTools, type AdminToolsOptions } from "../../src/tools/admin.js";
import { registerDraftTools } from "../../src/tools/draft.js";
import { registerAllTools } from "../../src/tools/index.js";
import { registerPaletteTools } from "../../src/tools/palette.js";
import { startMockNodeRed, type MockNodeRed, type MockReply } from "../mock-nodered.js";

const ADMIN_IDENTITY: ClientIdentity = { client: "admin", tier: "admin" };
const READ_IDENTITY: ClientIdentity = { client: "reader", tier: "read" };
const STAGE_IDENTITY: ClientIdentity = { client: "stager", tier: "stage" };
const DEPLOY_IDENTITY: ClientIdentity = { client: "deployer", tier: "deploy" };

const BASE_HTML = readFileSync(new URL("../fixtures/palette/nodes.html", import.meta.url), "utf8");
const BASE_NODE_SETS = JSON.parse(
  readFileSync(new URL("../fixtures/palette/nodes-list.json", import.meta.url), "utf8"),
) as NodeSetInfo[];

const FIXTURE_TYPE = "mcp-fixture";
const FIXTURE_MODULE = "node-red-contrib-mcp-fixture";
const FIXTURE_MARKUP = `<!-- --- [red-module:${FIXTURE_MODULE}/10-mcp-fixture.html] --- -->
<script type="text/javascript">
  RED.nodes.registerType("${FIXTURE_TYPE}", {
    category: "mcp-test",
    defaults: { name: { value: "" } },
    inputs: 1,
    outputs: 1,
  });
</script>
`;

const ACME_MODULE = "node-red-contrib-acme";
const ACME_MARKER_START = "<!-- --- [red-module:node-red-contrib-acme/10-acme.html] --- -->";

interface AdminMockState {
  nodeSets: NodeSetInfo[];
  html: string;
  flows: NodeRedNode[];
  rev: string;
  installCalls: Array<{ module: string; version?: string }>;
  removeCalls: string[];
  runtimeStateCalls: string[];
  onInstall?: (module: string, version?: string) => void;
  onRemove?: (module: string) => void;
}

function freshState(overrides: Partial<AdminMockState> = {}): AdminMockState {
  return {
    nodeSets: structuredClone(BASE_NODE_SETS),
    html: BASE_HTML,
    flows: [{ id: "tab_safe", type: "tab", label: "Safe" }],
    rev: "rev-1",
    installCalls: [],
    removeCalls: [],
    runtimeStateCalls: [],
    ...overrides,
  };
}

function startAdminMock(state: AdminMockState): Promise<MockNodeRed> {
  return startMockNodeRed((req): MockReply => {
    if (req.method === "GET" && req.path === "/settings") return { body: {} };
    if (req.method === "GET" && req.path === "/nodes") {
      if (req.headers.accept === "application/json") return { body: state.nodeSets };
      if (req.headers.accept === "text/html") return { body: state.html };
      return { status: 415, body: { message: "unexpected accept" } };
    }
    if (req.method === "GET" && req.path === "/flows") {
      return { body: { rev: state.rev, flows: state.flows } };
    }
    if (req.method === "POST" && req.path === "/nodes") {
      const body = (req.body ?? {}) as { module?: string; version?: string };
      const call: { module: string; version?: string } = { module: String(body.module) };
      if (body.version !== undefined) call.version = body.version;
      state.installCalls.push(call);
      state.onInstall?.(call.module, call.version);
      return {
        body: { module: call.module, ...(call.version !== undefined ? { version: call.version } : {}) },
      };
    }
    if (req.method === "DELETE" && req.path.startsWith("/nodes/")) {
      const module = decodeURIComponent(req.path.slice("/nodes/".length));
      state.removeCalls.push(module);
      state.onRemove?.(module);
      return { status: 204 };
    }
    if (req.method === "POST" && req.path === "/flows/state") {
      const body = (req.body ?? {}) as { state?: string };
      const next = String(body.state);
      state.runtimeStateCalls.push(next);
      return { body: { state: next } };
    }
    return { status: 404, body: { message: "no route" } };
  });
}

function addFixtureModule(state: AdminMockState): void {
  state.nodeSets.push({
    id: `${FIXTURE_MODULE}/10-mcp-fixture`,
    name: "10-mcp-fixture.html",
    module: FIXTURE_MODULE,
    types: [FIXTURE_TYPE],
    enabled: true,
  });
  state.html += FIXTURE_MARKUP;
}

function removeAcmeModule(state: AdminMockState): void {
  state.nodeSets = state.nodeSets.filter((set) => set.module !== ACME_MODULE);
  const start = state.html.indexOf(ACME_MARKER_START);
  if (start !== -1) state.html = state.html.slice(0, start);
}

class DeniedBackend implements ApprovalBackend {
  readonly kind = "none" as const;
  readonly requests: ApprovalRequest[] = [];

  constructor(private readonly status: "denied" | "expired" = "denied") {}

  async requestApproval(request: ApprovalRequest): Promise<ApprovalTicket> {
    this.requests.push(request);
    return { status: this.status, chit_request_id: "chit-1", reason: "not allowed" };
  }

  async pollApproval(): Promise<ApprovalTicket> {
    return { status: this.status, chit_request_id: "chit-1", reason: "not allowed" };
  }
}

class SwitchableBackend implements ApprovalBackend {
  readonly kind = "chit" as const;
  readonly requests: ApprovalRequest[] = [];
  status: "pending" | "approved" = "pending";

  async requestApproval(request: ApprovalRequest): Promise<ApprovalTicket> {
    this.requests.push(request);
    return { status: "pending", chit_request_id: "chit-77" };
  }

  async pollApproval(): Promise<ApprovalTicket> {
    return { status: this.status, chit_request_id: "chit-77" };
  }
}

class ScriptedChitBackend implements ApprovalBackend {
  readonly kind = "chit" as const;
  readonly requests: ApprovalRequest[] = [];
  private polls = 0;

  async requestApproval(request: ApprovalRequest): Promise<ApprovalTicket> {
    this.requests.push(request);
    return { status: "pending", chit_request_id: "chit-42" };
  }

  async pollApproval(): Promise<ApprovalTicket> {
    this.polls += 1;
    return this.polls < 2
      ? { status: "pending", chit_request_id: "chit-42" }
      : { status: "approved", chit_request_id: "chit-42" };
  }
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

let tmp: string;
let mock: MockNodeRed | undefined;
let cleanup: Array<() => Promise<void>> = [];
let savedApproval: string | undefined;
let savedUrl: string | undefined;
let savedToken: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "admin-tools-test-"));
  cleanup = [];
  savedApproval = process.env.DEPLOY_APPROVAL;
  savedUrl = process.env.NODERED_URL;
  savedToken = process.env.NODERED_TOKEN;
  delete process.env.DEPLOY_APPROVAL;
});

afterEach(async () => {
  for (const fn of cleanup) await fn();
  await mock?.close();
  mock = undefined;
  if (savedApproval === undefined) delete process.env.DEPLOY_APPROVAL;
  else process.env.DEPLOY_APPROVAL = savedApproval;
  if (savedUrl === undefined) delete process.env.NODERED_URL;
  else process.env.NODERED_URL = savedUrl;
  if (savedToken === undefined) delete process.env.NODERED_TOKEN;
  else process.env.NODERED_TOKEN = savedToken;
  rmSync(tmp, { recursive: true, force: true });
});

interface ConnectOptions {
  identity?: ClientIdentity;
  state?: AdminMockState;
  admin?: Partial<AdminToolsOptions>;
  withPalette?: boolean;
  withDraft?: boolean;
  registerAll?: boolean;
}

async function connect(
  options: ConnectOptions = {},
): Promise<{ client: Client; registry: ToolRegistry; state: AdminMockState }> {
  const state = options.state ?? freshState();
  mock = await startAdminMock(state);
  const nodeRed = new NodeRedClient({ baseUrl: mock.baseUrl, token: "admin-token" });
  process.env.NODERED_URL = mock.baseUrl;
  process.env.NODERED_TOKEN = "admin-token";
  const registry = new ToolRegistry();
  const cache = new PaletteCache({ source: nodeRed });
  const server = createMcpServer({
    identity: options.identity ?? ADMIN_IDENTITY,
    registry,
    audit: new AuditLog(join(tmp, "audit.jsonl")),
    registerTools: (registrar: ToolRegistrar, context: ServerContext) => {
      if (options.registerAll) {
        registerAllTools(registrar, context);
        return;
      }
      if (options.withPalette) {
        registerPaletteTools(registrar, context, { client: nodeRed, cache });
      }
      if (options.withDraft) {
        const draftStore = new DraftStore({
          dir: join(tmp, "drafts"),
          now: () => Date.now(),
          sweepIntervalMs: 0,
        });
        cleanup.push(async () => draftStore.close());
        registerDraftTools(registrar, context, { client: nodeRed, store: draftStore, cache });
      }
      registerAdminTools(registrar, context, {
        client: nodeRed,
        cache,
        pendingStore: new PendingApprovalStore({ dir: join(tmp, "approvals") }),
        approvalTimeoutMs: 100,
        pollIntervalMs: 10,
        sleep: async (ms: number) => {
          await Promise.resolve(ms);
        },
        ...options.admin,
      });
    },
  });
  const client = new Client({ name: "admin-test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  return { client, registry, state };
}

describe("admin tool registration", () => {
  it("registers the three admin tools at admin tier with strict schemas and no set_context", () => {
    const definitions: Array<{ name: string; tier: string; inputSchema?: Record<string, unknown> }> = [];
    const registrar: ToolRegistrar = {
      registerTool: (definition) =>
        definitions.push({
          name: definition.name,
          tier: definition.tier,
          inputSchema: definition.inputSchema as Record<string, unknown> | undefined,
        }),
    };
    const context: ServerContext = {
      identity: ADMIN_IDENTITY,
      audit: new AuditLog(join(tmp, "audit.jsonl")),
      registry: new ToolRegistry(),
    };

    registerAdminTools(registrar, context);

    expect(definitions.map((definition) => definition.name).sort()).toEqual([
      "install_module",
      "remove_module",
      "set_runtime_state",
    ]);
    for (const definition of definitions) expect(definition.tier).toBe("admin");
    expect(
      Object.keys(definitions.find((d) => d.name === "install_module")?.inputSchema ?? {}).sort(),
    ).toEqual(["module", "request_id", "version"]);
    expect(Object.keys(definitions.find((d) => d.name === "remove_module")?.inputSchema ?? {})).toEqual([
      "module",
      "request_id",
    ]);
    expect(Object.keys(definitions.find((d) => d.name === "set_runtime_state")?.inputSchema ?? {})).toEqual([
      "state",
      "request_id",
    ]);
  });

  it("is wired through registerAllTools and refuses read/stage/deploy callers with ERR_TIER_FORBIDDEN", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["install_module", { module: FIXTURE_MODULE }],
      ["remove_module", { module: ACME_MODULE }],
      ["set_runtime_state", { state: "start" }],
    ];
    for (const identity of [READ_IDENTITY, STAGE_IDENTITY, DEPLOY_IDENTITY]) {
      const { client, registry, state } = await connect({ identity, registerAll: true });
      expect(registry.tierOf("install_module")).toBe("admin");
      expect(registry.tierOf("remove_module")).toBe("admin");
      expect(registry.tierOf("set_runtime_state")).toBe("admin");
      expect(registry.tierOf("set_context")).toBeUndefined();
      for (const [name, args] of calls) {
        const result = await callTool(client, name, args);
        expect(result.isError).toBe(true);
        expect(result.json.code).toBe("ERR_TIER_FORBIDDEN");
      }
      expect(state.installCalls).toEqual([]);
      expect(state.removeCalls).toEqual([]);
      expect(state.runtimeStateCalls).toEqual([]);
    }
  });

  it("rejects empty module/state arguments with ERR_SCHEMA_VALIDATION and no HTTP calls", async () => {
    const { client, state } = await connect();
    for (const [name, args] of [
      ["install_module", { module: "" }],
      ["remove_module", { module: "" }],
      ["set_runtime_state", { state: "restart" }],
    ] as Array<[string, Record<string, unknown>]>) {
      const result = await callTool(client, name, args);
      expect(result.isError).toBe(true);
      expect(result.json.code).toBe("ERR_SCHEMA_VALIDATION");
    }
    expect(mock?.requests).toHaveLength(0);
    expect(state.installCalls).toEqual([]);
  });

  it("rejects path/argument injection in remove_module and accepts a scoped package name", async () => {
    const { client, state } = await connect();
    for (const module of ["../flows", "acme#x", "a?x=1", "a/b"]) {
      const result = await callTool(client, "remove_module", { module });
      expect(result.isError).toBe(true);
      expect(result.json.code).toBe("ERR_SCHEMA_VALIDATION");
    }
    expect(mock?.requests).toHaveLength(0);
    expect(state.removeCalls).toEqual([]);

    const scoped = await callTool(client, "remove_module", { module: "@scope/pkg" });
    expect(scoped.isError).toBe(false);
    expect(state.removeCalls).toEqual(["@scope/pkg"]);
    expect(mock?.requests.find((request) => request.method === "DELETE")?.path).toBe("/nodes/@scope/pkg");
  });
});

describe("admin approvals", () => {
  it("requests approval for each tool bound to tool+args+base_rev+admin type and denies with no mutation", async () => {
    const state = freshState();
    const backend = new DeniedBackend();
    const { client } = await connect({ state, admin: { backend } });

    const install = await callTool(client, "install_module", { module: FIXTURE_MODULE, version: "1.0.0" });
    expect(install.isError).toBe(true);
    expect(install.json.code).toBe("ERR_APPROVAL_DENIED");
    expect(state.installCalls).toEqual([]);

    const remove = await callTool(client, "remove_module", { module: ACME_MODULE });
    expect(remove.isError).toBe(true);
    expect(remove.json.code).toBe("ERR_APPROVAL_DENIED");
    expect(state.removeCalls).toEqual([]);

    const runtime = await callTool(client, "set_runtime_state", { state: "stop" });
    expect(runtime.isError).toBe(true);
    expect(runtime.json.code).toBe("ERR_APPROVAL_DENIED");
    expect(state.runtimeStateCalls).toEqual([]);

    expect(backend.requests).toHaveLength(3);
    expect(backend.requests.map((request) => request.deployment_type)).toEqual(["admin", "admin", "admin"]);
    expect(backend.requests[0]).toMatchObject({
      deploy_id: expect.stringContaining("install_module"),
      base_rev: "",
      binding_hash: approvalBindingHash({
        diff: { tool: "install_module", args: { module: FIXTURE_MODULE, version: "1.0.0" } },
        base_rev: "",
        deployment_type: "admin",
      }),
    });
    expect(backend.requests[1]).toMatchObject({
      base_rev: "rev-1",
      binding_hash: approvalBindingHash({
        diff: { tool: "remove_module", args: { module: ACME_MODULE } },
        base_rev: "rev-1",
        deployment_type: "admin",
      }),
    });
    expect(backend.requests[2]).toMatchObject({
      base_rev: "",
      binding_hash: approvalBindingHash({
        diff: { tool: "set_runtime_state", args: { state: "stop" } },
        base_rev: "",
        deployment_type: "admin",
      }),
    });
    const writes = mock?.requests.filter((request) => request.method !== "GET") ?? [];
    expect(writes).toEqual([]);
  });

  it("returns ERR_APPROVAL_DENIED for an expired approval with no mutation", async () => {
    const state = freshState();
    const backend = new DeniedBackend("expired");
    const { client } = await connect({ state, admin: { backend } });

    const result = await callTool(client, "install_module", { module: FIXTURE_MODULE });
    expect(result.isError).toBe(true);
    expect(result.json.code).toBe("ERR_APPROVAL_DENIED");
    expect(result.json.details).toMatchObject({ tool: "install_module", backend: "none", status: "expired" });
    expect(state.installCalls).toEqual([]);
    expect(mock?.requests).toHaveLength(0);
  });

  it("polls the chit backend until approved and surfaces its request id", async () => {
    const state = freshState();
    const backend = new ScriptedChitBackend();
    const { client } = await connect({ state, admin: { backend } });

    const result = await callTool(client, "install_module", { module: FIXTURE_MODULE });
    expect(result.isError).toBe(false);
    expect(result.json.approval).toEqual({
      backend: "chit",
      status: "approved",
      chit_request_id: "chit-42",
    });
    expect(state.installCalls).toEqual([{ module: FIXTURE_MODULE }]);
    expect(backend.requests).toHaveLength(1);
  });

  it("returns pending at the timeout, then resumes the same request with request_id once approved", async () => {
    const state = freshState();
    const backend = new SwitchableBackend();
    let clock = 1_700_000_000_000;
    const { client } = await connect({
      state,
      admin: {
        backend,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          await Promise.resolve();
        },
      },
    });

    const first = await callTool(client, "install_module", { module: FIXTURE_MODULE });
    expect(first.isError).toBe(false);
    expect(first.json).toMatchObject({
      tool: "install_module",
      status: "pending",
      approval: { backend: "chit", status: "pending", chit_request_id: "chit-77" },
    });
    expect(typeof first.json.request_id).toBe("string");
    expect(state.installCalls).toEqual([]);
    expect(backend.requests).toHaveLength(1);

    backend.status = "approved";
    const resumed = await callTool(client, "install_module", {
      module: FIXTURE_MODULE,
      request_id: first.json.request_id,
    });
    expect(resumed.isError).toBe(false);
    expect(resumed.json.approval).toEqual({
      backend: "chit",
      status: "approved",
      chit_request_id: "chit-77",
    });
    expect(backend.requests).toHaveLength(1);
    expect(state.installCalls).toEqual([{ module: FIXTURE_MODULE }]);
  });

  it("sends caller, diff summary, affected tabs and protected flag with the admin approval request", async () => {
    const state = freshState();
    const backend = new SwitchableBackend();
    let clock = 1_700_000_000_000;
    const { client } = await connect({
      state,
      admin: {
        backend,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          await Promise.resolve();
        },
      },
    });
    const result = await callTool(client, "set_runtime_state", { state: "stop" });
    expect(result.json.status).toBe("pending");
    expect(backend.requests[0]).toMatchObject({
      deployment_type: "admin",
      caller: "admin",
      affected_tabs: [],
      protected: false,
      diff_summary: 'set_runtime_state {"state":"stop"}',
      note: "set runtime state stop",
    });
  });

  it("refuses to resume a request that belongs to another tool or was created for other arguments", async () => {
    const state = freshState();
    const backend = new SwitchableBackend();
    let clock = 1_700_000_000_000;
    const { client } = await connect({
      state,
      admin: {
        backend,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          await Promise.resolve();
        },
      },
    });

    const first = await callTool(client, "install_module", { module: FIXTURE_MODULE });
    expect(first.json.status).toBe("pending");

    const wrongTool = await callTool(client, "remove_module", {
      module: ACME_MODULE,
      request_id: first.json.request_id,
    });
    expect(wrongTool.isError).toBe(true);
    expect(wrongTool.json.code).toBe("ERR_SCHEMA_VALIDATION");

    const wrongArgs = await callTool(client, "install_module", {
      module: ACME_MODULE,
      request_id: first.json.request_id,
    });
    expect(wrongArgs.isError).toBe(true);
    expect(wrongArgs.json.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(state.installCalls).toEqual([]);
    expect(state.removeCalls).toEqual([]);
  });

  it("executes with DEPLOY_APPROVAL=none on the approval poll without an injected backend", async () => {
    const state = freshState();
    const { client } = await connect({ state });

    const result = await callTool(client, "set_runtime_state", { state: "stop" });
    expect(result.isError).toBe(false);
    expect(result.json.approval).toEqual({ backend: "none", status: "approved" });
    expect(state.runtimeStateCalls).toEqual(["stop"]);
  });
});

class LateNodeBackend implements ApprovalBackend {
  readonly kind = "none" as const;

  constructor(private readonly state: AdminMockState) {}

  async requestApproval(): Promise<ApprovalTicket> {
    return { status: "pending" };
  }

  async pollApproval(): Promise<ApprovalTicket> {
    this.state.flows.push({ id: "acme_late", type: "acme-sensor", z: "tab_safe" });
    return { status: "approved" };
  }
}

describe("remove_module", () => {
  it("refuses with ERR_SCHEMA_VALIDATION naming blocking node ids and never calls DELETE", async () => {
    const state = freshState({
      flows: [
        { id: "tab_safe", type: "tab", label: "Safe" },
        { id: "acme_1", type: "acme-sensor", z: "tab_safe", name: "Sensor" },
      ],
    });
    const backend = new NoneApprovalBackend();
    const { client } = await connect({ state, admin: { backend } });

    const result = await callTool(client, "remove_module", { module: ACME_MODULE });
    expect(result.isError).toBe(true);
    expect(result.json.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(result.json.details).toEqual({
      module: ACME_MODULE,
      types: ["acme-config", "acme-sensor"],
      blocking_node_ids: ["acme_1"],
    });
    expect(state.removeCalls).toEqual([]);
    expect(mock?.requests.some((request) => request.method === "DELETE")).toBe(false);
  });

  it("re-checks active nodes after approval and refuses if a node appeared during the wait", async () => {
    const state = freshState();
    const backend = new LateNodeBackend(state);
    const { client } = await connect({ state, admin: { backend } });

    const result = await callTool(client, "remove_module", { module: ACME_MODULE });
    expect(result.isError).toBe(true);
    expect(result.json.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(result.json.details).toEqual({
      module: ACME_MODULE,
      types: ["acme-config", "acme-sensor"],
      blocking_node_ids: ["acme_late"],
    });
    expect(state.removeCalls).toEqual([]);
    expect(mock?.requests.some((request) => request.method === "DELETE")).toBe(false);
  });

  it("removes a module with zero users, invalidates the shared palette cache and forwards the module", async () => {
    const state = freshState();
    state.onRemove = () => removeAcmeModule(state);
    const { client } = await connect({ state, withPalette: true });

    const before = await callTool(client, "get_node_schema", { type: "acme-sensor" });
    expect(before.isError).toBe(false);
    const readsBefore =
      mock?.requests.filter((request) => request.method === "GET" && request.path === "/nodes").length ?? 0;

    const result = await callTool(client, "remove_module", { module: ACME_MODULE });
    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({
      tool: "remove_module",
      module: ACME_MODULE,
      removed: true,
      types: ["acme-config", "acme-sensor"],
      approval: { backend: "none", status: "approved" },
    });
    expect(state.removeCalls).toEqual([ACME_MODULE]);
    expect(mock?.requests.find((request) => request.method === "DELETE")?.path).toBe(`/nodes/${ACME_MODULE}`);
    expect(
      mock?.requests.find((request) => request.method === "DELETE")?.headers["node-red-api-version"],
    ).toBe("v2");

    const after = await callTool(client, "get_node_schema", { type: "acme-sensor" });
    expect(after.isError).toBe(true);
    expect(after.json.code).toBe("ERR_UNKNOWN_NODE_TYPE");
    const readsAfter =
      mock?.requests.filter((request) => request.method === "GET" && request.path === "/nodes").length ?? 0;
    expect(readsAfter).toBeGreaterThan(readsBefore);
  });
});

describe("install_module", () => {
  it("forwards module/version, invalidates the shared palette cache and exposes the newly installed type", async () => {
    const state = freshState();
    state.onInstall = () => addFixtureModule(state);
    const { client } = await connect({ state, withPalette: true });

    const before = await callTool(client, "get_node_schema", { type: FIXTURE_TYPE });
    expect(before.isError).toBe(true);
    expect(before.json.code).toBe("ERR_UNKNOWN_NODE_TYPE");
    const readsBefore =
      mock?.requests.filter((request) => request.method === "GET" && request.path === "/nodes").length ?? 0;

    const installed = await callTool(client, "install_module", {
      module: FIXTURE_MODULE,
      version: "1.2.3",
    });
    expect(installed.isError).toBe(false);
    expect(installed.json).toEqual({
      tool: "install_module",
      module: FIXTURE_MODULE,
      version: "1.2.3",
      installed: true,
      approval: { backend: "none", status: "approved" },
    });
    expect(state.installCalls).toEqual([{ module: FIXTURE_MODULE, version: "1.2.3" }]);
    const post = mock?.requests.find((request) => request.method === "POST" && request.path === "/nodes");
    expect(post?.body).toEqual({ module: FIXTURE_MODULE, version: "1.2.3" });

    const after = await callTool(client, "get_node_schema", { type: FIXTURE_TYPE });
    expect(after.isError).toBe(false);
    expect(after.json).toMatchObject({ type: FIXTURE_TYPE, module: FIXTURE_MODULE, category: "mcp-test" });
    const readsAfter =
      mock?.requests.filter((request) => request.method === "GET" && request.path === "/nodes").length ?? 0;
    expect(readsAfter).toBeGreaterThan(readsBefore);

    const listed = await callTool(client, "list_node_types", { module: FIXTURE_MODULE });
    expect(listed.isError).toBe(false);
    expect((listed.json.node_types as Array<{ type: string }>).map((entry) => entry.type)).toEqual([
      FIXTURE_TYPE,
    ]);
  });

  it("installs without version when omitted", async () => {
    const state = freshState();
    state.onInstall = () => addFixtureModule(state);
    const { client } = await connect({ state });

    const result = await callTool(client, "install_module", { module: FIXTURE_MODULE });
    expect(result.isError).toBe(false);
    expect(result.json.version).toBeUndefined();
    expect(state.installCalls).toEqual([{ module: FIXTURE_MODULE }]);
  });

  it("refuses URLs, git sources, paths and malformed versions before any HTTP call", async () => {
    const state = freshState();
    const { client } = await connect({ state });

    const badModules = [
      "https://example.com/evil.tgz",
      "git+https://github.com/evil/module.git",
      "git://github.com/evil/module.git",
      "/data/mcp-fixture",
      "../flows",
      "a/b",
      "file:/tmp/module",
    ];
    for (const module of badModules) {
      const result = await callTool(client, "install_module", { module });
      expect(result.isError).toBe(true);
      expect(result.json.code).toBe("ERR_SCHEMA_VALIDATION");
    }

    const badVersions = [
      "file:/tmp/x",
      "https://example.com/x.tgz",
      "1.0.0 || ",
      "latest",
      "1.0.0; rm -rf",
      "1.0.0 - ^2.0.0",
      "1.0.0-foo..bar",
      "^*",
      ">=x",
    ];
    for (const version of badVersions) {
      const result = await callTool(client, "install_module", { module: FIXTURE_MODULE, version });
      expect(result.isError).toBe(true);
      expect(result.json.code).toBe("ERR_SCHEMA_VALIDATION");
    }

    expect(mock?.requests).toHaveLength(0);
    expect(state.installCalls).toEqual([]);
  });

  it("accepts a scoped package name and semver ranges", async () => {
    const state = freshState();
    const { client } = await connect({ state });

    const scoped = await callTool(client, "install_module", { module: "@scope/pkg", version: "^1.2.0" });
    expect(scoped.isError).toBe(false);
    const ranged = await callTool(client, "install_module", {
      module: FIXTURE_MODULE,
      version: ">=1.0.0 <2.0.0",
    });
    expect(ranged.isError).toBe(false);
    const wildcard = await callTool(client, "install_module", {
      module: FIXTURE_MODULE,
      version: "* || 1.0.0",
    });
    expect(wildcard.isError).toBe(false);
    const hyphen = await callTool(client, "install_module", {
      module: FIXTURE_MODULE,
      version: "1.0.0 - 2.0.0",
    });
    expect(hyphen.isError).toBe(false);

    expect(state.installCalls).toEqual([
      { module: "@scope/pkg", version: "^1.2.0" },
      { module: FIXTURE_MODULE, version: ">=1.0.0 <2.0.0" },
      { module: FIXTURE_MODULE, version: "* || 1.0.0" },
      { module: FIXTURE_MODULE, version: "1.0.0 - 2.0.0" },
    ]);
  });

  it("shares the palette cache with draft tools so install invalidation reaches draft_patch add_node", async () => {
    const state = freshState();
    state.onInstall = () => addFixtureModule(state);
    const { client } = await connect({ state, withDraft: true });

    const begin = await callTool(client, "draft_begin", {});
    expect(begin.isError).toBe(false);
    const draftId = begin.json.draft_id as string;

    const before = await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "add_node", z: "tab_safe", type: FIXTURE_TYPE }],
    });
    expect(before.isError).toBe(true);
    expect(before.json.code).toBe("ERR_UNKNOWN_NODE_TYPE");
    const readsBefore =
      mock?.requests.filter((request) => request.method === "GET" && request.path === "/nodes").length ?? 0;

    const installed = await callTool(client, "install_module", { module: FIXTURE_MODULE });
    expect(installed.isError).toBe(false);

    const after = await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "add_node", z: "tab_safe", type: FIXTURE_TYPE }],
    });
    expect(after.isError).toBe(false);
    const readsAfter =
      mock?.requests.filter((request) => request.method === "GET" && request.path === "/nodes").length ?? 0;
    expect(readsAfter).toBeGreaterThan(readsBefore);
  });
});

describe("set_runtime_state", () => {
  it("forwards start and stop to POST /flows/state and includes the restart warning", async () => {
    const state = freshState();
    const { client } = await connect({ state });

    const stopped = await callTool(client, "set_runtime_state", { state: "stop" });
    expect(stopped.isError).toBe(false);
    expect(stopped.json).toMatchObject({
      tool: "set_runtime_state",
      state: "stop",
      approval: { backend: "none", status: "approved" },
    });
    expect(String(stopped.json.warning)).toMatch(/entire Node-RED flow runtime/i);
    expect(String(stopped.json.warning)).toMatch(/slow or network storage/i);
    expect(String(stopped.json.warning)).toMatch(/several minutes/);

    const started = await callTool(client, "set_runtime_state", { state: "start" });
    expect(started.isError).toBe(false);
    expect(started.json.state).toBe("start");

    expect(state.runtimeStateCalls).toEqual(["stop", "start"]);
    const posts = mock?.requests.filter(
      (request) => request.method === "POST" && request.path === "/flows/state",
    );
    expect(posts?.map((request) => request.body)).toEqual([{ state: "stop" }, { state: "start" }]);
    for (const post of posts ?? []) {
      expect(post.headers["node-red-api-version"]).toBe("v2");
    }
  });
});
