import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpError } from "../../src/errors.js";
import type { NodeRedNode } from "../../src/nodered/types.js";
import { SnapshotStore, snapshotRepoPathFromEnv } from "../../src/snapshots/store.js";

const FLOWS: NodeRedNode[] = [
  { id: "tab-1", type: "tab", label: "Heating", disabled: false },
  { id: "node-1", type: "inject", z: "tab-1", name: "tick", wires: [["node-2"]] },
  { id: "node-2", type: "debug", z: "tab-1", name: "out" },
];

let tmp: string;
let bareRepo: string;
let workRepo: string;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRepos(): void {
  tmp = mkdtempSync(join(tmpdir(), "snapshots-store-"));
  bareRepo = join(tmp, "node-red-flows.git");
  workRepo = join(tmp, "node-red-flows");
  git(tmp, ["init", "--bare", "--initial-branch=main", bareRepo]);
  git(tmp, ["clone", bareRepo, workRepo]);
}

function metadata(revBefore: string, overrides: Record<string, unknown> = {}) {
  return {
    caller: "client-a",
    tier: "deploy" as const,
    note: "pre-deploy snapshot",
    diff_summary: "+1 node, -0 nodes",
    chit_request_id: "chit-req-42",
    deployment_type: "nodes",
    rev_before: revBefore,
    rev_after: "rev-after-1",
    ...overrides,
  };
}

beforeEach(() => {
  makeRepos();
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("SnapshotStore commit", () => {
  it("commits flows.json and a metadata file with every field in one commit", () => {
    const store = new SnapshotStore({ repoPath: workRepo });
    const snap = store.commitSnapshot({ flows: FLOWS, metadata: metadata("rev-1") });

    expect(snap.id).toMatch(/^snap-[0-9TZ]+-\d{4}$/);
    expect(snap.committed_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const headFiles = git(workRepo, ["show", "--name-only", "--format=", "HEAD"]).trim().split("\n");
    expect(headFiles.sort()).toEqual(["flows.json", `metadata/${snap.id}.json`]);

    const committedFlows = JSON.parse(git(workRepo, ["show", "HEAD:flows.json"])) as NodeRedNode[];
    expect(committedFlows).toEqual(FLOWS);

    const committedMeta = JSON.parse(git(workRepo, ["show", `HEAD:metadata/${snap.id}.json`])) as Record<
      string,
      unknown
    >;
    expect(committedMeta).toMatchObject({
      id: snap.id,
      committed_at: snap.committed_at,
      caller: "client-a",
      tier: "deploy",
      note: "pre-deploy snapshot",
      diff_summary: "+1 node, -0 nodes",
      chit_request_id: "chit-req-42",
      deployment_type: "nodes",
      rev_before: "rev-1",
      rev_after: "rev-after-1",
    });
  });

  it("does not require global git user config (inline -c identity)", () => {
    const store = new SnapshotStore({ repoPath: workRepo });
    const snap = store.commitSnapshot({ flows: FLOWS, metadata: metadata("rev-1") });
    const author = git(workRepo, ["log", "-1", "--format=%an <%ae>"]).trim();
    expect(author).toBe("node-red-flow-mcp <node-red-flow-mcp@localhost>");
    expect(snap.id).toBeTruthy();
  });
});

describe("SnapshotStore listSnapshots", () => {
  it("lists newest-first and honours limit", () => {
    let clock = Date.parse("2025-01-01T00:00:00.000Z");
    const store = new SnapshotStore({ repoPath: workRepo, now: () => (clock += 1000) });
    const first = store.commitSnapshot({ flows: FLOWS, metadata: metadata("rev-1") });
    const second = store.commitSnapshot({ flows: FLOWS, metadata: metadata("rev-2") });
    const third = store.commitSnapshot({ flows: FLOWS, metadata: metadata("rev-3") });

    const all = store.listSnapshots();
    expect(all.map((s) => s.id)).toEqual([third.id, second.id, first.id]);
    expect(all.map((s) => s.rev_before)).toEqual(["rev-3", "rev-2", "rev-1"]);
    expect(store.listSnapshots(2).map((s) => s.id)).toEqual([third.id, second.id]);
    expect(store.listSnapshots(1).map((s) => s.id)).toEqual([third.id]);
  });

  it("returns an empty list before any snapshot exists", () => {
    const store = new SnapshotStore({ repoPath: workRepo });
    expect(store.listSnapshots()).toEqual([]);
  });
});

describe("SnapshotStore readSnapshot", () => {
  it("round-trips flows byte-identically and keeps older snapshots after later commits", () => {
    const store = new SnapshotStore({ repoPath: workRepo });
    const firstFlows: NodeRedNode[] = [{ id: "a", type: "tab", label: "First" }];
    const first = store.commitSnapshot({ flows: firstFlows, metadata: metadata("rev-1") });
    const second = store.commitSnapshot({ flows: FLOWS, metadata: metadata("rev-2") });

    const readFirst = store.readSnapshot(first.id);
    expect(readFirst.raw).toBe(JSON.stringify(firstFlows, null, 2));
    expect(readFirst.flows).toEqual(firstFlows);
    expect(readFirst.metadata).toEqual(first);

    const readSecond = store.readSnapshot(second.id);
    expect(readSecond.raw).toBe(JSON.stringify(FLOWS, null, 2));
    expect(readSecond.flows).toEqual(FLOWS);
  });

  it("throws ERR_SCHEMA_VALIDATION on unknown or malformed snapshot ids", () => {
    const store = new SnapshotStore({ repoPath: workRepo });
    for (const id of ["snap-does-not-exist", "../flows", "bad/id"]) {
      let caught: unknown;
      try {
        store.readSnapshot(id);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(McpError);
      expect((caught as McpError).code).toBe("ERR_SCHEMA_VALIDATION");
    }
  });
});

describe("SnapshotStore concurrency and locking", () => {
  it("serializes commits from two store instances against the same repo", async () => {
    const a = new SnapshotStore({ repoPath: workRepo });
    const b = new SnapshotStore({ repoPath: workRepo });
    const results = await Promise.all([
      Promise.resolve().then(() => a.commitSnapshot({ flows: FLOWS, metadata: metadata("rev-a") })),
      Promise.resolve().then(() => b.commitSnapshot({ flows: FLOWS, metadata: metadata("rev-b") })),
      Promise.resolve().then(() => a.commitSnapshot({ flows: FLOWS, metadata: metadata("rev-c") })),
    ]);
    const ids = results.map((r) => r.id);
    expect(new Set(ids).size).toBe(3);
    const commits = git(workRepo, ["rev-list", "--count", "HEAD"]).trim();
    expect(commits).toBe("3");
    expect(
      a
        .listSnapshots()
        .map((s) => s.id)
        .sort(),
    ).toEqual([...ids].sort());
    expect(existsSync(join(workRepo, ".snapshot.lock"))).toBe(false);
  });

  it("breaks a stale lock file instead of hanging forever", () => {
    const lock = join(workRepo, ".snapshot.lock");
    writeFileSync(lock, "99999\n", { mode: 0o600 });
    const past = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, past, past);

    const store = new SnapshotStore({ repoPath: workRepo });
    const snap = store.commitSnapshot({ flows: FLOWS, metadata: metadata("rev-1") });
    expect(store.listSnapshots(1)[0]?.id).toBe(snap.id);
    expect(existsSync(lock)).toBe(false);
  });
});

describe("SnapshotStore configuration", () => {
  const saved = process.env.SNAPSHOT_REPO_PATH;

  afterEach(() => {
    if (saved === undefined) delete process.env.SNAPSHOT_REPO_PATH;
    else process.env.SNAPSHOT_REPO_PATH = saved;
  });

  it("throws a structured McpError when SNAPSHOT_REPO_PATH is unset", () => {
    delete process.env.SNAPSHOT_REPO_PATH;
    expect(snapshotRepoPathFromEnv()).toBeUndefined();
    let caught: unknown;
    try {
      new SnapshotStore();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    expect((caught as McpError).code).toBe("ERR_SCHEMA_VALIDATION");
    expect((caught as McpError).message).toContain("SNAPSHOT_REPO_PATH");
  });

  it("rejects a repo path that is not a git repository", () => {
    const plainDir = join(tmp, "not-a-repo");
    mkdirSync(plainDir);
    expect(() => new SnapshotStore({ repoPath: plainDir })).toThrow(McpError);
    expect(() => new SnapshotStore({ repoPath: join(tmp, "missing") })).toThrow(McpError);
  });

  it("reads the repo path from SNAPSHOT_REPO_PATH", () => {
    process.env.SNAPSHOT_REPO_PATH = workRepo;
    expect(snapshotRepoPathFromEnv()).toBe(workRepo);
    const store = new SnapshotStore();
    expect(store.repoPath).toBe(workRepo);
    // sanity: repo has no snapshots yet and reading works
    expect(store.listSnapshots()).toEqual([]);
  });
});
