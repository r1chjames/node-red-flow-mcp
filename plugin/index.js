/* global module, require */

// Node-RED loads plugins as CommonJS; plugin/package.json has no "type": "module".
// eslint-disable-next-line @typescript-eslint/no-require-imports
const crypto = require("node:crypto");

const MAX_EVENTS = 500;
const SUMMARY_LIMIT = 120;
const HOOKS = ["onSend", "preDeliver", "onComplete"];

function aliasMsgId(msg) {
  const raw = msg && typeof msg._msgid === "string" ? msg._msgid : "";
  if (!raw) return "unknown";
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
}

function summarize(msg, extra) {
  const parts = [];
  if (msg && typeof msg === "object") {
    parts.push(`keys=${Object.keys(msg).length}`);
    if ("payload" in msg) parts.push(`payload=${typeof msg.payload}`);
  } else {
    parts.push(`msg=${typeof msg}`);
  }
  if (extra) parts.push(extra);
  return parts.join(" ").slice(0, SUMMARY_LIMIT);
}

module.exports = function registerProbe(RED) {
  const events = [];

  function record(event) {
    if (events.length >= MAX_EVENTS) events.shift();
    events.push(event);
  }

  function recordSendEvent(type, event) {
    if (!event || typeof event !== "object") return;
    const source = event.source || {};
    const destination = event.destination || {};
    record({
      type,
      msgid: aliasMsgId(event.msg),
      from: typeof source.id === "string" ? source.id : null,
      to: typeof destination.id === "string" ? destination.id : null,
      port: Number.isInteger(source.port) ? source.port : null,
      ts: Date.now(),
      summary: summarize(event.msg, `clone=${event.cloneMessage === true}`),
    });
  }

  function handleSend(sendEvents) {
    try {
      if (!Array.isArray(sendEvents)) return;
      for (const event of sendEvents) recordSendEvent("send", event);
    } catch {
      // Probe must never affect message delivery.
    }
  }

  function handleDeliver(event) {
    try {
      recordSendEvent("deliver", event);
    } catch {
      // Probe must never affect message delivery.
    }
  }

  function handleComplete(event) {
    try {
      const node = event && event.node ? event.node : {};
      record({
        type: "complete",
        msgid: aliasMsgId(event && event.msg),
        from: typeof node.id === "string" ? node.id : null,
        to: null,
        port: null,
        ts: Date.now(),
        summary: summarize(event && event.msg, `error=${Boolean(event && event.error)}`),
      });
    } catch {
      // Probe must never affect message delivery.
    }
  }

  RED.hooks.add("onSend.mcp-probe", handleSend);
  RED.hooks.add("preDeliver.mcp-probe", handleDeliver);
  RED.hooks.add("onComplete.mcp-probe", handleComplete);

  const readGuard = RED.auth.needsPermission("nodes.read");

  RED.httpAdmin.get("/mcp-probe/events", readGuard, function (req, res) {
    const query = req.query || {};
    let limit = Number.parseInt(String(query.limit ?? ""), 10);
    if (!Number.isFinite(limit) || limit <= 0) limit = events.length;
    limit = Math.min(limit, MAX_EVENTS);
    let matching = events;
    if (typeof query.msg_id === "string" && query.msg_id.length > 0) {
      const alias = aliasMsgId({ _msgid: query.msg_id });
      matching = matching.filter((event) => event.msgid === alias);
    }
    if (typeof query.node_id === "string" && query.node_id.length > 0) {
      const nodeId = query.node_id;
      matching = matching.filter((event) => event.from === nodeId || event.to === nodeId);
    }
    const selected = matching.slice(-limit);
    res.status(200).json({ events: selected, count: selected.length, capacity: MAX_EVENTS });
  });

  RED.httpAdmin.get("/mcp-probe/health", readGuard, function (_req, res) {
    res.status(200).json({ status: "ok", events: events.length, capacity: MAX_EVENTS, hooks: HOOKS });
  });
};
