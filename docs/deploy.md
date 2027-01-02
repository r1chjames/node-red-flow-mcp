# Deploying node-red-flow-mcp on Kubernetes (Helm)

The standalone Helm chart in [`charts/node-red-flow-mcp/`](../charts/node-red-flow-mcp)
deploys `node-red-flow-mcp` and connects it to an existing Node-RED instance via
`nodeRed.url`. It does not install Node-RED itself.

## Prerequisites

- Kubernetes 1.24+ and Helm 3.12+
- A reachable Node-RED instance (4.x or 5.x)
- A default `StorageClass` (or an existing PVC) for `/data`, which holds the audit log,
  staged drafts, deploy state and flow snapshot git repository

## Quick install

From the published OCI chart:

```sh
helm install node-red-mcp oci://ghcr.io/r1chjames/charts/node-red-flow-mcp \
  --namespace node-red-mcp --create-namespace \
  --set nodeRed.url=http://node-red.default.svc.cluster.local:1880 \
  --set mcpAuth.token="$(openssl rand -hex 24)" \
  --set mcpAuth.tokenTier=read
```

Or from a local checkout:

```sh
helm install node-red-mcp ./charts/node-red-flow-mcp \
  --namespace node-red-mcp --create-namespace \
  -f my-values.yaml
```

All Kubernetes resource names, selectors and Secrets are release-scoped, so multiple
releases can share a cluster without colliding.

## Connecting to Node-RED

Configure `nodeRed.url` (required, `http://` or `https://`) and choose an authentication
mode under `nodeRed.auth.mode`:

| Mode       | When to use                                        | Values / Secret keys                   |
| ---------- | -------------------------------------------------- | -------------------------------------- |
| `none`     | Node-RED has no `adminAuth`                        | None                                   |
| `password` | Node-RED uses standard `adminAuth` login           | `NODERED_USERNAME`, `NODERED_PASSWORD` |
| `token`    | Node-RED defines a custom `tokens()` in `settings` | `NODERED_TOKEN`                        |

For production, prefer `nodeRed.auth.existingSecret` so credentials stay out of Helm
values:

```sh
kubectl -n node-red-mcp create secret generic nodered-auth \
  --from-literal=NODERED_USERNAME=admin \
  --from-literal=NODERED_PASSWORD='<your-password>'
```

```yaml
nodeRed:
  url: http://node-red.default.svc.cluster.local:1880
  auth:
    mode: password
    existingSecret: nodered-auth
```

## MCP client authentication

Choose one mode under `mcpAuth.mode`:

- **`token`** (default): one bearer token mapped to `mcpAuth.tokenTier` (`read`, `stage`,
  `deploy` or `admin`). Provide `mcpAuth.existingSecret` (key `MCP_TOKEN`) or inline
  `mcpAuth.token`.
- **`clientsFile`**: multiple clients with different tiers via `clients.json`. Provide
  `mcpAuth.existingSecret` (key `clients.json`) or inline `mcpAuth.clientsJson`.

Example `clients.json`:

```json
[
  { "token": "<read-token>", "client": "explorer", "tier": "read" },
  { "token": "<stage-token>", "client": "author", "tier": "stage" }
]
```

```sh
kubectl -n node-red-mcp create secret generic mcp-clients \
  --from-file=clients.json=./clients.json
```

```yaml
mcpAuth:
  mode: clientsFile
  existingSecret: mcp-clients
```

## Protected flows and auto-rollback

- `protectedFlows` is empty by default, which **fails closed**: every flow is protected,
  and `draft_deploy`, `rollback` and `trigger_inject` refuse with `ERR_PROTECTED_FLOW`.
  Set `protectedFlows` to a comma-separated list of tab ids or labels that must never
  change, or `"none"` to opt out explicitly when there are no protected flows.
- `autoRollback.mode` defaults to `propose` (`off` | `propose` | `auto`), with
  `autoRollback.threshold: 1`. In `auto` mode, a failed health check restores the entire
  pre-deploy snapshot, which also reverts unrelated nodes sharing a touched tab. Prefer
  `propose` for flows that control physical hardware.

## Persistence and security

- The container runs as non-root uid/gid `10001` with `readOnlyRootFilesystem: true` and
  all Linux capabilities dropped.
- `/data` is backed by a `PersistentVolumeClaim` (default `1Gi`, `ReadWriteOnce`,
  `Recreate` deployment strategy) with `fsGroup: 10001` and `fsGroupChangePolicy:
OnRootMismatch`; `/tmp` is mounted as an `emptyDir`.
- Set `persistence.existingClaim` to reuse a PVC, or `persistence.enabled: false` only
  for ephemeral testing.

## Optional Ingress and NetworkPolicy

- **Ingress:** disabled by default. Set `ingress.enabled: true` and populate
  `ingress.hosts` (and optional `ingress.className` / `ingress.tls`).
- **NetworkPolicy:** disabled by default. Set `networkPolicy.enabled: true` and pass
  standard Kubernetes `NetworkPolicyPeer` entries in `networkPolicy.ingressFrom` (and
  optional `networkPolicy.egress`).

## Verification

Run the built-in Helm connection test:

```sh
helm test node-red-mcp -n node-red-mcp --logs
```

Or check `/healthz` and `/mcp` via port-forward:

```sh
kubectl -n node-red-mcp port-forward svc/node-red-mcp-node-red-flow-mcp 3000:3000
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS -X POST http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Authorization: Bearer <client-token>' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"check","version":"1.0.0"}}}'
```

## Rotating tokens and rolling back

- **Chart-managed secrets:** changing `mcpAuth` or `nodeRed.auth` values updates the
  checksum annotation on the Deployment and rolls the pod automatically.
- **Existing secrets:** update the Kubernetes Secret, then run
  `kubectl -n node-red-mcp rollout restart deployment/<release>-node-red-flow-mcp`.
- **Chart rollback:** run `helm rollback <release> <revision> -n node-red-mcp`.
