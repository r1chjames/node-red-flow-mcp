# node-red-flow-mcp-probe

Optional read-only Node-RED plugin that records hop-by-hop message events through
`RED.hooks` (`onSend`, `preDeliver`, `onComplete`) and exposes them over HTTP GET
routes under `/mcp-probe/`. It never mutates messages or flow state.

## Install

Install the npm package into the Node-RED user directory (once published):

```sh
cd ~/.node-red
npm install node-red-flow-mcp-probe
```

For a local build, copy this directory into `node_modules` instead:

```sh
mkdir -p ~/.node-red/node_modules/node-red-flow-mcp-probe
cp -R plugin/. ~/.node-red/node_modules/node-red-flow-mcp-probe/
```

Restart Node-RED. The package manifest (`plugin/package.json`) registers the
`mcp-probe` plugin with `index.js`; there are no runtime dependencies.

## Routes

Both routes require the `nodes.read` permission via `RED.auth.needsPermission`.

- `GET /mcp-probe/events` — recent events in chronological order as
  `{ events, count, capacity }`. Each event is
  `{ type, msgid, from, to, port, ts, summary }`. `type` is `send`, `deliver` or
  `complete`; `msgid` is a 12-character SHA-256 alias of `msg._msgid`.
  Optional query params: `limit` (most recent N), `msg_id` (raw message ID,
  hashed before matching), `node_id` (matches `from` or `to`).
- `GET /mcp-probe/health` — `{ status: "ok", events, capacity, hooks }`.

The ring buffer holds at most 500 events and drops the oldest. Only bounded
summaries (`payload` type and key count, never payload, topic, credentials or
message body) are stored.
