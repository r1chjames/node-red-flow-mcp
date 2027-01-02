# node-red-flow-mcp

An MCP server for safe, LLM-driven Node-RED flow authoring and administration. Instead
of editing `flows.json` by hand, an assistant builds changes in a draft, validates them
against your live Node-RED palette, previews a diff, snapshots the live flows to git,
deploys with minimal scope, watches `/comms` for errors, and offers one-call rollback.

What sets it apart:

- **Per-client access tiers** (`read`, `stage`, `deploy`, `admin`): read-only by default,
  with write access granted explicitly.
- **Credential custody:** Node-RED credentials live only inside this server; MCP clients
  never see them.
- **Pre-deploy git snapshots:** every deploy commits the live `flows.json` (with
  credentials stripped) before modifying Node-RED.
- **Post-deploy health watch & rollback:** watches `/comms` after every deploy and offers
  one-call rollback to the pre-deploy snapshot.
- **Credential preservation:** config nodes are updated in place; empty or null
  credential objects are refused with `ERR_CREDENTIAL_RISK`.
- **Fail-closed protected flows:** deploys, rollbacks and `trigger_inject` are refused
  until you declare which flows are protected (or explicitly set `none`).

## Five-minute start

### 1. `npx` (stdio, local MCP client)

Requires Node.js 22+ and `git` (for pre-deploy snapshots when deploying).

Read-only (default):

```sh
NODERED_URL=http://127.0.0.1:1880 npx node-red-flow-mcp
```

With deploys enabled against a Node-RED using `adminAuth`:

```sh
NODERED_URL=http://127.0.0.1:1880 \
NODERED_USERNAME=admin \
NODERED_PASSWORD='your-password' \
MCP_STDIO_TIER=deploy \
NODE_RED_PROTECTED_FLOWS=none \
npx node-red-flow-mcp
```

### 2. Docker / Docker Compose

To run Node-RED and `node-red-flow-mcp` together with persistent volumes, copy
[`compose.yaml`](compose.yaml) and [`.env.example`](.env.example):

```sh
cp .env.example .env
# Edit .env: set MCP_TOKEN (e.g. openssl rand -hex 24), MCP_TOKEN_TIER, and
# NODE_RED_PROTECTED_FLOWS (tab ids/names or "none").
docker compose up -d
curl -fsS http://127.0.0.1:3000/healthz
```

Or run against an existing Node-RED instance:

```sh
docker run -d --name node-red-flow-mcp \
  -p 127.0.0.1:3000:3000 \
  -v node-red-flow-mcp-data:/data \
  -e NODERED_URL=http://host.docker.internal:1880 \
  -e NODERED_USERNAME=admin \
  -e NODERED_PASSWORD='your-password' \
  -e MCP_TOKEN="$(openssl rand -hex 24)" \
  -e MCP_TOKEN_TIER=read \
  -e NODE_RED_PROTECTED_FLOWS=none \
  ghcr.io/r1chjames/node-red-flow-mcp:latest
```

Images are published for `linux/amd64` and `linux/arm64` as `:latest`, `:X.Y`, `:X.Y.Z`,
`:vX.Y.Z` (on `v*` tags), `:edge` (on `main`), and `:sha-<short>`.

### 3. Helm (Kubernetes)

The standalone chart connects to an existing Node-RED via `nodeRed.url`:

```sh
helm install node-red-mcp oci://ghcr.io/r1chjames/charts/node-red-flow-mcp \
  --namespace node-red-mcp --create-namespace \
  --set nodeRed.url=http://node-red.default.svc.cluster.local:1880 \
  --set mcpAuth.token="$(openssl rand -hex 24)" \
  --set mcpAuth.tokenTier=read
```

See [`docs/deploy.md`](docs/deploy.md) for existing Secrets, `clients.json`,
`protectedFlows`, persistence, Ingress, and NetworkPolicy.

## MCP client setup

### Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "node-red": {
      "command": "npx",
      "args": ["-y", "node-red-flow-mcp"],
      "env": {
        "NODERED_URL": "http://127.0.0.1:1880",
        "NODERED_USERNAME": "admin",
        "NODERED_PASSWORD": "your-password"
      }
    }
  }
}
```

### Claude Code

stdio (read-only by default):

```sh
claude mcp add node-red \
  -e NODERED_URL=http://127.0.0.1:1880 \
  -- npx -y node-red-flow-mcp
```

Streamable HTTP:

```sh
claude mcp add --transport http node-red http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer <your-mcp-token>"
```

### Cursor

Add to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "node-red": {
      "command": "npx",
      "args": ["-y", "node-red-flow-mcp"],
      "env": {
        "NODERED_URL": "http://127.0.0.1:1880"
      }
    }
  }
}
```

### VS Code

Add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "node-red": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "node-red-flow-mcp"],
      "env": {
        "NODERED_URL": "http://127.0.0.1:1880"
      }
    }
  }
}
```

### Generic Streamable HTTP

Send JSON-RPC requests to `POST /mcp` with:

```sh
curl -fsS -X POST http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Authorization: Bearer <your-mcp-token>' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"client","version":"1.0.0"}}}'
```

For multiple clients with different tiers, pass `MCP_CLIENTS_FILE` pointing to a JSON
file kept outside git:

```json
[
  { "token": "replace-me-read-token", "client": "explorer", "tier": "read" },
  { "token": "replace-me-stage-token", "client": "author", "tier": "stage" }
]
```

Tokens must be unique and non-empty; tiers are `read`, `stage`, `deploy`, and `admin`.

## Configuration

| Variable                        | Default                                       | Purpose                                                                                                                           |
| ------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_TRANSPORT`                 | `http` (`stdio` via `npx`)                    | `http`, `stdio`, `both` or `none`. `none` and unknown values refuse to start. `--stdio` / `--http` override it.                   |
| `PORT`                          | `3000`                                        | HTTP listen port for `/mcp` and `/healthz`.                                                                                       |
| `MCP_TOKEN`                     | unset                                         | Bearer token for a single HTTP client. HTTP mode needs this or `MCP_CLIENTS_FILE`, not both.                                      |
| `MCP_TOKEN_TIER`                | `read`                                        | Access tier for `MCP_TOKEN`: `read`, `stage`, `deploy` or `admin`.                                                                |
| `MCP_CLIENTS_FILE`              | unset                                         | Path to a JSON array of `{ token, client, tier }` entries for multiple HTTP clients. Fails startup if unreadable or invalid.      |
| `MCP_STDIO_TIER`                | `read`                                        | Access tier for the stdio client. Anything above `read` allows local MCP clients to modify flows.                                 |
| `NODERED_URL`                   | `http://127.0.0.1:1880`                       | Node-RED Admin API v2 base URL.                                                                                                   |
| `NODERED_USERNAME`              | unset                                         | Node-RED username for `adminAuth` login via `POST /auth/token`. Must be set with `NODERED_PASSWORD`.                              |
| `NODERED_PASSWORD`              | unset                                         | Node-RED password for `adminAuth` login (not trimmed; never logged or echoed in errors). Cannot be combined with `NODERED_TOKEN`. |
| `NODERED_TOKEN`                 | unset                                         | Static Node-RED bearer token (for a custom `tokens()` function in `settings.js`). Cannot be combined with username/password.      |
| `DATA_DIR`                      | `~/.node-red-flow-mcp` (`/data` in the image) | Root directory for audit log, drafts, deploy state and flow snapshots.                                                            |
| `AUDIT_LOG_PATH`                | `$DATA_DIR/audit.jsonl`                       | Append-only JSONL audit log; tool arguments are recorded only as SHA-256 hashes.                                                  |
| `AUDIT_LOG_MAX_BYTES`           | `5242880`                                     | Rotates the audit log to numbered `.1`..`.5` backups before a write would exceed this size.                                       |
| `SNAPSHOT_REPO_PATH`            | `$DATA_DIR/snapshots`                         | Git repository for pre-deploy flow snapshots. Created automatically when missing or empty; non-empty non-repos are refused.       |
| `NODERED_DRAFT_DIR`             | `$DATA_DIR/drafts`                            | Directory for staged drafts (JSON, mode `0600`).                                                                                  |
| `NODERED_DRAFT_TTL_MIN`         | `60`                                          | Draft TTL in minutes before `ERR_DRAFT_EXPIRED`. Expired drafts are swept on access and periodically.                             |
| `DEPLOY_STATE_DIR`              | `$DATA_DIR/deploys`                           | Directory persisting pending/completed deploy and rollback state.                                                                 |
| `NODE_RED_PROTECTED_FLOWS`      | unset (all protected)                         | Comma-separated tab/subflow ids or labels that must never change, or `none` to explicitly opt out. Fails closed when unset/empty. |
| `NODE_RED_PROTECTED_FLOWS_FILE` | unset                                         | JSON file (array or `{"ids":[],"labels":[]}`) of protected flows. Takes precedence over `NODE_RED_PROTECTED_FLOWS`; fails closed. |
| `AUTO_ROLLBACK`                 | `propose`                                     | Action on `ERR_POST_DEPLOY_ERRORS`: `off`, `propose` (offer rollback id) or `auto` (restore pre-deploy snapshot automatically).   |
| `AUTO_ROLLBACK_THRESHOLD`       | `1`                                           | Minimum post-deploy error count on touched nodes before auto-rollback policy triggers (integer >= 1).                             |
| `LOKI_URL`                      | unset                                         | Loki base URL for `get_logs` (`/loki/api/v1/query_range`). Unset keeps the tool registered and returns a clear error when called. |
| `LOKI_TOKEN`                    | unset                                         | Optional bearer token sent to Loki; never logged or echoed in errors.                                                             |
| `LOKI_NAMESPACE`                | unset                                         | Optional LogQL `namespace` label selector for `get_logs`.                                                                         |
| `LOKI_APP`                      | `node-red`                                    | LogQL `app` label selector for `get_logs`.                                                                                        |
| `DEPLOY_APPROVAL`               | `none`                                        | Experimental/optional: set to `chit` to require external approval via Chit before deploying. Normal v1 deploys use `deploy` tier. |
| `CHIT_URL`                      | unset                                         | Experimental/optional: base URL of an external Chit approval gateway when `DEPLOY_APPROVAL=chit`.                                 |
| `CHIT_TOKEN`                    | unset                                         | Experimental/optional: bearer token for the external Chit approval gateway.                                                       |

## How it works

Tools follow a six-stage loop — **inspect -> draft -> validate -> preview/diff ->
deploy -> verify/rollback** — grouped into four bearer tiers:

| Tier     | Capabilities                                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------------- |
| `read`   | Inspect flows/config/credentials flags, palette schemas, `/comms`, `get_logs`, `watch`, `trace_message`, `list_snapshots` |
| `stage`  | TTL-backed drafts (`draft_begin`/`patch`/`validate`/`diff`/`export`/`rebase`/`discard`) and `trigger_inject`              |
| `deploy` | `draft_deploy`, `await_deploy`, `rollback`                                                                                |
| `admin`  | Palette module installation/removal and runtime admin operations                                                          |

See [`SPEC.md`](SPEC.md) for the complete tool tables, error taxonomy (14 structured
codes), `$ref` draft model, and the nine safety invariants.

## Security model & known limits

- **Custody, not prompts:** Node-RED credentials stay inside the server. Clients hold
  per-client bearer tokens scoped to a tier.
- **Read-only by default:** tokenless stdio defaults to `read`; write tiers require an
  explicit `MCP_STDIO_TIER`, `MCP_TOKEN_TIER`, or `clients.json` grant.
- **Protected flows:** unset or empty protection fails closed, blocking deploys,
  rollbacks, and unapproved `trigger_inject` calls with `ERR_PROTECTED_FLOW`.
- **Credential preservation:** config nodes are patched in place and empty/null
  credential objects are blocked. Pre-deploy snapshots strip credential values.
- **Rollback blast radius:** restoring a snapshot deploys the entire pre-deploy state of
  touched tabs, reverting unrelated nodes on the same tab. Prefer `AUTO_ROLLBACK=propose`
  for flows controlling physical hardware.
- **Audit trail:** every call appends a JSONL record (caller, tier, tool, SHA-256 args
  hash, outcome). `deploy` and `admin` writes record an `intent` entry first and refuse
  to proceed if the audit log is unwritable.
- **Supported Node-RED versions:** CI runs the integration suite against Node-RED 4.1
  and 5.
- **Optional integrations:** `trace_message` requires installing the optional read-only
  runtime hook probe from [`plugin/`](plugin); `get_logs` requires a Loki endpoint.
- **Single-replica design:** drafts, deploy state, audit logs and git snapshots are
  stored on local disk (`DATA_DIR`), so run one replica with a persistent volume.
- **Git SHA-256 repository format:** this repository uses Git's SHA-256 object format.
  Recent Git (2.42+) handles it transparently; older tooling may not.

## Contributing & development

See [`CONTRIBUTING.md`](CONTRIBUTING.md), [`SECURITY.md`](SECURITY.md), and
[`AGENTS.md`](AGENTS.md).

```sh
npm ci
npm run typecheck
npm run lint
npm test          # unit tests only, zero Docker
npm run build
```

## License

[Apache-2.0](LICENSE). Not affiliated with the Node-RED project or the OpenJS Foundation.
