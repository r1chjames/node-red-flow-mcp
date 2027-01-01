# Contributing

Bug reports and pull requests are welcome. For anything larger than a small fix, please
open an issue first so we can agree the approach.

Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Set up

You need Node.js 22 or later and Git 2.42 or later. This repository uses Git's SHA-256
object format, which older Git versions and some Git tools cannot clone.

```sh
git clone https://github.com/r1chjames/node-red-flow-mcp.git
cd node-red-flow-mcp
npm ci
```

## Before you open a pull request

```sh
npm run typecheck
npm run lint        # `npm run format` fixes formatting
npm test            # no Docker or Node-RED needed
npm run build
```

Tests against a real Node-RED run in GitHub Actions on every pull request.

- Read [SPEC.md](SPEC.md) first. Its safety invariants are not negotiable: a change that
  breaks one will not be merged.
- Add a test for every behaviour change.
- Use a commit subject such as `fix(client): reject responses without rev`.
- Say in the pull request what changed, why, and what you ran.
- Never include real tokens, flow exports or hostnames from your own setup.

[AGENTS.md](AGENTS.md) holds the extra rules for AI coding agents working in this repository.

Contributions are licensed under [Apache-2.0](LICENSE), the same as the project.
