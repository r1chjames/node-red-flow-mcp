# node-red-flow-mcp

An MCP sidecar for LLM-driven Node-RED flow authoring and administration. It turns a
plain-English flow requirement into a validated, auto-laid-out, diffable and reversible
change instead of a hand edit of `/data/flows.json`.

The MCP shell is in place: per-client bearer tokens mapped to `read`/`stage`/`deploy`/
`admin` tiers, a shared tool tier registry with `ERR_TIER_FORBIDDEN` refusals, an
append-only JSONL audit log, and read-tier prompts. Node-RED tool modules land in later
milestones.

- [`SPEC.md`](SPEC.md) — v1 design: six-stage authoring loop, tool tables with tiers,
  safety invariants, error taxonomy and `$ref` draft model.
- [`AGENTS.md`](AGENTS.md) — how to work in this repository, including the hot-file
  list and the no-Docker-in-the-dev-pod rule.

## Configuration

| Variable                | Default                            | Purpose                                                                                                                   |
| ----------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `MCP_TRANSPORT`         | `http`                             | `http`, `stdio`, `both` or `none`. `none` and unknown values refuse to start. `--stdio` overrides it to `stdio`.          |
| `MCP_CLIENTS_FILE`      | required for HTTP                  | JSON file of bearer tokens and tiers. Startup fails fast when it is missing, unreadable or invalid.                       |
| `AUDIT_LOG_PATH`        | `audit.jsonl`                      | Append-only JSONL audit log; arguments are stored only as a SHA-256 hash.                                                 |
| `AUDIT_LOG_MAX_BYTES`   | `5242880`                          | Rotates the audit log to numbered `.1`, `.2`, … before a record would exceed this size (up to 5 kept generations).        |
| `PORT`                  | `3000`                             | HTTP listen port for `/mcp` and `/healthz`.                                                                               |
| `NODERED_URL`           | `http://127.0.0.1:1880`            | Admin API v2 base URL of the Node-RED instance the sidecar inspects.                                                      |
| `NODERED_TOKEN`         | required for tools                 | Node-RED admin token, held only by the sidecar. Tool calls return a clear `isError` result when it is unset.              |
| `LOKI_URL`              | unset                              | Loki base URL for `get_logs` (`/loki/api/v1/query_range`). Unset keeps the tool registered and returns a clear `isError`. |
| `LOKI_TOKEN`            | unset                              | Optional bearer token sent to Loki as `Authorization: Bearer`; never logged or echoed in errors.                          |
| `LOKI_NAMESPACE`        | unset                              | Optional LogQL selector label `namespace` for `get_logs`; escaped as a quoted string.                                     |
| `LOKI_APP`              | `node-red`                         | LogQL selector label `app` for `get_logs`; escaped as a quoted string.                                                    |
| `NODERED_DRAFT_DIR`     | `$TMPDIR/node-red-flow-mcp/drafts` | Directory for persisted staged drafts (JSON, 0600 perms); default sits outside the repo.                                  |
| `NODERED_DRAFT_TTL_MIN` | `60`                               | Draft TTL in minutes before `ERR_DRAFT_EXPIRED`; expired drafts are swept on access and on a background timer.            |

A minimal `clients.json` (keep it out of git and mount it into the sidecar):

```json
[
  { "token": "replace-me-read-token", "client": "explorer", "tier": "read" },
  { "token": "replace-me-stage-token", "client": "author", "tier": "stage" }
]
```

Tokens must be unique and non-empty; tiers must be one of `read`, `stage`, `deploy`,
`admin`. Tokenless stdio is `read`.

## Deployment

The Kubernetes sidecar deployment runbook (secrets, NetworkPolicy, client token tiers,
Tailscale access, verification and rollback) is in [`docs/deploy.md`](docs/deploy.md);
the standalone reference chart is in [`deploy/`](deploy).

## Quickstart

```sh
npm ci
npm run typecheck
npm run lint
npm test          # unit tests only, zero Docker
npm run build
MCP_CLIENTS_FILE=./clients.json npm start   # Streamable HTTP on :3000 (/mcp, /healthz)
npm run start:stdio
```

## CI

- `.github/workflows/ci.yml` — typecheck, lint, unit tests and Helm chart lint/snapshot on
  every PR.
- `.github/workflows/image.yml` — multi-arch (`linux/amd64`, `linux/arm64`) image to
  `ghcr.io/r1chjames/node-red-flow-mcp` on `main` and `v*` tags.
- Real Node-RED container integration tests are CI-only and tracked in #14.

## License

[Apache-2.0](LICENSE). Not affiliated with the Node-RED project or the OpenJS Foundation.
