# ADR 0009: Palette schema extraction

## Context

Node-RED exposes palette schemas only over HTTP `GET /nodes`. Sending `Accept: application/json` returns the module/type list, while any other Accept (we send `text/html`) returns editor HTML containing `RED.nodes.registerType(type, {...})` scripts plus `<script data-help-name="type">` help blocks (`getAllNodeConfigs` appends locale help). There is no `/data/node_modules` mount (#3).

Consumers are the tools `list_node_types` and `get_node_schema` (issue #9).

## Decision

Parse script blocks with acorn (a new explicit dependency) instead of regex. Use regex only as a fallback for script blocks acorn rejects, marked with a `shortcut:` comment (limit: reads type/category/numeric inputs-outputs/defaults key names only; upgrade when such constructs become common).

Schemas have the shape:

```ts
{
  type,
  module?,
  category?,
  defaults: { key: { value, type, required, config_type? } },
  credentials: [/* key names only */],
  inputs,
  outputs,
  help_summary?
}
```

Dynamic output counts (function, switch, delay, trigger — Node-RED's numeric `defaults.outputs` convention) are represented as `{ dynamic: true, min: N }` versus static `{ dynamic: false, count: N }`. Runtime-computed default values become `{ value: null, type: "expression" }`. Credentials carry key names, never values.

Cache in `src/palette/cache.ts`: TTL 5 minutes, injectable clock, single in-flight refresh, explicit `invalidate()` for a future `install_module`; failures are not cached. Tool registration lives in `src/tools/palette.ts`, wired from `registerAllTools` at the read tier.

## Consequences

- No filesystem dependency; works against a remote Node-RED.
- Acorn gives exact literal extraction (arrays/objects/required/config refs) at the cost of one dependency.
- The regex fallback is approximate for malformed scripts.
- Runtime-computed defaults and non-literal `registerType` expressions cannot be resolved statically.
- Help summary is the first paragraph of `data-help-name` (stripped of HTML), absent when a node ships no inline help block.
