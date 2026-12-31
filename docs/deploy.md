# Deploying node-red-flow-mcp

The sidecar runs next to `nodered/node-red:5.0.10-debian` in the `smart-home` namespace.
It listens on `:3000` (`/mcp` and `/healthz`), reaches Node-RED over the pod loopback at
`http://127.0.0.1:1880`, and holds the Node-RED admin token. MCP clients never get that
token; they authenticate to the sidecar with per-client bearer tokens mapped to tiers.

Reference material:

- [`deploy/`](../deploy) — standalone Helm chart used for `helm lint` / `helm template`
  snapshot tests in this repository.
- `charts/node-red/` in `gitlab.com/r1chjames/kubernetes-helm-charts` — production
  ArgoCD-managed chart (the cross-repo MR for #15 adds the same sidecar, secrets,
  ClusterIP service, NetworkPolicy and `settings.js` posture).
- [`SPEC.md`](../SPEC.md) — safety invariants and error codes.

## What the chart creates

| Object                            | Purpose                                                                                                                          |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `Deployment/node-red`             | Node-RED container + `node-red-mcp` sidecar. Sidecar requests `50m`/`64Mi`, limits `100m`/`128Mi`.                               |
| `ConfigMap/node-red-mcp-settings` | `settings.js` wrapper: keeps `adminAuth` enabled for humans and adds `tokens()` service user `mcp`.                              |
| `Service/node-red-mcp`            | ClusterIP, port `mcp: 3000`; never added to a Traefik IngressRoute.                                                              |
| `NetworkPolicy/node-red-mcp`      | Port `3000` reachable only from `personal` and the Tailscale proxy; human editor traffic on `1880` stays routed through Traefik. |
| Secret `node-red-mcp`             | Node-RED admin token; consumed **only** by the sidecar container.                                                                |
| Secret `node-red-mcp-clients`     | `clients.json`; mounted read-only **only** into the sidecar container.                                                           |

Sidecar environment (matches `src/` exactly):

| Variable                   | Value in the chart                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_TRANSPORT`            | `http`                                                                                                                                                                                                                                                                                                                                                            |
| `PORT`                     | `3000`                                                                                                                                                                                                                                                                                                                                                            |
| `NODERED_URL`              | `http://127.0.0.1:1880`                                                                                                                                                                                                                                                                                                                                           |
| `NODERED_TOKEN`            | `secretKeyRef` `node-red-mcp` / `NODERED_TOKEN`                                                                                                                                                                                                                                                                                                                   |
| `MCP_CLIENTS_FILE`         | `/etc/node-red-mcp-clients/clients.json`                                                                                                                                                                                                                                                                                                                          |
| `AUDIT_LOG_PATH`           | `/tmp/audit.jsonl` (pod-local; mount a writable volume if it must survive restarts)                                                                                                                                                                                                                                                                               |
| `NODE_RED_PROTECTED_FLOWS` | unset by default; when unset/empty it fails closed: `draft_deploy`, `rollback` and `trigger_inject` refuse every touched tab with `ERR_PROTECTED_FLOW`; set `sidecar.env.NODE_RED_PROTECTED_FLOWS` to comma-separated protected tab/subflow **ids, labels or names**, or `none` to explicitly opt out when the deployment truly has no protected tabs (issue #31) |

## 1. Create the secrets (placeholders only)

Never commit a real token, password, or `clients.json`. The chart values contain
placeholders only. Create secrets out of band, or for the GitLab chart repo seal them as
a `SealedSecret` following that repo's `SECRETS.md` (`kubectl create secret --dry-run=client -o yaml | kubeseal --cert ...`).

`node-red-mcp` holds one key, `NODERED_TOKEN`, a random token used by the sidecar:

```sh
# generate a high-entropy token with your secret manager / openssl; do not paste it into git
kubectl -n smart-home create secret generic node-red-mcp \
  --from-literal=NODERED_TOKEN='<REPLACE_WITH_RANDOM_ADMIN_TOKEN>'
```

`node-red-mcp-clients` holds the JSON file of per-client bearer tokens and tiers:

```sh
kubectl -n smart-home create secret generic node-red-mcp-clients \
  --from-file=clients.json=./clients.json
```

`clients.json` format (tokens must be unique and non-empty; tiers are `read`, `stage`,
`deploy`, `admin`):

```json
[
  { "token": "<REPLACE_WITH_READ_TOKEN>", "client": "explorer", "tier": "read" },
  { "token": "<REPLACE_WITH_STAGE_TOKEN>", "client": "author", "tier": "stage" }
]
```

`settings.js` validates the static service user `mcp` against the **SHA-256 digest** of
`NODERED_TOKEN`, not the token itself: the raw token is only mounted into the sidecar,
while the digest lives in chart values. Compute it without writing the token to shell
history or logs, then replace `nodeRed.adminAuth.mcpTokenSha256` (reference chart) /
`node-red.mcpSidecar.settings.mcpTokenSha256` (production chart) before syncing.
Changing the digest changes the pod `checksum/mcp-settings` annotation and rolls the
pod automatically:

```sh
printf '%s' "$NODERED_TOKEN" | sha256sum
```

Human editor login stays in `settings.js` `adminAuth.users`. Copy only the existing
bcrypt password hashes from the cluster's `/data/settings.js` (never plaintext
passwords); the production wrapper loads `/data/settings.js` from the PVC so existing
users and settings keep working.

## 2. Install / sync

- Production: merge the `kubernetes-helm-charts` MR; ArgoCD applies `HEAD` to
  `smart-home`. Check the Application:
  `kubectl -n infra get application node-red`.
- Reference chart locally:

```sh
helm lint deploy
helm template node-red-mcp deploy --namespace smart-home >/tmp/node-red-mcp.yaml
```

## 3. Verify the sidecar

`/healthz` does not require a token:

```sh
kubectl -n smart-home port-forward svc/node-red-mcp 3000:3000
curl -fsS http://127.0.0.1:3000/healthz
```

Verify `initialize` from inside the cluster (`personal` namespace, which the
NetworkPolicy allows). Replace only the placeholder with a `read`-tier client token from
`node-red-mcp-clients`:

```sh
kubectl -n personal run mcp-init-check --rm -i --restart=Never \
  --image=curlimages/curl:8.12.1 --command -- \
  curl -fsS \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H 'Authorization: Bearer <READ_TIER_CLIENT_TOKEN>' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"in-cluster-check","version":"1.0.0"}}}' \
    http://node-red-mcp.smart-home.svc.cluster.local:3000/mcp
```

Expect a JSON-RPC result with `serverInfo.name` and `protocolVersion`, not a 401.
Then confirm the browser editor still loads through Traefik with the existing human
`adminAuth` login. For the secret wiring, inspect the Deployment/Pod, not the Secret
object itself (`get secret` only shows keys, not consumers):

```sh
kubectl -n smart-home get deploy node-red -o yaml
kubectl -n smart-home describe pod -l app.kubernetes.io/name=node-red
```

Confirm `secretKeyRef` `node-red-mcp`/`NODERED_TOKEN` and the `node-red-mcp-clients`
volume are wired into `node-red-mcp` only, not the `node-red` container or any other
container in the pod.

The dev pod has no `kubectl` or kubeconfig, so ArgoCD sync and in-cluster curl are run
from a machine with cluster access.

## 4. Client tokens and tiers

Each row in `clients.json` is a bearer token accepted only on `/mcp`:

| Tier     | Allowed tools                                                                            |
| -------- | ---------------------------------------------------------------------------------------- |
| `read`   | inspect flows/config, palette schemas, `/comms` debug, Loki logs                         |
| `stage`  | TTL drafts and `trigger_inject` (no deploy)                                              |
| `deploy` | `draft_deploy`, `await_deploy`, `rollback` — v1 deploy gate is the `deploy` bearer token |
| `admin`  | admin-tier tools                                                                         |

Tokenless stdio defaults to `read`. A forbidden call returns
`ERR_TIER_FORBIDDEN`. To rotate a client token, update `clients.json`, recreate
`node-red-mcp-clients`, and roll the pod: bump
`node-red.mcpSidecar.rollout.clientsChecksum` (changes the pod
`checksum/mcp-clients` annotation) or run
`kubectl -n smart-home rollout restart deploy/node-red` (the Secret mount is a
`subPath`, so a Secret update alone does not restart the pod). No Node-RED admin token
change is needed. Rotating the admin token also requires updating the digest value
above so both the digest and the rollout change together.

## 5. Tailscale access

The NetworkPolicy permits port `3000` from:

- pods in the `personal` namespace (`kubernetes.io/metadata.name: personal`), and
- the Tailscale subnet-router/proxy pod in `infra` with labels
  `app.kubernetes.io/name=tailscale-subnet-router` and `app.kubernetes.io/instance=tailscale`.
  Adjust `networkPolicy` (reference chart) / `node-red.mcpSidecar.networkPolicy`
  (production chart) values if the Tailscale proxy labels change.

Existing in-cluster callers of Node-RED port 1880 keep working: the policy allows
1880 from `personal` (Hermes) and `monitoring` (the Prometheus blackbox probe), plus
the existing Traefik routes for humans/code-server. MCP port 3000 is never opened to
those namespaces unless listed in `clientNamespaces`.

The subnet router advertises `10.42.0.0/16` and `10.43.0.0/16`, so a tailnet client can
reach `http://<node-red-mcp ClusterIP>:3000/mcp` (or the service DNS if it has cluster
DNS). MCP is never exposed through the public Traefik IngressRoute.

## 6. Rollback and notes

- Roll back the chart change in Git and let ArgoCD sync (or revert the MR); for a local
  release, `helm rollback <release>` / `kubectl -n smart-home rollout undo deploy/node-red`.
- Removing the sidecar container and NetworkPolicy restores the previous Node-RED pod
  without touching `/data` flows or credentials. Delete the two Secrets only if they are
  no longer needed.
- `settings.js` `adminAuth` remains enabled for humans; `tokens()` only adds the
  `mcp` service user. If the wrapper's `mcpTokenSha256` is still a placeholder,
  `tokens()` denies the service token and sidecar tool calls return an auth error; browser
  login is unaffected, and the checksum annotation only rolls the pod when the digest
  value changes. Set the real digest before syncing the production chart.
- Audit records go to `/tmp/audit.jsonl` in this chart (pod-local). For durable audit,
  mount a writable volume owned by uid `10001` at a different path and set
  `AUDIT_LOG_PATH` accordingly. Never log tokens or raw credential arguments.
- Protected flows (issue #31): an unset or empty allowlist fails closed for
  `draft_deploy`, `rollback` and `trigger_inject` on every touched tab; they refuse
  with `ERR_PROTECTED_FLOW`. Set `NODE_RED_PROTECTED_FLOWS` to a comma-separated list
  of protected tab/subflow ids, labels or names to protect only matching tabs.
  `NODE_RED_PROTECTED_FLOWS_FILE` (a JSON array or `{"ids": [], "labels": []}`) wins
  over the inline env value; malformed or unreadable files fail closed, and an empty
  parsed file list fails closed too. Explicit opt-out is inline
  `NODE_RED_PROTECTED_FLOWS=none` with no file configured, which disables protection.
  Startup logs state fail-closed, allowlist configured, or explicit opt-out. The chart
  exposes only the inline env; `NODE_RED_PROTECTED_FLOWS_FILE` needs its own ConfigMap
  volume added to the deployment template.
- Do not copy credentials from the GitLab chart's `values.yaml` (for example the
  code-server password) into this repository, docs, issues, or PRs.
- Auto-rollback policy (issue #32): `AUTO_ROLLBACK` (`off|propose|auto`, default
  `propose`) and `AUTO_ROLLBACK_THRESHOLD` (integer >= 1, default 1) gate what
  happens when the post-deploy health watch raises `ERR_POST_DEPLOY_ERRORS` on touched
  nodes. `off` never rolls back; `propose` keeps the deploy snapshot id and re-offers the
  one-call `rollback(snapshot_id)` without executing; `auto` executes `rollbackFlows`,
  which still snapshots the current live flows first (invariant 4) and refuses protected
  flows unless the note flags "protected". The policy lives in `src/deploy/policy.ts` and
  is consulted by the deploy executor (`src/deploy/executor.ts`, issue #75) on both
  `ERR_POST_DEPLOY_ERRORS` paths: runtime verification failure and health-watch error
  spike. The executed restore result (auto mode) is attached to the raised error's
  details as `auto_rollback`.
  **Blast-radius caveat for physical hardware:** the restore is a wholesale `flows`
  deploy of the pre-deploy snapshot, so it reverts _unrelated_ nodes sharing a touched
  tab — heating or hot water devices on the same tab as a failing node are reverted too,
  and the post-restore health watch can miss an error spike that only appears after the
  revert. For physical hardware prefer `propose` (or a manual, targeted rollback) over
  `auto`, and verify the touched tab holds no shared hardware before enabling `auto`.
