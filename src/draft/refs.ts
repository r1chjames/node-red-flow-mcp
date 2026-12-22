import { createHash } from "node:crypto";
import { McpError } from "../errors.js";

export const REF_ALIAS_RE = /^\$[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
export const REF_ID_RE = /^[0-9a-f]{16}$/;

export function assertRefAlias(alias: string): void {
  if (!REF_ALIAS_RE.test(alias)) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `invalid $ref alias: ${alias}`, { ref: alias });
  }
}

export function refToId(draftId: string, alias: string): string {
  assertRefAlias(alias);
  return createHash("sha256").update(`${draftId}:${alias}`).digest("hex").slice(0, 16);
}

export function isRefAlias(value: string): boolean {
  return value.startsWith("$");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export class RefScope {
  private readonly draftId: string;
  private readonly refs: Record<string, string>;
  private readonly added: Record<string, string> = {};
  private readonly idToAlias = new Map<string, string>();

  constructor(draftId: string, existing: Record<string, string> = {}) {
    this.draftId = draftId;
    this.refs = { ...existing };
    for (const [alias, id] of Object.entries(existing)) {
      this.idToAlias.set(id, alias);
    }
  }

  define(alias: string): string {
    assertRefAlias(alias);
    if (Object.hasOwn(this.added, alias)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `duplicate alias: ${alias}`, { ref: alias });
    }
    const id = refToId(this.draftId, alias);
    const owner = this.idToAlias.get(id);
    if (owner !== undefined && owner !== alias) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `collision for alias: ${alias}`, {
        ref: alias,
        id,
        alias: owner,
      });
    }
    if (Object.hasOwn(this.refs, alias) && this.refs[alias] !== id) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `alias already bound: ${alias}`, {
        ref: alias,
        id,
      });
    }
    this.refs[alias] = id;
    this.added[alias] = id;
    this.idToAlias.set(id, alias);
    return id;
  }

  resolve(value: string): string {
    if (!isRefAlias(value)) return value;
    assertRefAlias(value);
    const id = this.refs[value];
    if (id === undefined) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `unresolved $ref: ${value}`, { ref: value });
    }
    return id;
  }

  resolveDeep<T>(value: T): T {
    if (typeof value === "string") {
      return (Object.hasOwn(this.refs, value) ? this.refs[value] : value) as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.resolveDeep(item)) as T;
    }
    if (isPlainObject(value)) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        out[key] = this.resolveDeep(item);
      }
      return out as T;
    }
    return value;
  }

  snapshot(): Record<string, string> {
    return { ...this.refs };
  }

  addedRefs(): Record<string, string> {
    return { ...this.added };
  }
}
