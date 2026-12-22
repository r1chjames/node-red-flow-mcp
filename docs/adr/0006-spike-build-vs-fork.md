# ADR 0006 — Spike: build-vs-fork evaluation of flow-otter and fx/mcp-node-red

- **Status:** Accepted
- **Date:** 2026-12-22
- **Issue:** #6 (M0 spike)
- **Informs:** #9 (palette schema extractor), M1–M3
- **Evidence run:** [GitHub Actions run 51101005952](https://github.com/r1chjames/node-red-flow-mcp/actions/runs/51101005952) (artifact `spike-evidence`)
- **Evaluated commits:** `jp5lab/flow-otter` `f9dc16ff69a1c514459af2120998e4ea4b716011` (package 2.0.0, MPL-2.0);
  `fx/mcp-node-red` `082c0d43cfcd9600a1a046e2d4ff4f3c47eb0940` (package 1.1.0, MIT)
- **Runtime under test:** `nodered/node-red:5.0.10-debian` (`/settings` reports `"version": "5.0.10"`)

## Context

The vault note left one decision open before M1: point `jp5lab/flow-otter` and
`fx/mcp-node-red` at a throwaway Node-RED and see whether either already covers enough of
M1–M3 to fork or wrap instead of writing our own sidecar. The spike also had to answer
whether `GET /nodes` with `Accept: text/html` actually returns parseable
`RED.nodes.registerType(...)` definitions — the basis of `get_node_schema` (#9).

The Paseo dev pod has no Docker daemon, so the throwaway Node-RED runs in the reference
workflow `.github/workflows/spike.yml`. It starts the pinned service container, loads a
representative fixture over Admin API v2 (a tab, an `mqtt-broker` config node, an `inject`,
a `switch` with two rules/two effective outputs, a `function` node, and a `subflow`
definition with one in/out wired through an internal `function`), probes rev/409, curls
`GET /nodes` in both formats, parses the HTML palette with the TypeScript parser, and
drives both candidate MCP servers over stdio against the same container. The workflow run
and logs are the evidence captured below; the workflow is kept in the repo as a reference
spike (workflow_dispatch, branch-scoped push trigger) and is not part of the required
`ci.yml` / `integration.yml` gate.

## Decision

**Build our own sidecar in TypeScript per `SPEC.md`.**

- **Do not fork `flow-otter`.** Use it as a design and behaviour reference only: staged
  single-slot authoring, hash-based drift refusal before deploy, snapshot-before-deploy,
  byte-identical rollback, typed core node schemas, read-only-by-default env gates, and
  credential refusal are ideas worth borrowing. We do not depend on it, vendor it, or
  fork it.
- **Reject `fx/mcp-node-red` as a base or dependency.** It is a thin, generic Admin API
  wrapper (17 tools) with none of the safety spine (no rev/409 handling, no credential
  guard, no `/comms`, no deployment-type control). It is useful only as a reference for
  some tool names and endpoints.
- **Palette schema source stays HTTP-only (`GET /nodes`, both `Accept:
application/json` and `Accept: text/html`); no `/data/node_modules` mount.** The spike
  confirms `text/html` is parseable and is the only source of `defaults`, credential keys,
  inputs/outputs and help text.

The main reasons not to fork `flow-otter`:

1. **Licence and scope.** It is MPL-2.0 (file-level copyleft) and a much larger project
   (75 registered MCP tools, 21 visible by default; 369 npm packages; ISA-101 dashboard
   renderer/PNG pipeline and a bespoke authoring model). Forking means maintaining that
   surface and reconciling it with `SPEC.md`'s tool names, `$ref` draft model, error
   taxonomy and nine invariants.
2. **Contract gaps remain.** It has no Streamable HTTP transport, no per-client bearer
   token tiers (only process-wide env gates), no `/comms` status/`notification` capture or
   post-deploy error watch, no git snapshot repo, no Loki logs, no protected-flow allowlist,
   no Chit hooks, and it does not extract runtime palette schemas from HTML (`GET /nodes`
   is fetched as JSON only; schemas come from its shipped core catalog).
3. **Custody and deploy gate are product requirements.** We need the Node-RED admin token
   confined to the sidecar, per-client tiers mapping to a `deploy` tier, append-only audit
   JSONL with hashed args, and an async `draft_deploy` / `await_deploy` contract ready for
   Chit — all of which we control directly only in our own codebase.

## Scoring against our contract

Legend: **Yes** = matches the contract in the spike; **Partial** = some capability or a
different shape; **No** = absent. Source was inspected at the pinned commits and behaviour
was exercised live against Node-RED 5.0.10.

| Contract area                                  | `jp5lab/flow-otter`                                                                                                                                                                                                                                                                                                                                                                                                 | `fx/mcp-node-red`                                                                                                                                                                                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **rev / 409 handling**                         | **Yes.** Sends `rev` on `POST /flows`, sends `Node-RED-API-Version: v2`, maps 409 to `RevMismatchError` and retries once after re-fetch; also refuses deploy on whole-flow hash drift. Live: stage → out-of-band `POST /flows` → deploy was refused with `DriftError` (`expected_hash` vs `actual_hash`).                                                                                                           | **No.** Never sends `rev` on writes (`rev` exists only in the response schema), no 409 handling; `create_flow`/`update_flow` use `POST /flow` and `PUT /flow/:id`. Live: `create_flow` + `update_flow` succeeded while the runtime rev changed (`17b311…` → `b1a04f…`). |
| **Partial `nodes` deploy**                     | **Yes.** Default `Node-RED-Deployment-Type: nodes` (`DEFAULT_DEPLOY_MODE = 'nodes'`), deploy mode configurable (`full\|nodes\|flows\|reload`). Live: `deploy_staged_change` returned `deployment_mode: "nodes"`, `rev_before`/`rev_after`, `snapshot_before`.                                                                                                                                                       | **No.** Per-flow CRUD endpoints only (`POST /flow`, `PUT /flow/:id`); zero `Node-RED-Deployment-Type` references; no staged deploy, snapshot or rollback.                                                                                                               |
| **Credential safety / never emitting secrets** | **Yes (with a design limit).** Decompile strips `credentials`; author tools reject a `credentials` key in passthrough (live error: “FlowOtter credentials are not authored; omit the credentials key…”); logger redacts secret fields; POST omits credentials so existing config-node credentials are preserved by ID. Limit: it cannot create or edit credential values at all — a human fills them in the editor. | **No.** No credential guard, no redaction, no audit. Flow JSON is passed through raw to `/flow` endpoints, so a caller can delete/recreate config nodes or pass credential fields with no protection.                                                                   |
| **`/comms` capture**                           | **Partial.** Connects to `/comms` lazily and keeps a bounded ring buffer (default 500) for `topic === "debug"` only; live `get_recent_debug_messages` returned `connected: true`. No status/notification topics and no automatic post-deploy error-spike watch.                                                                                                                                                     | **No.** Zero `/comms` references; no debug capture. (`set_debug_state` only toggles a debug node over HTTP.)                                                                                                                                                            |
| **Palette schema**                             | **Partial.** Fetches `GET /nodes` with `Accept: application/json` only, yielding module/type metadata (live `list_installed_node_types`: `source: "admin-api"`, module list). Typed schemas are a shipped catalog of 26 core types, not live runtime `registerType` defaults, so runtime-installed contrib schemas are not extracted.                                                                               | **No / Partial.** `get_nodes` returns only module metadata (`Accept: application/json`); no defaults, credentials, inputs/outputs or help. `validate_flow` does not even consult the palette: a node with type `totally-not-a-node` returned `{"valid": true}` live.    |
| **Streamable HTTP + per-client bearer tiers**  | **No.** Stdio transport only (`src/server/transport/stdio.ts`; zero `StreamableHTTP` references). Tier gates are process-wide env flags (`READ_ONLY_MODE`, `ENABLE_WRITE_TOOLS`, `ENABLE_DEPLOY_TOOLS`, `ENABLE_DANGEROUS_TOOLS`), not per-client bearer tokens.                                                                                                                                                    | **No.** Stdio only (`StdioServerTransport`), no transport or tier/token model at all.                                                                                                                                                                                   |
| **Chit hooks**                                 | **No.** Zero `chit` references. It does have MCP elicitation confirmation and scoped confirmation tokens for dangerous tools, but no approval backend or async deploy state machine. (Chit is skipped in v1, so this is not a differentiator today — only a missing future slot.)                                                                                                                                   | **No.** Zero `chit` references and no approval/consent hook.                                                                                                                                                                                                            |

Other live observations: `flow-otter` advertises 21 tools by default (`tools/list`), with
hidden toolsets still callable (we invoked hidden `add_config_node`); its initialize
handshake reports version `1.3.0` while `package.json` says `2.0.0`. Its staged change
worked end-to-end against Node-RED 5.0.10 (`stage_changes` → `deploy_staged_change` added a
comment node, `rev` `08432e…` → `eaf813…`, snapshot taken). These are good behaviours to
borrow, not a reason to fork.

## Evidence: Node-RED Admin API v2 and palette-schema parseability (#9)

Runtime: `nodered/node-red:5.0.10-debian`, `/settings.version: "5.0.10"`.

### Admin API round-trip, dynamic outputs, subflow, rev/409

Representative fixture loaded with `POST /flows` (`Node-RED-API-Version: v2`,
`Node-RED-Deployment-Type: flows`) returned HTTP 200 with the new rev
`08432eb3feb91397946181af537021b3c76918ff4c31a8ba717b97e40e826ea1`. `GET /flows`
returned 9 items (`spike_tab_1`, `spike_mqtt_cfg`, `spike_inject`, `spike_switch`,
`spike_fn`, `spike_debug`, `spike_sf_def`, `spike_sf_fn`, `spike_sf_inst`); the
`switch` kept `outputs: 2` with `rules.length: 2`; the `mqtt-broker` config node and the
subflow definition (`in`/`out` each length 1) round-tripped; the subflow instance used
`type: "subflow:spike_sf_def"`. Re-posting the same body with the old rev returned:

```text
stale rev POST /flows -> HTTP 409
{"code":"version_mismatch","message":"Error"}
```

### `GET /nodes` — JSON vs HTML

| Request header             | Status | Content-Type                      | Body size     | What it contains                                                                                                                                                          |
| -------------------------- | ------ | --------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Accept: application/json` | 200    | `application/json; charset=utf-8` | 5,382 bytes   | 37 module entries with only `id`, `name`, `types[]`, `enabled`, `local`, `user`, `module`, `version` — **no defaults, no credentials, no schema** (`hasDefaults: false`). |
| `Accept: text/html`        | 200    | `text/html; charset=utf-8`        | 569,280 bytes | 49 `RED.nodes.registerType(...)` blocks and 49 `<script data-help-name="...">` help blocks for the installed palette (Node-RED core 5.0.10).                              |

**Answer: yes — `GET /nodes` with `Accept: text/html` yields machine-parseable
`RED.nodes.registerType` definitions with defaults, credential key names/types, inputs,
outputs, category and help. `application/json` is only a module/type inventory and cannot
replace it.**

Representative HTML snippet (from the artifact `nodes-html.html`):

```javascript
RED.nodes.registerType('switch', {
    color: "#E2D96E",
    category: 'function',
    defaults: {
        name: {value:""},
        property: {value:"payload", required:true, ...},
        propertyType: { value:"msg" },
        rules: { value:[{t:"eq", v:"", vt:"str"}], validate: function (rules, opt) { ... } },
        checkall: {value:"true", required:true},
        repair: {value:false},
        outputs: {value:1}
    },
    inputs: 1,
    outputs: 1,
```

and for a config node's credential keys:

```javascript
RED.nodes.registerType('mqtt-broker',{
    category: 'config',
    defaults: { name: {value:""}, broker: {value:"",required:true}, port: { value:1883, ... }, ... },
    credentials: {
        user: {type:"text"},
        password: {type: "password"}
    },
```

**How to parse it.** Do not `eval` the page: the blocks are JS object literals containing
functions, `RED._(...)`/`RED.validators.*` calls and DOM code. Extract the inline
`<script type="text/javascript">` blocks and walk the AST for
`RED.nodes.registerType(<string>, <object literal>)` — the spike used the TypeScript
compiler parser (`ts.createSourceFile` + `forEachChild`), which returned all 49 types with
literal defaults, credential key/type pairs, category, inputs/outputs. `acorn` (already
planned in #9) is equivalent for the HTML subset; a regex/brace scanner is a fallback only.

Parsed samples from the workflow artifact `nodes-html-parsed.json`:

- `switch`: category `function`; defaults keys `name, property, propertyType, rules,
checkall, repair, outputs`; `property` default `"payload"`, `outputs` default `1`;
  inputs `1`, outputs `1` (declared port count — see dynamic-output gotcha below).
- `function`: category `function`; defaults keys `name, func, outputs, timeout, noerr,
initialize, finalize, libs`; default `func` `"\nreturn msg;"`; `outputs` `1`.
- `mqtt-broker`: category `config`; 30 default keys incl. `broker`, `port: 1883`,
  `protocolVersion: 4`, `keepalive: 60`; `credentials: { user: "text", password:
"password" }`.
- `inject`: category `common`; 9 defaults; inputs `0`, outputs `1`.
- `debug`: category `common`; 9 defaults; inputs `1`, outputs `0`; `<script
data-help-name="debug">` supplies help text.

**Gotchas found (for #9):**

- **Non-literal defaults.** Some values are expressions or functions (e.g. `function`
  `timeout: RED.settings.functionTimeout || 0`, `switch` `rules` array of rule objects,
  `validate` functions, labels). Parse the AST and fall back to “complex/omitted” for
  non-literal values instead of executing JavaScript.
- **Dynamic outputs.** Palette `outputs` is the declared default (`switch: 1`, `function:
1`), not the effective port count. Effective outputs come from the node instance:
  `switch` uses `rules.length` (fixture: 2 rules → 2 outputs/wires), `function` uses its
  `outputs` property; validators must compute effective outputs before port-bound checks.
- **Credentials are declarations only.** `text/html` exposes credential key names and
  types (e.g. `password`), never values. `GET /flows` strips credential values (the
  editor's `has_<key>` placeholders appear in node template snippets, not as schema data),
  and no credential value was present in the JSON/HTML artifacts. `get_node_schema` should
  return the key/type list plus `required` where declared, never values.
- **Subflows are not palette types.** The 49 `registerType` entries do not include
  `subflow`; subflow definitions are core flow constructs (`type: "subflow"` in
  `/flows`), handled separately from palette schema extraction.
- **Help text lives in HTML, not JSON.** Extract the first paragraph of
  `<script data-help-name="<type>">` (49 present in the spike) for `get_node_schema` help.
- **Installed modules metadata comes from JSON.** Use `GET /nodes` with `Accept:
application/json` for module/type/version inventory (`list_node_types(module?)`), and
  the HTML endpoint for per-type schema; cache both with TTL and invalidate after
  `install_module` / `remove_module`.

## Consequences

- M1–M3 are built on our own `src/` modules per `SPEC.md`; no new runtime dependency on
  either candidate. Palette extraction in #9 parses `GET /nodes` HTML (AST) + JSON
  inventory with no `/data/node_modules` mount, matching decision #3 option A.
- Borrowed patterns to implement in our code: staged single-slot authoring pinned to
  `base_rev` (we use `draft_*` + `base_rev`), hash/rev drift refusal before deploy,
  snapshot-before-deploy with byte-identical rollback, refusing blank/credential passthrough
  while updating config nodes in place, and typed core schemas layered over runtime HTML
  defaults.
- `.github/workflows/spike.yml` is kept as a reference spike workflow (manual dispatch and
  the old spike branch trigger); it never runs on `main` pushes or PRs and does not replace
  `ci.yml` or the real-container suite in #14/#21.
- Follow-ups: #9 gets the parser contract above; later units implement Streamable HTTP,
  per-client bearer tiers, audit, Chit slot, protected flows and deploy health watch that
  neither candidate provides.
