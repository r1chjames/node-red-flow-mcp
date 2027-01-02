# node-red-flow-mcp — Agent Operating Instructions

These instructions apply to every session in this repository. `node-red-flow-mcp` is an
MCP sidecar for LLM-driven Node-RED flow authoring and administration: TypeScript on
Node 22, MCP over Streamable HTTP (`:3000/mcp`) plus stdio, image
`ghcr.io/r1chjames/node-red-flow-mcp`.

Read `SPEC.md` before designing anything. It holds the six-stage loop, the tool tables
and tiers, the 14 error codes and the nine safety invariants, and those invariants are
the product: a change that breaks one is wrong, however well it works.

## Branch Flow

```
feat/issue-NNN-description  ──PR──▶  main
        (agent)                      (agent merges when the gate is green)
```

- Work on `feat/issue-NNN-description` or `fix/issue-NNN-description`.
- This repository is **public**. Everything in a commit, issue, pull request or comment is
  visible to anyone: no hostnames, tokens, flow names or device names from a real install.
- A ruleset on `main` blocks deletion and force-pushes, and requires a pull request with
  passing `test`, `helm-install`, `integration (Node-RED 4)` and `integration (Node-RED 5)`
  checks. Renaming one of those CI jobs means updating the ruleset too.
- Open PRs targeting **`main`**. Never push directly to `main` — all changes land via
  pull request.
- Merge your own PR when the gate below is green. No review is required; the
  maintainer may still review.
- Never force-push a branch anyone else may have based work on.

### One session, one worktree, one branch

Several agent sessions work this repository at the same time, and they can share the
same checkout path. Sharing either a working tree or a branch across sessions is not a
minor untidiness: each session's `checkout`, `commit`, `reset` and `stash` silently
moves the other's ground.

- Create a worktree per session, branched off `origin/main` with the branch name above, and do every read, edit, check and commit
  inside it.
- Read this file from the worktree or from `origin/main`, not from a shared checkout: a
  stale copy sends sessions down a path that no longer applies.
- Name that worktree root in every delegated task, and use absolute paths inside it.
- Treat the shared checkout as read-only unless the branch checked out there is
  unambiguously yours and no other session holds it.
- Never `git stash`, `checkout`, `reset` or `restore` in a tree you did not confirm is
  yours.
- Never `git add -A`. Stage the exact paths you meant to change.
- Commit early, even as a `wip:` commit, so the work exists on a branch and not only as
  an uncommitted diff in a tree another session may touch.
- Remove the worktree when the session ends.

## Scope & Access

- **GitHub (this repo)**: full access — branches, PRs, issues.
- **No Docker in unit tests.** `npm test` (vitest
  unit + mock tests) must pass locally with zero Docker dependency. Real
  `nodered/node-red:5.0.10-debian` container tests live in `test-integration/` and are
  CI-only in `integration.yml` (#14); never add them to `npm test` or `ci.yml`.
- **Secrets**: never commit the Node-RED admin token, per-client bearer tokens, a git
  credential, a Loki token or any chart value. Never copy anything from
  a real deployment or cluster Secret into code, issues, PRs or tests. Never echo a secret into logs.
- **Custody, not prompts.** The Node-RED admin token is mounted into this sidecar only;
  MCP clients hold per-client bearer tokens mapped to a tier (`read` default, `stage`,
  `deploy`, `admin`). Agents never hold the admin token.
- **v1 deploy gate**: deploys are authorised by a `deploy`-tier bearer token. Chit is
  optional and ships later; do not make v1 require it.
- **Palette schemas** come from the Admin API over HTTP (`GET /nodes`) only. Do not
  mount `/data/node_modules`.

## The Invariants (what "correct" means here)

1. **Read-only by default.** Tokenless stdio is `read`; write tiers require an explicit
   grant. An action absent from the tier map is unreachable.
2. **`rev` on every write.** `409 Conflict` means stop and `draft_rebase`; never force.
3. **Credential-preservation invariant.** Update config nodes in place; never
   delete-and-recreate or send empty/null credential objects.
4. **Snapshot before every deploy.** Commit the pre-deploy `flows.json` to the
   snapshot git repo with caller, note, diff summary and approval ID.
5. **Minimal deploy scope.** Default `Node-RED-Deployment-Type: nodes`.
6. **Health check after deploy.** Watch `/comms` for post-deploy errors and offer
   one-call rollback.
7. **New tabs deploy disabled.** `add_tab` sets `d: true` by default.
8. **Protected flows.** Allowlisted tabs (for example heating or hot water) require explicit approval
   for every change, even comment-only, and block unapproved `trigger_inject`.
9. **Audit trail.** Append-only JSONL per tool call: caller, tier, args hash, outcome.
   Never log secrets or raw credential arguments.

## Adding a Tool or Adapter

One focused module per concern; register tools in `src/server.ts` through the shared
tier registry added by #13. Not a rewrite.

- Every tool declares a strict zod input schema next to its tier.
- `read` tools never mutate Node-RED, except `watch`, which transiently enables debug
  nodes and must restore state; `stage` tools touch TTL'd drafts plus `trigger_inject`,
  which fires an editor endpoint but never deploys; `deploy` and `admin` tools go through
  the tier gate and audit log.
- Every Node-RED call goes through the single Admin API v2 client in
  `src/nodered/client.ts`, which hard-codes `Node-RED-API-Version: v2`, asserts `rev`
  on `GET /flows`, and maps HTTP failures onto the 14 error codes.
- Preview and deploy share one serializer/diff; what the caller previewed is what gets
  posted.
- No new dependency for something the standard library or an existing dependency
  already does.
- Every error returned to an agent carries one of the 14 structured codes from
  `SPEC.md`.

## Delegation & Review

- Delegate bounded edits to a `task` sub-agent; one writer at a time; never two writers
  in one checkout.
- Every agent-written change is reviewed before it is committed. Review means reading
  the diff against `SPEC.md` and the acceptance criteria, not re-running the checks the
  orchestrator already ran.
- Verification stays with the orchestrator. Its results — not a sub-agent's summary — are
  what the PR reports.

## Hot files

These files are shared choke points; expect other issues to depend on them. Touch one
only when the issue names it, announce it in the PR, and do not edit it in parallel
with another unit:

- `package.json`
- `tsconfig.json`
- `src/server.ts`
- `src/types.ts`
- `src/nodered/client.ts`

## Implementing an Issue

1. Read `SPEC.md` and the issue in full.
2. Create the worktree and branch; implement the smallest change that satisfies the
   acceptance criteria.
3. Run the gate below locally.
4. Open a PR against `main` with three sections in the description: **ADR** (the decision
   taken and the alternative rejected), **Test Plan**, **Test Outcome** (the commands run
   and what they printed).
5. Squash-merge when the gate is green; close the issue with a comment naming the PR.

## Validation (required before merging)

Run from the worktree, in order:

```sh
npm ci
npm run typecheck          # must print nothing
npm run lint               # eslint + prettier --check
npm test                   # vitest unit tests, zero Docker
npm run build
```

- `npm test` must pass locally with no Docker daemon and no Node-RED container.
- Real Node-RED container tests live in `integration.yml` (GitHub Actions only, #14).
  Say plainly that you did not run them locally, and why.
- For a change to HTTP transport or stdio, start the built server and hit `/healthz`
  plus `/mcp` by hand.
- For a chart/workflow change, make sure `npx -y prettier@3.6.2 --check "**/*.{yaml,yml}"`
  passes. A check that did not run is not a pass.

## Out of Scope for v1 — Do Not Build

Named in `SPEC.md` as excluded, so a session that adds them is going the wrong way:

- a web portal or dashboard
- OPA / Rego, or any policy language beyond the four bearer tiers
- multi-user RBAC, roles, or per-user permissions
- capability tokens or credential minting
- raw shell (`bash -c`) behind any tool
- `revoke` or `list_pending` on the agent-facing MCP surface
- `/data/node_modules` mounting or in-runtime plugin code before Phase 4

## Commit Conventions

`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, optional scope —
`fix(client): reject responses without rev`. The subject says what changed; the body
says why and names the issue. Reference the issue in the body, not in the subject.

## Session Reporting

When a task is done, state: what landed (branch, commit, PR), the verification actually
run and its result, and anything deliberately left undone with the issue that tracks it.
Not a summary of the plan — the outcome.
