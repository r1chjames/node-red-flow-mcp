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

Bundled modules (for example `node-red-contrib-home-assistant-websocket`) pass a variable: `var a = {…}, b = a; registerType("t", b)`. The extractor follows such a chain only when each name occurs exactly twice in the script, as its one declaration and the use being followed, and nothing the schema reports is computed, spread or passed by reference (default values excepted; those become `expression`). Anything else leaves the type out, so callers get `ERR_UNKNOWN_NODE_TYPE` rather than a guessed schema.

Defaults written as `RED.settings.get("key", …)` are resolved from `GET /settings`, where Node-RED exports each module's settings. Home Assistant nodes keep their schema `version` there, and a node deployed without it is migrated as a legacy one and loses fields such as `entityId`. Only numbers and booleans are copied, and never from a setting whose name `get_settings` would redact. If `GET /settings` fails, the palette still loads without them and is refreshed after 10 seconds. In a definition passed by variable, any default the extractor cannot determine is marked `unresolved`, and `add_node` refuses to omit that field. Inline definitions keep their earlier behaviour.

Rejected: listing the unsafe patterns (mutation, aliasing, `eval`, patched globals) and resolving everything else. Each review found another escape. It also defended against the wrong thing: palette scripts are only parsed, never run, and they come from modules that already run inside Node-RED with full privileges. The goal is accuracy, not containing a hostile module.

Cache in `src/palette/cache.ts`: TTL 5 minutes, injectable clock, single in-flight refresh, explicit `invalidate()` for module installs and removals; one cache per process (`getSharedPaletteCache`), because the HTTP transport registers the tools again for every request; failures are not cached. Extraction takes seconds of CPU on a real palette, so it runs in a worker thread (`src/palette/extract-in-worker.ts`, #115) with a 60-second timeout; on the main thread it stopped `/healthz` from answering. Under vitest, which runs the TypeScript sources, it runs inline because a worker needs compiled JavaScript. Tool registration lives in `src/tools/palette.ts`, wired from `registerAllTools` at the read tier.

## Consequences

- No filesystem dependency; works against a remote Node-RED.
- Acorn gives exact literal extraction (arrays/objects/required/config refs) at the cost of one dependency.
- The regex fallback is approximate for malformed scripts.
- Runtime-computed defaults and `registerType` definitions outside the rule above cannot be resolved statically.
- Changes made at runtime by another script, through a global, or through `eval` are not seen. This applies to inline definitions too.
- Help summary is the first paragraph of `data-help-name` (stripped of HTML), absent when a node ships no inline help block.
