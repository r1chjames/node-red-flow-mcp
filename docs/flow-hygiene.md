# Scheduled flow-hygiene review

Any agent that can run on a schedule can review your live flows and post a ranked list of
findings for a person to act on. It uses the MCP prompt `flow_hygiene`; nothing is patched
or deployed.

## What the scan reports

The prompt keeps to read tools and one unpatched scan draft:

- `list_flows` — disabled tabs and node counts.
- `get_flow` (`format="outline"`) — disabled or unreachable nodes, dead wires, tabs with hardware nodes but no `catch` node, duplicate `mqtt in` subscriptions.
- `draft_begin` -> `draft_validate` -> `draft_discard` — validator warnings on a scan draft with no patch. These tools need a `stage`-tier token; a `read` token still gets the inspection, debug and status findings.
- `get_debug` and `get_status` — recent `node.error()` / `node.warn()` entries and failing node status badges.

It never calls `draft_patch`, `trigger_inject` or `draft_deploy`. The reply is one ranked findings list (most severe first) naming the tab, node, evidence and smallest fix, or `no findings`.

## Set it up

1. Add a client with the `stage` tier to your clients file, so the scan draft can reach `draft_validate`.
2. Register the server in your agent with that client's token.
3. Schedule a run with a prompt limited to the one job, for example:

   > Run the node-red-flow-mcp prompt `flow_hygiene` and send me the ranked findings. Read-only: do not patch or deploy.

Run it once by hand first to confirm the agent can reach `/mcp` and the report arrives.
