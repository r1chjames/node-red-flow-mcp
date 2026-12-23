# Nightly Hermes flow-hygiene pass

Hermes can run a read-only hygiene scan over the live Node-RED flows every night and post a
ranked findings list for a human to act on. It ships as the MCP prompt `flow_hygiene` plus
this recipe — there is no new mutating tool.

## What the scan reports

The prompt keeps to read tools and one unpatched scan draft:

- `list_flows` — disabled tabs and node counts.
- `get_flow` (`format="outline"`) — disabled or unreachable nodes, dead wires, tabs with hardware nodes but no `catch` node, duplicate `mqtt in` subscriptions.
- `draft_begin` -> `draft_validate` -> `draft_discard` — validator warnings on a scan draft with no patch. These tools need a `stage`-tier token; a `read` token still gets the inspection, debug and status findings.
- `get_debug` and `get_status` — recent `node.error()` / `node.warn()` entries and failing node status badges.

It never calls `draft_patch`, `trigger_inject` or `draft_deploy`. The reply is one ranked findings list (most severe first) naming the tab, node, evidence and smallest fix, or `no findings`.

## 1. Give Hermes a token

Add a client entry to `node-red-mcp-clients` (see [deploy.md](deploy.md)) and roll the pod. Use tier `stage` so the scan draft can reach `draft_validate`.

## 2. Register the sidecar as an MCP server in Hermes

```json
{
  "mcpServers": {
    "node-red-flow-mcp": {
      "type": "http",
      "url": "http://node-red-mcp.smart-home.svc.cluster.local:3000/mcp",
      "headers": { "Authorization": "Bearer ${NODE_RED_MCP_TOKEN}" }
    }
  }
}
```

The sidecar Service is cluster-internal only; never expose port 3000 through Traefik.

## 3. Schedule the nightly run

In Hermes, add a schedule (Europe/London, nightly after household use) that fetches the MCP prompt `flow_hygiene` from the `node-red-flow-mcp` server and posts the ranked findings to the owner (Slack DM or notification). Keep the schedule prompt to the single job: run `flow_hygiene`, post its findings, never patch or deploy flows. For example:

> Run the node-red-flow-mcp prompt `flow_hygiene` and post the ranked findings in Slack. Read-only: do not patch or deploy.

Trigger it once by hand to confirm Hermes reaches `/mcp` and the report arrives, then record that first run as a comment on issue #33.
