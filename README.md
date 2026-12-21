# node-red-flow-mcp

An MCP sidecar for LLM-driven Node-RED flow authoring and administration. It turns a
plain-English flow requirement into a validated, auto-laid-out, diffable and reversible
change instead of a hand edit of `/data/flows.json`.

This repository is at the bootstrap stage: the TypeScript skeleton, `/mcp` + `/healthz`
stub and stdio entry exist, with no tools registered yet.

- [`SPEC.md`](SPEC.md) — v1 design: six-stage authoring loop, tool tables with tiers,
  safety invariants, error taxonomy and `$ref` draft model.
- [`AGENTS.md`](AGENTS.md) — how to work in this repository, including the hot-file
  list and the no-Docker-in-the-dev-pod rule.

## Quickstart

```sh
npm ci
npm run typecheck
npm run lint
npm test          # unit tests only, zero Docker
npm run build
npm start         # Streamable HTTP on :3000 (/mcp, /healthz)
npm run start:stdio
```

## CI

- `.github/workflows/ci.yml` — typecheck, lint and unit tests on every PR.
- `.github/workflows/image.yml` — multi-arch (`linux/amd64`, `linux/arm64`) image to
  `ghcr.io/r1chjames/node-red-flow-mcp` on `main` and `v*` tags.
- Real Node-RED container integration tests are CI-only and tracked in #14.
