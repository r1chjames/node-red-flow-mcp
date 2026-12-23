import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog } from "../../src/audit.js";
import { HYGIENE_PROMPTS, buildHygienePrompt } from "../../src/prompts/hygiene.js";
import { createMcpServer } from "../../src/server.js";
import type { Tier } from "../../src/tiers.js";

let tmp: string;
let cleanup: Array<() => Promise<void>> = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "hygiene-prompt-test-"));
  cleanup = [];
});

afterEach(async () => {
  for (const fn of cleanup) await fn();
  rmSync(tmp, { recursive: true, force: true });
});

function textOf(result: { messages: Array<{ content: { type: string; text?: string } }> }): string {
  const content = result.messages[0]?.content;
  if (!content || content.type !== "text" || content.text === undefined) {
    throw new Error("expected text prompt content");
  }
  return content.text;
}

describe("hygiene prompt", () => {
  it("declares a read-tier prompt mapping", () => {
    expect(HYGIENE_PROMPTS).toEqual({ flow_hygiene: "read" });
  });

  it("covers the expected findings on the fixture flow set and stays read-only", () => {
    const fixture = JSON.parse(
      readFileSync(new URL("../fixtures/flows/sample-flows.json", import.meta.url), "utf8"),
    ) as { flows: Array<Record<string, unknown>> };
    expect(fixture.flows.some((node) => node.type === "tab" && node.disabled === true)).toBe(true);
    expect(fixture.flows.some((node) => node.type === "server-state-changed")).toBe(true);
    expect(fixture.flows.some((node) => node.type === "catch")).toBe(false);

    const text = textOf(buildHygienePrompt("flow_hygiene", "read", { focus: "hot water" }));
    for (const needle of [
      "list_flows",
      "get_flow",
      "outline",
      "get_debug",
      "get_status",
      "draft_validate",
      "draft_discard",
      "disabled",
      "catch",
      "duplicate mqtt",
      "ranked findings",
      "no findings",
    ]) {
      expect(text.toLowerCase()).toContain(needle.toLowerCase());
    }
    expect(text).toContain("never call draft_patch");
    expect(text).toContain("Never patch the draft");
    expect(text).toContain("hot water");
  });

  it("tier-gates prompt delivery like the other prompts", () => {
    const denied = JSON.parse(textOf(buildHygienePrompt("flow_hygiene", "none" as Tier))) as Record<
      string,
      unknown
    >;
    expect(denied).toMatchObject({
      code: "ERR_TIER_FORBIDDEN",
      prompt: "flow_hygiene",
      required_tier: "read",
    });
  });

  it("registers the prompt on the MCP server for a read-tier client", async () => {
    const server = createMcpServer({
      identity: { client: "hygiene-reader", tier: "read" },
      audit: new AuditLog(join(tmp, "audit.jsonl")),
    });
    const client = new Client({ name: "hygiene-test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    cleanup.push(async () => {
      await client.close();
      await server.close();
    });

    const listed = await client.listPrompts();
    const names = listed.prompts.map((prompt) => prompt.name);
    expect(names).toEqual(expect.arrayContaining(["flow_hygiene", "author_flow_from_spec"]));

    const hygiene = await client.getPrompt({ name: "flow_hygiene", arguments: { focus: "heating" } });
    expect(textOf(hygiene)).toContain("heating");
  });
});
