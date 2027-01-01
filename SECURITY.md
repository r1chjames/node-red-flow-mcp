# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through
[GitHub security advisories](https://github.com/r1chjames/node-red-flow-mcp/security/advisories/new).
Do not open a public issue. Include the version, how to reproduce it, and what an attacker
could do. This is a volunteer project, so there is no guaranteed response time.

Only the latest release gets security fixes.

## What this server can do

With a `deploy` or `admin` token, a client can change what Node-RED runs. Node-RED
`function` and `exec` nodes run code, so treat those tokens as shell access to the
Node-RED host.

- Give each client its own token and the lowest tier it needs. `read` is enough to explain flows.
- Clients never receive the Node-RED credentials; only this server holds them.
- Serve HTTP behind TLS, and never expose port 3000 to the internet without it.
- Flow text, debug output and logs reach the model. They can contain text written to
  manipulate it, so review a diff before you deploy it.
- Known credential fields are redacted from tool output. Secrets typed into ordinary fields
  or function code may not be recognised.
- Snapshots contain your complete flow configuration. Keep the snapshot repository private.
