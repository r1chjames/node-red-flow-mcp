# Live verification — non-critical flow change cycle (#27)

> **Status: blocked / not yet run.** The production sidecar is not deployed yet:
> issue #15 (sidecar + secrets + NetworkPolicy in `kubernetes-helm-charts`) is still
> open, and the dev pod has no `kubectl` or cluster access. Do not attempt production
> access from the dev pod. Run this runbook from a machine with tailnet/cluster access
> once #15 has merged and ArgoCD reports the `node-red` Application healthy, then record
> the evidence on issue #27.

This is the manual acceptance run for the M3 exit: one real change cycle on a
**non-critical** live flow (never heating or hot water), authorised by the v1
`deploy`-tier client token and — once the Chit backend is enabled — re-run with a
phone approval. The automated equivalent runs in CI against a real Node-RED 5.0.10
container (`test-integration/chit-cycle.test.ts`, `integration.yml`).

## Scope and safety

- Pick a **non-critical tab** (`<NON_CRITICAL_TAB_ID>`) such as a diagnostics or
  test-flow tab. Never touch the protected heating or hot-water tabs, and never edit
  in the browser editor while the draft is open (that produces a stale rev).
- The change adds two nodes to that tab in one atomic draft: an `inject` probe node
  and a `debug` node wired from it. No config node is removed or recreated, so the
  credential-preservation invariant can be spot-checked against the live MQTT broker.
- Never paste a client bearer token, the Chit token, the Node-RED admin token, or any
  credential into a command log, PR, issue comment or evidence dump.

## Prerequisites

1. **Sidecar deployed (#15).** From a machine with cluster access:
   - `kubectl -n smart-home get deploy node-red -o jsonpath='{range .spec.template.spec.containers[*]}{.name}{"\n"}{end}'`
     shows the `node-red` and `node-red-mcp` containers; `describe pod` shows the pod
     ready and the `node-red-mcp` readiness probe `/healthz` passing.
   - `kubectl -n smart-home get deploy node-red -o jsonpath='{range .spec.template.spec.containers[?(@.name=="node-red-mcp")].env[*]}{.name}{"\n"}{end}'`
     lists the sidecar env names only (`NODERED_URL`, `NODERED_TOKEN`, `MCP_CLIENTS_FILE`,
     `AUDIT_LOG_PATH`, and `SNAPSHOT_REPO_PATH`; for the Chit variant also
     `DEPLOY_APPROVAL=chit`, `CHIT_URL`, `CHIT_TOKEN`). Never print env values.
   - `kubectl -n smart-home exec deploy/node-red -c node-red-mcp -- ls -la "$SNAPSHOT_REPO_PATH"`
     (or inspect the mounted volume) confirms `SNAPSHOT_REPO_PATH` exists, points at a
     writable clone of `node-red-flows` as uid 10001, and has a `.git` directory. If it
     is unset, `draft_deploy`/`rollback` fail with "snapshot store not configured".
2. **Client token with `deploy` tier.** Read the token for a `clients.json` entry whose
   tier is `deploy` from Secret `node-red-mcp-clients` out of band; also have `read` and
   `stage` tokens for discover/draft/trigger steps. Do not commit or echo them.
3. **Reach the sidecar.** Either a tailnet client using the `node-red-mcp` ClusterIP on
   port `3000` (NetworkPolicy allows the tailscale proxy) or a local forward:
   ```sh
   kubectl -n smart-home port-forward svc/node-red-mcp 3000:3000
   curl -fsS http://127.0.0.1:3000/healthz
   ```
   Configure the MCP client/agent session against `http://127.0.0.1:3000/mcp` (or the
   ClusterIP) with the bearer token for the tier each step needs.
4. **Chit variant only (optional for v1).** The sidecar runs with
   `DEPLOY_APPROVAL=chit`, `CHIT_URL` and `CHIT_TOKEN` injected from the chart's secret
   wiring (not in git). Confirm the phone approver can see and decide a Chit
   `deploy_approval` request. The `deploy`-tier token is still required.
5. **Baseline facts to record:**
   - `get_runtime_state` → `<BASE_REV>`, flow state `start`.
   - `list_snapshots limit=5` → existing snapshot ids and the latest deploy snapshot.
   - `list_config_nodes type="mqtt-broker"` → broker config node id (`<BROKER_ID>`),
     `ref_count`, credential-set flags.
   - `get_status` (or `get_status flow=<NON_CRITICAL_TAB_ID>`) → baseline status for the
     MQTT broker/in node (`connected`).
   - **Admin-token custody proof:** in the agent's own process environment run
     `printenv NODERED_TOKEN` (expect exit 1 / empty output) and
     `env | grep -iE 'node.?red.*token|nodered_token'` (expect no match); the agent's MCP
     client config holds only a per-client bearer token. In the cluster,
     `kubectl -n smart-home get deploy node-red -o yaml` shows the `NODERED_TOKEN`
     `secretKeyRef` only on the `node-red-mcp` container, not the `node-red` container.
     Record the outputs (they contain no secret values).

## Step 1 — Discover (`read` tier)

1. `get_runtime_state` — record live `rev` as `<BASE_REV>`.
2. `list_flows` — confirm `<NON_CRITICAL_TAB_ID>` is non-critical (not heating/hot water)
   and record its label and node count.
3. `get_flow(id=<NON_CRITICAL_TAB_ID>, format="json")` — capture the baseline tab JSON
   (or its SHA-256) for the post-rollback byte-equality check.
4. `list_config_nodes(type="mqtt-broker")` — record `<BROKER_ID>` and credential flags.
5. `get_node_schema(type="inject")` and `get_node_schema(type="debug")` — confirm the
   palette exposes both node types before drafting.

## Step 2 — Draft, layout, validate (`stage` tier)

1. `draft_begin(flow_ids=["<NON_CRITICAL_TAB_ID>"], description="Issue #27 live verification")`
   — record `draft_id` and `base_rev` (must equal `<BASE_REV>`).
2. `draft_patch(draft_id, ops=[...])` — one atomic batch:
   - `add_node(ref="$probe_inject", z="<NON_CRITICAL_TAB_ID>", type="inject", fields={name:"Issue 27 probe", ...})`
   - `add_node(ref="$probe_debug", z="<NON_CRITICAL_TAB_ID>", type="debug", fields={name:"Issue 27 probe debug", active:true})`
   - `wire(from="$probe_inject", port=0, to="$probe_debug")`
     Record the returned node ids (`<INJECT_ID>`, `<DEBUG_ID>`).
3. `draft_layout(draft_id, flow_id="<NON_CRITICAL_TAB_ID>")`.
4. `draft_validate(draft_id, deployment_type="nodes")` — expect `ok: true`; record any
   warnings and the `blast_radius` (must not include a protected flow).
5. `draft_diff(draft_id, format="summary")` — record the node/field diff. If a
   protected flow appears in blast radius, discard the draft and stop.

## Step 3 — Deploy (`deploy` tier)

### v1 path (default, `DEPLOY_APPROVAL=none`)

1. `draft_deploy(draft_id, deployment_type="nodes", note="Issue #27 live verification (deploy-tier token)")`
   — expect `status: "pending"`, a `preview` matching `draft_diff`; record `deploy_id`.
   Authorization path to record: **`deploy`-tier bearer token**, approval backend `none`.
2. Loop `await_deploy(deploy_id, timeout_s=25)` while `status` is `pending`.
   On `executed`, record `snapshot_id` (`<PRE_DEPLOY_SNAPSHOT_ID>`), `rev_after`
   (`<DEPLOYED_REV>`) and `health_watch` (expect `skipped: false`, no error payloads).
3. On `ERR_STALE_REV`/409: stop, do not force; `draft_rebase(draft_id)`, resolve
   conflicts, re-validate and submit a new `draft_deploy`. On `ERR_APPROVAL_DENIED`:
   stop and address the reason.

### Chit-enabled variant (`DEPLOY_APPROVAL=chit`)

1. `draft_deploy(draft_id, deployment_type="nodes", note="Issue #27 live verification (Chit-approved)")`
   — expect `status: "pending"` plus `chit_request_id` (`<CHIT_REQUEST_ID>`). The Chit
   request is bound to the diff, `base_rev` and `deployment_type` (binding hash).
2. Approve the request **from the phone via Chit**. Denial or expiry makes the next
   `await_deploy` return `ERR_APPROVAL_DENIED` with no snapshot and no rev change; if
   that happens, record it, discard the draft and start over.
3. Loop `await_deploy(deploy_id, timeout_s=25)` while `pending`; on `executed` record
   `chit_request_id`, `snapshot_id`, `rev_after` and `health_watch`. Authorization path
   to record: **`deploy`-tier token + Chit approval `<CHIT_REQUEST_ID>`**.
   If the draft changed after approval, execution refuses with `ERR_APPROVAL_DENIED`;
   submit a new `draft_deploy`.
4. `list_snapshots limit=5` — the newest deploy snapshot metadata must show `caller`,
   `tier: "deploy"`, the note, `rev_before: <BASE_REV>`, `deployment_type: "nodes"`
   and `chit_request_id: <CHIT_REQUEST_ID>`.

## Step 4 — Verify the deploy (`read` / `stage` tier)

1. `get_runtime_state` — live `rev` equals `<DEPLOYED_REV>`.
2. `get_flow(id=<NON_CRITICAL_TAB_ID>, format="outline")` — both probe nodes are present
   and wired.
3. **Credential spot-check / MQTT broker still connected:**
   - `get_status` — the MQTT broker/in nodes report `connected` (record the statuses
     before and after, and confirm `<BROKER_ID>` is listed).
   - `list_config_nodes(type="mqtt-broker")` — `<BROKER_ID>` still has the same
     `ref_count` and credential-set flags; no new config node was created.
   - `get_debug(since=<deploy timestamp>)` — no new errors on touched nodes.
4. **Inject probe:** `trigger_inject(id=<INJECT_ID>, payload={"payload":"issue-27-probe"})`
   — expect `injected: true` and `captured.count > 0` with debug/status events from
   `<DEBUG_ID>`. Record `captured.count` and a trimmed event sample (no secrets).
5. Record the health-watch result from `await_deploy` (`skipped: false`, errors empty)
   alongside `get_debug`.

## Step 5 — Rollback (`deploy` tier)

1. `rollback(snapshot_id=<PRE_DEPLOY_SNAPSHOT_ID>)` (or `rollback()` to take the latest
   deploy snapshot). With Chit enabled, `rollback` creates the Chit request and polls it
   inside the same blocking call (default 25s, `DEFAULT_APPROVAL_TIMEOUT_MS` in
   `src/deploy/rollback.ts`); have the phone approver ready and approve promptly. If the
   call returns `ERR_APPROVAL_DENIED` (denied, expired or timed out), no restore occurred;
   record it and retry with the phone ready.
2. Expect `restored_snapshot_id == <PRE_DEPLOY_SNAPSHOT_ID>`, a new safety
   `snapshot_id` (`<PRE_ROLLBACK_SNAPSHOT_ID>`), `rev_before == <DEPLOYED_REV>`,
   `rev_after == <BASE_REV>` (Node-RED's v2 `rev` is a content hash, so restoring
   byte-equal pre-deploy flows reproduces the baseline rev; record it as
   `<ROLLBACK_REV> == <BASE_REV>`),
   `approval.backend` (`none` for v1, `chit` with its `chit_request_id` for the Chit
   variant), and `health_watch.skipped: false` with no errors.
3. **Byte-equality check:**
   - `get_flow(id=<NON_CRITICAL_TAB_ID>, format="json")` now matches the Step 1 baseline
     (compare the SHA-256 of the canonical JSON); `search(query="Issue 27 probe")`
     returns no probe nodes.
   - `list_snapshots limit=5` shows the pre-deploy snapshot and the pre-rollback safety
     snapshot (`snapshot_kind: "rollback"`, note naming
     `<PRE_DEPLOY_SNAPSHOT_ID>`, `rev_before: <DEPLOYED_REV>`), with the Chit request id
     recorded when enabled.
   - In the cluster (optional, for the git evidence):
     `kubectl -n smart-home exec deploy/node-red -c node-red-mcp -- git -C "$SNAPSHOT_REPO_PATH" log --format='%h %s' -n 3`
     lists the snapshot commits as `snapshot: <id>`; read the recorded caller/note/rev
     (and `chit_request_id` when Chit was used) from
     `git -C "$SNAPSHOT_REPO_PATH" show <PRE_DEPLOY_SNAPSHOT_COMMIT>:metadata/<PRE_DEPLOY_SNAPSHOT_ID>.json`
     (and the same for the pre-rollback safety snapshot).
4. Confirm `get_runtime_state` rev equals `<BASE_REV>` (`<ROLLBACK_REV>`) and the browser editor still
   loads with the existing human login.

## Evidence checklist for the issue #27 comment

Record all of the following on issue #27 (no secrets or credential values):

- [ ] Sidecar deployment confirmation (#15): pod ready, `/healthz` OK, sidecar env names
      include `SNAPSHOT_REPO_PATH` (and Chit env for the phone-approved run).
- [ ] Snapshot ids: `<PRE_DEPLOY_SNAPSHOT_ID>` and `<PRE_ROLLBACK_SNAPSHOT_ID>`,
      plus the `list_snapshots` metadata excerpt.
- [ ] Authorization path: v1 `deploy`-tier token (`backend: none`) and, for the
      Chit-enabled re-run, the `chit_request_id` from both `draft_deploy` and the
      snapshot metadata.
- [ ] Revs: `<BASE_REV>`, `<DEPLOYED_REV>`, `<ROLLBACK_REV>` (equals `<BASE_REV>` on a
      byte-equal restore because `rev` is a content hash).
- [ ] Health-watch result: `await_deploy` and `rollback` `health_watch` payloads and
      `get_debug` post-deploy check (no errors on touched nodes).
- [ ] Credential spot-check: `<BROKER_ID>` still `connected` post-deploy/post-rollback,
      credential-set flags unchanged, no `ERR_CREDENTIAL_RISK` or credential wipe.
- [ ] Rollback byte-equality: tab JSON hash before deploy == after rollback; probe nodes
      absent; pre-deploy snapshot flows match live flows.
- [ ] `trigger_inject` result: `injected: true`, captured event count/sample.
- [ ] Admin-token custody proof: agent env has no `NODERED_TOKEN` (empty grep /
      non-zero `printenv`), and `NODERED_TOKEN` `secretKeyRef` is wired only into the
      `node-red-mcp` container.
- [ ] Tick issue #27's acceptance boxes or open linked follow-up issues for any gap
      found during the live run.

## Abort / recovery

- Any failure before approval: `draft_discard(draft_id)`; nothing in Node-RED changed.
- Any failure after deploy: call `rollback(snapshot_id=<PRE_DEPLOY_SNAPSHOT_ID>)`
  immediately, then record the error and rev.
- Never force-overwrite a stale rev or hand-edit `/data/flows.json`; if the sidecar or
  snapshot repo is unhealthy, recover the chart via ArgoCD/`kubectl rollout undo` as in
  [`docs/deploy.md`](deploy.md).
