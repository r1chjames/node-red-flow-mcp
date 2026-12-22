import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assertRefAlias,
  isRefAlias,
  REF_ALIAS_RE,
  REF_ID_RE,
  RefScope,
  refToId,
} from "../../src/draft/refs.js";
import { McpError } from "../../src/errors.js";

const DRAFT_A = "draft-a";
const DRAFT_B = "draft-b";

function expectMcpError(fn: () => unknown, messagePart?: string): McpError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(McpError);
    const mcp = err as McpError;
    expect(mcp.code).toBe("ERR_SCHEMA_VALIDATION");
    if (messagePart !== undefined) expect(mcp.message).toContain(messagePart);
    return mcp;
  }
  throw new Error("expected function to throw McpError");
}

describe("ref ids and aliases", () => {
  it("produces a deterministic 16-char lowercase hex id", () => {
    const expected = createHash("sha256").update(`${DRAFT_A}:$solar`).digest("hex").slice(0, 16);
    const id = refToId(DRAFT_A, "$solar");
    expect(id).toBe(expected);
    expect(REF_ID_RE.test(id)).toBe(true);
    expect(id).toHaveLength(16);
  });

  it("is stable for the same draft and alias", () => {
    expect(refToId(DRAFT_A, "$solar")).toBe(refToId(DRAFT_A, "$solar"));
  });

  it("differs across draft ids and aliases", () => {
    expect(refToId(DRAFT_A, "$solar")).not.toBe(refToId(DRAFT_B, "$solar"));
    expect(refToId(DRAFT_A, "$solar")).not.toBe(refToId(DRAFT_A, "$wind"));
  });

  it("validates alias format", () => {
    expect(REF_ALIAS_RE.test("$a")).toBe(true);
    expect(REF_ALIAS_RE.test("$solar_1-a")).toBe(true);
    expect(isRefAlias("$solar")).toBe(true);
    expect(isRefAlias("solar")).toBe(false);
    for (const bad of ["solar", "$", "$bad alias"]) {
      expect(REF_ALIAS_RE.test(bad)).toBe(false);
      const err = expectMcpError(() => assertRefAlias(bad), bad);
      expect(err.details).toEqual({ ref: bad });
      expectMcpError(() => refToId(DRAFT_A, bad));
    }
  });

  it("rejects duplicate define", () => {
    const scope = new RefScope(DRAFT_A);
    scope.define("$solar");
    expectMcpError(() => scope.define("$solar"), "duplicate");
  });
});

describe("RefScope", () => {
  it("rejects duplicate, colliding and unresolved refs", () => {
    const scope = new RefScope(DRAFT_A);
    const id = scope.define("$solar");
    expectMcpError(() => scope.define("$solar"), "duplicate");

    const colliding = new RefScope(DRAFT_A, { $other: id });
    const collisionErr = expectMcpError(() => colliding.define("$solar"), "collision");
    expect(collisionErr.details).toMatchObject({ ref: "$solar" });

    const bound = new RefScope(DRAFT_A, { $solar: "0000000000000000" });
    expectMcpError(() => bound.define("$solar"));

    const err = expectMcpError(() => scope.resolve("$missing"), "unresolved $ref");
    expect(err.details).toEqual({ ref: "$missing" });
  });

  it("resolves non-ref strings and known aliases", () => {
    const scope = new RefScope(DRAFT_A);
    expect(scope.resolve("solar")).toBe("solar");
    const id = scope.define("$solar");
    expect(scope.resolve("$solar")).toBe(id);
    expectMcpError(() => scope.resolve("$bad alias"));
  });

  it("resolveDeep replaces known refs recursively without touching other strings", () => {
    const scope = new RefScope(DRAFT_A);
    const solarId = scope.define("$solar");
    const windId = scope.define("$wind");
    const input = {
      a: "$solar",
      nested: { list: ["$wind", "$SYS/x", 1, null, true] },
      expression: '$solar & "$SYS/y"',
    };
    expect(scope.resolveDeep(input)).toEqual({
      a: solarId,
      nested: { list: [windId, "$SYS/x", 1, null, true] },
      expression: '$solar & "$SYS/y"',
    });
  });

  it("reports addedRefs and merged snapshot including existing refs", () => {
    const existing = { $old: "1111111111111111" };
    const scope = new RefScope(DRAFT_A, existing);
    expect(scope.addedRefs()).toEqual({});
    expect(scope.snapshot()).toEqual(existing);

    const id = scope.define("$new");
    expect(scope.addedRefs()).toEqual({ $new: id });
    expect(scope.snapshot()).toEqual({ ...existing, $new: id });

    const snapshot = scope.snapshot();
    snapshot.$new = "tampered";
    expect(scope.snapshot().$new).toBe(id);
  });
});
