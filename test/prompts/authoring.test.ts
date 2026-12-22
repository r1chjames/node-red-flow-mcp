import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog } from "../../src/audit.js";
import { AUTHORING_PROMPTS, buildAuthoringPrompt } from "../../src/prompts/authoring.js";
import { createMcpServer } from "../../src/server.js";
import type { Tier } from "../../src/tiers.js";

let tmp: string;
let cleanup: Array<() => Promise<void>> = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "prompts-test-"));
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

describe("authoring prompts", () => {
  it("declares read-tier prompt mappings", () => {
    expect(AUTHORING_PROMPTS).toEqual({
      author_flow_from_spec: "read",
      review_change: "read",
    });
  });

  it("returns concise staged-authoring workflow instructions", () => {
    const text = textOf(
      buildAuthoringPrompt("author_flow_from_spec", "read", { spec: "Toggle a relay", flow_id: "tab_1" }),
    );
    for (const tool of [
      "draft_begin",
      "draft_patch",
      "draft_layout",
      "draft_validate",
      "draft_diff",
      "draft_export",
      "draft_rebase",
    ]) {
      expect(text).toContain(tool);
    }
    expect(text).toContain("ERR_STALE_REV");
    expect(text).toContain("Never force");
    expect(text).toContain("Toggle a relay");
    expect(text).toContain("tab_1");

    const review = textOf(buildAuthoringPrompt("review_change", "read", { draft_id: "d1" }));
    expect(review).toContain("draft_diff");
    expect(review).toContain("draft_validate");
    expect(review).toContain("draft_rebase");
    expect(review).toContain("Do not deploy");
    expect(review).toContain("d1");
  });

  it("tier-gates prompt delivery like read.ts", () => {
    const denied = JSON.parse(textOf(buildAuthoringPrompt("review_change", "none" as Tier))) as Record<
      string,
      unknown
    >;
    expect(denied).toMatchObject({
      code: "ERR_TIER_FORBIDDEN",
      prompt: "review_change",
      required_tier: "read",
    });
  });

  it("registers both prompts on the MCP server for a read-tier client", async () => {
    const server = createMcpServer({
      identity: { client: "reader", tier: "read" },
      audit: new AuditLog(join(tmp, "audit.jsonl")),
    });
    const client = new Client({ name: "prompts-test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    cleanup.push(async () => {
      await client.close();
      await server.close();
    });

    const listed = await client.listPrompts();
    const names = listed.prompts.map((prompt) => prompt.name);
    expect(names).toEqual(
      expect.arrayContaining(["author_flow_from_spec", "review_change", "explain_flow", "diagnose_flow"]),
    );

    const author = await client.getPrompt({ name: "author_flow_from_spec", arguments: { spec: "x" } });
    expect(textOf(author)).toContain("draft_patch");
    const review = await client.getPrompt({ name: "review_change", arguments: { draft_id: "d1" } });
    expect(textOf(review)).toContain("draft_diff");
  });
});
