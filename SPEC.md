# node-red-flow-mcp — v1 spec

An MCP server for LLM-driven Node-RED flow authoring and administration. It runs as a
sidecar beside `nodered/node-red:5.0.10-debian`, talks to the Node-RED Admin API v2 and
`/comms`, and turns a plain-English flow requirement into a validated, auto-laid-out,
diffable and reversible change instead of a hand edit of `/data/flows.json`.

Upstream design note (read-only reference, not vendored):
`obsidian-code` → `Notes/Personal/Projects/Node-RED MCP.md` (`r1chjames/obsidian-code`,
`main`). This file is the working distillation; the vault note stays the narrative source.

## What it is not (v1 out of scope)

- Not a web portal or dashboard. MCP tools over Streamable HTTP + stdio are the surface.
- Not an OPA/Rego policy engine, multi-user RBAC or a credential-minting service.
- No raw shell (`bash -c`) behind any tool.
- No `revoke` or `list_pending` on the agent-facing surface.
- Not an in-runtime Node-RED plugin. Optional Phase 4 read-only `RED.hooks` probe only.

## Decision records

- [`docs/adr/0006-spike-build-vs-fork.md`](docs/adr/0006-spike-build-vs-fork.md) — spike #6 decided to build our own sidecar; `flow-otter` and `fx/mcp-node-red` were evaluated and not forked (reference only). Palette schema discovery uses HTTP `GET /nodes` (`Accept: application/json` plus parseable `Accept: text/html`), with no `/data/node_modules` mount.

## Runtime, transport and custody

| Aspect               | v1 decision                                                                                                                                                                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime              | Node 22, ESM, TypeScript strict                                                                                                                                                                                                                 |
| Transport            | Streamable HTTP on port `3000` at `/mcp`, plus `stdio` for local dev                                                                                                                                                                            |
| Client auth          | Per-client bearer tokens mapped to a tier: `read` (default), `stage`, `deploy`, `admin`                                                                                                                                                         |
| Deploy gate          | **v1 deploys are NOT gated by Chit human approval.** The bearer token's `deploy` tier authorises the deploy. Chit ships later as an optional approval backend; the async `draft_deploy` / `await_deploy` contract stays so it can be slotted in |
| Node-RED admin token | Mounted into `node-red-flow-mcp` only; agents never hold it                                                                                                                                                                                     |
| Palette schemas      | Fetched from the Admin API over HTTP (`GET /nodes`) only. No `/data/node_modules` volume mount                                                                                                                                                  |
| State                | Drafts in memory with TTL; pre-deploy snapshots committed to the `node-red-flows` git repo                                                                                                                                                      |
| Tests                | vitest unit + mock tests run with **zero Docker**; real `nodered/node-red` container tests are CI-only (`integration.yml`, #14)                                                                                                                 |

```text
Claude Code / Hermes / Pi (Paseo)
        │  MCP (Streamable HTTP, per-client bearer token -> tier)
        ▼
┌───────────────── node-red pod (smart-home) ─────────┐
│  ┌──────────────────────────────┐  localhost:1880   │
│  │ node-red-flow-mcp sidecar    │──────────────────▶│
│  │  • tool layer & schema cache │   Admin API v2    │
│  │  • draft store + $ref solver │   /comms ws       │
│  │  • DAG auto-layout           │◀──────────────────│
│  │  • validator + differ        │                   │
│  │  • snapshot -> git           │                   │
│  │  • debug/status ring buffer  │                   │
│  └──────────┬───────────────────┘                   │
│   Secret: Node-RED admin token (mounted HERE only)  │
└─────────────┼───────────────────────────────────────┘
              ├──▶ git repo: node-red-flows (pre-deploy snapshot log)
              └──▶ Loki (pod logs for get_logs)
```

### Tiers and what each client may call

| Tier                              | Tools                                                                                                                                                                 |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read` (default, tokenless stdio) | Inspect, schema discovery, diagnose and `list_snapshots`                                                                                                              |
| `stage`                           | `draft_begin`, `draft_patch`, `draft_layout`, `draft_validate`, `draft_diff`, `draft_export`, `draft_rebase`, `draft_discard`, `trigger_inject` (non-protected nodes) |
| `deploy`                          | `draft_deploy`, `await_deploy`, `rollback`                                                                                                                            |
| `admin`                           | `install_module`, `remove_module`, `set_runtime_state`, deleting flows or referenced config nodes                                                                     |

Tier refusal returns `ERR_TIER_FORBIDDEN`. Anything absent from the tier map is unreachable.

## The six-stage authoring loop

Every change follows one explicit loop so the LLM never edits raw JSON blindly:

1. **Discover** — Inspect tabs, search topics/entities, find reusable config nodes
   (MQTT broker, HA server), fetch node schemas for the types it plans to use.
2. **Draft & Patch** — Open a staged draft pinned to the live `rev` and apply
   idempotent graph ops with symbolic `$ref` IDs (`"$solar_in"`, `"$gate"`), so nodes
   and wires are created atomically in one call.
3. **Auto-Layout** — Lay out new or modified subgraphs on Node-RED's `20px` grid while
   leaving untouched nodes in place.
4. **Validate & Preview** — Structural, port, config-ref, credential-preservation and
   JS/JSONata AST checks; blast-radius report; readable node/field diff and Mermaid.
5. **Approve & Deploy** — Check the client's `deploy` tier (Chit approval when that
   backend is enabled), commit a pre-deploy snapshot, then `POST /flows` with `rev` and
   `Node-RED-Deployment-Type: nodes`.
6. **Test & Rollback** — Watch `/comms` for post-deploy errors, optionally fire an
   `inject` probe, and offer one-call `rollback` if errors spike or behaviour misses.

### Worked example

Requirement: _"When solar export > 2 kW for 5 min and hot water < 55 °C, turn on the
immersion relay, with a manual override."_

```text
1. Discover:  list_flows(), search(query="immersion"),
              list_config_nodes(type="mqtt-broker") -> "cfg_mqtt_main",
              get_node_schema(type="trigger" | "mqtt in" | "function" | "mqtt out")
2. Draft:     draft_begin(flow_ids=["tab_hot_water"], description="Solar export immersion")
              draft_patch(draft_id, ops=[
                add_node(ref="$solar_in", z="tab_hot_water", type="mqtt in", ...),
                add_node(ref="$debounce", z="tab_hot_water", type="trigger", ...),
                add_node(ref="$hw_temp",  z="tab_hot_water", type="mqtt in", ...),
                add_node(ref="$eval",     z="tab_hot_water", type="function", ...),
                add_node(ref="$relay_out", z="tab_hot_water", type="mqtt out", ...),
                wire(from="$solar_in", port=0, to="$debounce"),
                wire(from="$debounce", port=0, to="$eval"),
                wire(from="$hw_temp",  port=0, to="$eval"),
                wire(from="$eval",     port=0, to="$relay_out"),
                create_group(z="tab_hot_water", name="Solar surplus immersion",
                             nodes=["$solar_in","$debounce","$hw_temp","$eval","$relay_out"])
              ])
3. Layout:    draft_layout(draft_id, flow_id="tab_hot_water")
4. Validate:  draft_validate(draft_id, deployment_type="nodes")
              draft_diff(draft_id, format="mermaid")
5. Deploy:    draft_deploy(draft_id, deployment_type="nodes", note="...")
              await_deploy(deploy_id, timeout_s=25)   # loop until terminal
6. Verify:    trigger_inject(id="inj_test_solar_2500w", payload={payload: 2500})
              watch(node_ids=["<eval_id>", "<relay_out_id>"], seconds=10)
```

## Node-RED surfaces and traps

| Surface                                                                                                        | What it gives                                                                                          | Notes                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admin HTTP API v2 (`/flows`, `/flow/:id`, `/nodes`, `/context/*`, `/settings`, `/diagnostics`, `/flows/state`) | Flow CRUD, module install, context, runtime state                                                      | Always send `Node-RED-API-Version: v2`. `GET /flows` returns `{rev, flows}`; `POST /flows` with a stale `rev` returns `409 Conflict`. `Node-RED-Deployment-Type: nodes \| flows \| full \| reload`. This server's tools accept only nodes, flows or full; reload is rejected. Credential values are never returned. |
| Palette schema (`GET /nodes`, `Accept: application/json` / `text/html`)                                        | Installed modules, `RED.nodes.registerType(...)` defaults, credentials keys, inputs/outputs, help text | HTTP only — no `/data/node_modules` mount.                                                                                                                                                                                                                                                                          |
| Editor endpoints (`/inject/:id`, `/debug/:id/enable`)                                                          | Fire an inject node, toggle a debug node                                                               | Undocumented but stable; used by the editor UI.                                                                                                                                                                                                                                                                     |
| Comms websocket (`/comms`)                                                                                     | Live `debug`, `status/#`, `notification/#` events                                                      | Auth with `{auth: token}`, then subscribe.                                                                                                                                                                                                                                                                          |
| Optional read-only `RED.hooks` probe plugin (Phase 4)                                                          | Hop-by-hop message tracing                                                                             | Bounded ring buffer at `/mcp-probe/*` behind `RED.auth`; cannot mutate state.                                                                                                                                                                                                                                       |

Traps the implementation must design around:

- **Missing API version header** silently drops `rev` and conflict checks. Hard-code
  the header in one HTTP client wrapper and fail fast if `rev` is absent.
- **`409 Conflict`** means the browser editor deployed first. Surface `ERR_STALE_REV`;
  never force-overwrite.
- **`flows_cred.json` silent wipe**: replacing a config node with a new ID orphans its
  credentials. Update in place; reject delete-and-recreate.
- **Dynamic `outputs`**: `switch` / `function` ports come from `rules.length` or
  `outputs`; compute effective outputs before checking wire port bounds.
- **Subflow definition vs instance**: editing a definition changes every
  `subflow:<id>` instance; list all referencing tabs in `blast_radius`.
- **Longhorn `/data` cold-start latency**: prefer `nodes` partial deploys; never design
  routine flow edits that restart the Node-RED pod.

## MCP tool specification

Tools return compact structured views by default and full JSON only when asked.

### Inspect & Schema Discovery

| Tool                | Tier   | Key inputs                           | Returns / behaviour                                                                                                    |
| ------------------- | ------ | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `list_flows`        | `read` | `include_disabled?`                  | Tabs and subflows with `id`, `label`, `disabled`, node count, protected flag, one-line summary                         |
| `get_flow`          | `read` | `id`, `format?=outline\|graph\|json` | Outline (wire order), adjacency graph, or raw tab nodes                                                                |
| `get_node`          | `read` | `id`                                 | Config (never credential values; reports which credential keys are set), function body, wires, referenced config nodes |
| `search`            | `read` | `query`, `type?`, `flow?`            | Substring/regex search across names, function bodies, topics and MQTT topics                                           |
| `list_config_nodes` | `read` | `type?`                              | Reusable config nodes (`mqtt-broker`, `server`, `tls-config`, …) with `ref_count` and credential-set flags             |
| `list_node_types`   | `read` | `module?`, `category?`               | Installed palette modules and types with input/output summary                                                          |
| `get_node_schema`   | `read` | `type`                               | Extracted `defaults`, required fields, credential key names, inputs/outputs, help summary, example config              |
| `get_context`       | `read` | `scope`, `id?`, `key?`               | `global`, `flow` or `node` context values                                                                              |
| `get_settings`      | `read` | —                                    | Filtered runtime settings (no secrets)                                                                                 |
| `get_diagnostics`   | `read` | —                                    | `/diagnostics` payload (versions, memory, OS, runtime info)                                                            |
| `get_runtime_state` | `read` | —                                    | Flow state (`start` / `stop` / `safe`) and live `rev`                                                                  |

Read tools (`get_node`, `get_flow`, `search`, `get_context`, `get_settings`, `get_debug`,
`draft_diff`, `draft_export`) return the placeholder `[redacted]` for values that look like
secrets: sensitive field names (password, token, auth, key, …), credentials embedded in URLs,
and sensitive query parameters. A node value containing `[redacted]` fails validation, so the
placeholder can never be deployed — supply the real value instead. Secrets constructed inside
a function body (for example a password string literal assigned in `func`) cannot be detected
and are returned as written.

### Diagnose & Verify

| Tool             | Tier    | Key inputs                           | Returns / behaviour                                                                      |
| ---------------- | ------- | ------------------------------------ | ---------------------------------------------------------------------------------------- |
| `get_debug`      | `read`  | `since?`, `node?`, `flow?`, `level?` | Entries from the `/comms` ring buffer (includes `node.error()` / `node.warn()`)          |
| `get_status`     | `read`  | `flow?`                              | Latest node status badges                                                                |
| `watch`          | `read`  | `node_ids[]`, `seconds` (max 60)     | Temporarily enables target debug nodes, captures `/comms` events, restores prior state   |
| `trigger_inject` | `stage` | `id`, `payload?`                     | Fires `/inject/:id`, returns captured events; refused on protected flows unless approved |
| `get_logs`       | `read`  | `since`, `grep?`                     | LogQL query to Loki for `{namespace="smart-home", app="node-red"}`                       |
| `trace_message`  | `read`  | `msg_id` or `node_id`, `seconds`     | Phase 4 only: hop-by-hop trace via the optional probe plugin                             |

### Draft Authoring (staged)

| Tool             | Tier    | Key inputs                                        | Returns / behaviour                                                                                  |
| ---------------- | ------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `draft_begin`    | `stage` | `flow_ids?`, `description?`                       | Snapshots live flows + `base_rev` into a TTL'd draft; returns `{draft_id, base_rev, expires_at}`     |
| `draft_patch`    | `stage` | `draft_id`, `ops[]`                               | Applies an ordered, atomic batch of ops; rolls the draft back in memory if any op fails              |
| `draft_layout`   | `stage` | `draft_id`, `flow_id?`, `relayout_all?=false`     | Layered DAG layout snapped to the `20px` grid; preserves existing coordinates unless `relayout_all`  |
| `draft_validate` | `stage` | `draft_id`, `deployment_type?=nodes\|flows\|full` | Full validation suite → `{ok, errors[], warnings[], blast_radius}`                                   |
| `draft_diff`     | `stage` | `draft_id`, `format?=summary\|detailed\|mermaid`  | Node/field diff with unified body diffs, or a Mermaid flowchart                                      |
| `draft_export`   | `stage` | `draft_id`, `flow_id?`                            | Paste-ready Node-RED JSON for manual import in the editor                                            |
| `draft_rebase`   | `stage` | `draft_id`                                        | Re-fetches live `{rev, flows}` after `ERR_STALE_REV` and replays compatible ops, reporting conflicts |
| `draft_discard`  | `stage` | `draft_id`                                        | Deletes the draft                                                                                    |

### Deploy & Rollback

| Tool             | Tier     | Key inputs                                                     | Returns / behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------- | -------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `draft_deploy`   | `deploy` | `draft_id`, `deployment_type?=nodes\|flows\|full`, `note`      | Re-validates, checks protected flows and tier, creates a pending deploy (Chit request when enabled); returns `{deploy_id, status, preview}`                                                                                                                                                                                                                                                                                                                                                      |
| `await_deploy`   | `deploy` | `deploy_id`, `timeout_s?=25` (max 600)                         | Polls until decided; on approval commits a pre-deploy snapshot, `POST /flows` with `rev`, verifies the new `rev` and runs the post-deploy `/comms` watch                                                                                                                                                                                                                                                                                                                                         |
| `rollback`       | `deploy` | `snapshot_id?`, `acknowledge_changes?`, `note?`, `request_id?` | Restores a prior git snapshot (default: previous deploy), using live `rev`, snapshotting first; refuses `ERR_STALE_REV` if the live rev differs from the deploy's recorded `rev_after` unless `acknowledge_changes` is true, and warns when restored credentials were deleted. While approval is still pending at the timeout it returns `{status:"pending", request_id, approval}` with nothing restored; calling again with the same arguments plus `request_id` resumes that approval request |
| `list_snapshots` | `read`   | `limit?=20`                                                    | Snapshot IDs, timestamps, caller, note, approval ID, diff summary                                                                                                                                                                                                                                                                                                                                                                                                                                |

`await_deploy` default timeout is 25s (max 600s) so MCP clients and ingress proxies do
not cut the call at ~60s; the agent loops while it returns `pending` / `running`.
Approval requests sent to Chit carry the caller, a credential-free `diff_summary`,
`affected_tabs` and the `protected` flag, and any reply bound to a different
`binding_hash` than requested is refused with `ERR_APPROVAL_DENIED`. Pending rollback
and admin approval requests are persisted beside deploy state so a later call with
`request_id` can settle them.

### Admin

| Tool                | Tier    | Key inputs                                | Returns / behaviour                                                                                                                                                                  |
| ------------------- | ------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `install_module`    | `admin` | `module`, `version?`, `request_id?`       | `POST /nodes`; invalidates schema cache on completion (waits for slow Longhorn I/O). Returns `{status:"pending", request_id, approval}` at the timeout and resumes with `request_id` |
| `remove_module`     | `admin` | `module`, `request_id?`                   | Removes a module only when zero active nodes use its types; invalidates the schema cache; resumable the same way                                                                     |
| `set_runtime_state` | `admin` | `state` (`start` / `stop`), `request_id?` | Changes `/flows/state`; warns about full restart and Longhorn cold starts; resumable the same way                                                                                    |

### Prompts and resources

- **Prompts:** `author_flow_from_spec`, `diagnose_flow`, `explain_flow`, `flow_hygiene`, `review_change`.
- **Resources (optional mirrors of tools):** node-type catalog, house conventions doc,
  snapshot history. Tools are authoritative; resources are for clients that read them.
- **Tier:** both prompts and resources are `read`-tier. The tier map makes anything
  absent from it unreachable, so they must be listed under `read` to be callable at all.

## Draft model: `$ref` and `draft_patch`

Edits are always **by ID or symbolic `$ref`**, never whole-array replacement.

- A `ref` is a draft-local alias (`"$solar_in"`) resolved inside the same `draft_patch`
  call and stored in the draft for later ops.
- `add_node` with a `ref` assigns a **deterministic 16-char hex ID** derived from the
  draft and ref, so replaying a patch is stable.
- Any op failure aborts the whole batch and leaves the draft unchanged.
- Wire ports are validated against effective outputs (`from.z === to.z`, `port` in range).

### Operation catalog

| Op                                                | Behaviour                                                                                                      |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `add_tab` / `update_tab` / `remove_tab`           | New tabs default to disabled (`d: true`)                                                                       |
| `add_subflow` / `update_subflow`                  | Edit subflow definitions separately from `subflow:<id>` instances                                              |
| `add_node`                                        | Schema defaults auto-filled; `z` must exist; optional `ref`; deterministic ID                                  |
| `update_node`                                     | Shallow/deep field merge by `id` or `$ref`; forbids mutating `type`; forbids empty/null `credentials`          |
| `remove_node`                                     | Strips dangling incoming wires; refuses removing a still-referenced config node unless `admin` + `force: true` |
| `wire(from, port, to)` / `unwire(from, port, to)` | Resolves `$ref`, validates port bounds and same-tab                                                            |
| `create_group(z, name, nodes[])`                  | Wraps nodes in a Node-RED group with fitted `x/y/w/h`                                                          |
| `add_comment(z, name, info)`                      | Inserts a comment node                                                                                         |
| `set_disabled(id, disabled)`                      | Toggles `d: true/false` on a node or tab                                                                       |

### Auto-layout (`draft_layout`)

Layered Dijkstra/Sugiyama-style left-to-right DAG layout: topological rank assignment,
barycenter crossing reduction, snapped to Node-RED's `20px` grid (`220px` column
spacing, `60px` row spacing). Untouched nodes keep their coordinates unless
`relayout_all: true`; new nodes anchor to the right/below connected neighbours or the
tab's free vertical band; group boxes recompute around members.

## Validation

Hard errors block `draft_deploy`:

- Unknown node type (not in live `/nodes` palette).
- Duplicate node/tab/config IDs.
- Missing or invalid `z` parent tab/subflow.
- Cross-tab wire (`from.z !== to.z`).
- Dangling wire target ID.
- Output port index `>= effective outputs` (`switch` rules / `function.outputs`).
- Missing or wrong-type config-node reference.
- Credential-preservation violation (recreating a config node with a new ID, or writing
  empty/null `credentials` on an existing node).
- JavaScript syntax error in `function` (`func`, `initialize`, `finalize`) via `acorn`.
- JSONata syntax error in `change` / `switch` via `jsonata`.
- Invalid regex in `switch` rules.
- Missing required schema properties.

Warnings surface in preview and in the deploy request:

- Unreachable or disconnected nodes (excluding sources/sinks such as `inject`, `catch`,
  `status`, `comment`, `link in`).
- `function` body missing `return` / `node.send`.
- `global.set` / `flow.set` without an explicit store when multiple stores exist.
- Flows publishing to hardware/MQTT/HA without a `catch` node on the tab.
- Overlapping `(x, y)` coordinates on one tab.
- Duplicate MQTT subscriptions on the same broker + topic.

**Blast radius:** affected node IDs, affected tab labels, restart scope under
`nodes` vs `flows` vs `full`, and whether any protected flow is touched.

## The 9 safety invariants

1. **Read-only by default.** Write tiers are disabled unless a client token grants
   them; tokenless stdio is `read`.
2. **`rev` on every write.** `409 Conflict` means someone deployed from the editor —
   stop and rebase. Never force-overwrite.
3. **Credential-preservation invariant.** Existing config nodes are updated in place;
   never delete-and-recreate or pass blank credential objects that wipe
   `flows_cred.json`.
4. **Snapshot before every deploy.** Commit the full `flows.json` to the
   `node-red-flows` git repo with caller, note, diff summary and approval ID in the
   commit message.
5. **Minimal deploy scope.** Default to `Node-RED-Deployment-Type: nodes` unless the
   change requires `flows` or `full`.
6. **Health check after deploy.** Watch `/comms` for errors from touched nodes
   (default `30s`); if errors spike, raise `ERR_POST_DEPLOY_ERRORS` and offer `rollback`.
7. **New tabs deploy disabled.** `add_tab` sets `d: true` by default; enabling a tab is
   a separate approved change.
8. **Protected flows.** Explicit allowlist of tab IDs (heating, hot water) where every
   change — even comment-only — requires explicit approval and blocks unapproved
   `trigger_inject`.
9. **Audit trail.** Append-only JSONL record of every tool call: caller identity, tier,
   arguments hash and outcome, alongside the git snapshot repo. Never log secrets or
   raw credential arguments.

## Error taxonomy (14 codes)

| Code                     | Trigger                                                                  | LLM recovery action                                                                       |
| ------------------------ | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `ERR_STALE_REV`          | Live `rev` differs from `draft.base_rev`, or `POST /flows` returns `409` | Call `draft_rebase`, inspect conflicts, re-validate and re-submit. Never force.           |
| `ERR_DRAFT_EXPIRED`      | Draft TTL elapsed or sidecar restarted                                   | Call `draft_begin` and re-apply patch ops.                                                |
| `ERR_UNKNOWN_NODE_TYPE`  | Node type absent from `/nodes`                                           | Call `list_node_types` to pick an installed type, or request `install_module` (`admin`).  |
| `ERR_SCHEMA_VALIDATION`  | Missing required field or wrong value type                               | Call `get_node_schema(type)` and fix the named fields.                                    |
| `ERR_WIRE_PORT_OOB`      | Wire `port >= effective outputs`                                         | Check `switch` rules / `function.outputs` and update node or port.                        |
| `ERR_CROSS_TAB_WIRE`     | `from.z !== to.z`                                                        | Move nodes onto one tab or insert `link out` / `link in` nodes.                           |
| `ERR_CONFIG_REF_MISSING` | Referenced config node ID missing or wrong type                          | Call `list_config_nodes(type)` and reuse an existing ID.                                  |
| `ERR_CREDENTIAL_RISK`    | Patch would recreate a config node or clear `credentials`                | Update the existing node ID in place via `update_node`; omit untouched credential fields. |
| `ERR_JS_SYNTAX`          | `acorn` parse error in a `function` node                                 | Fix the reported line/column in `func` / `initialize` / `finalize` and re-validate.       |
| `ERR_JSONATA_SYNTAX`     | `jsonata` parse error in `change` / `switch`                             | Fix expression syntax at the reported position and re-validate.                           |
| `ERR_PROTECTED_FLOW`     | Change touches a protected tab (heating, hot water)                      | Flag explicitly in `note`; approval is mandatory.                                         |
| `ERR_TIER_FORBIDDEN`     | Client token lacks the required tier                                     | Stop and report the required tier to the human.                                           |
| `ERR_APPROVAL_DENIED`    | Human/approver denied or request expired                                 | Do not retry identically; address feedback or ask the human.                              |
| `ERR_POST_DEPLOY_ERRORS` | Post-deploy `/comms` watch detected elevated errors on touched nodes     | Surface error payloads and offer `rollback(snapshot_id)` immediately.                     |

## Verification strategy

- **Unit tests (vitest, zero Docker, runs locally and in `ci.yml`):** patch ops,
  deterministic `$ref` IDs, layout grid snapping and coordinate preservation, dynamic
  `outputs`, credential-preservation guard, JS/JSONata validators, differ/Mermaid,
  tier mapping, audit redaction, HTTP client against a mock server.
- **Integration tests (vitest + real `nodered/node-red:5.0.10-debian`, CI-only in
  `integration.yml`, #14):** `rev`/`409` round-trip, credential preservation across
  update + deploy, `nodes` partial deploy, `/comms` capture, `trigger_inject`, git
  snapshot + rollback. The Paseo dev pod has no Docker daemon, so these never run
  locally and `npm test` never depends on them.

## Delivery phases

| Phase                             | Scope                                                                                                                                     | Exit criteria                                                     |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| **0. Spike** (#6)                 | Evaluate `flow-otter` and `fx/mcp-node-red` against throwaway Node-RED; record build-vs-fork ADR                                          | Decision recorded                                                 |
| **1. Read-only sidecar**          | Inspect + schema discovery, `get_debug`, `get_status`, `get_logs`, Streamable HTTP, client tokens, chart change                           | Agents can explain any flow and pinpoint failing nodes            |
| **2. Staged authoring & preview** | `draft_*` ops, `$ref`, layout, validation, diff/Mermaid, export, rebase                                                                   | Validated, laid-out diff pastes cleanly into the editor           |
| **3. Deploy & rollback**          | `draft_deploy` / `await_deploy`, `rev`/409, git snapshots, `nodes` partial deploy, post-deploy health watch, `rollback`, `list_snapshots` | Full cycle on a non-critical flow with verified one-call rollback |
| **4. Deep diagnostics**           | Optional read-only `RED.hooks` probe, `trace_message`                                                                                     | Hop-by-hop trace of one MQTT message                              |
| **5. Polish**                     | Protected flows, auto-rollback threshold, nightly flow review                                                                             | —                                                                 |
