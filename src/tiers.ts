export const TIERS = ["read", "stage", "deploy", "admin"] as const;
export type Tier = (typeof TIERS)[number];

export const ERR_TIER_FORBIDDEN = "ERR_TIER_FORBIDDEN";

const RANK: Record<Tier, number> = { read: 0, stage: 1, deploy: 2, admin: 3 };

export function tierAllows(caller: Tier, required: Tier): boolean {
  return RANK[caller] >= RANK[required];
}

export function isTier(value: unknown): value is Tier {
  return typeof value === "string" && (TIERS as readonly string[]).includes(value);
}

export class TierForbiddenError extends Error {
  readonly code = ERR_TIER_FORBIDDEN;
  readonly tool: string;
  readonly required: Tier | null;
  readonly callerTier: Tier;

  constructor(tool: string, callerTier: Tier, required: Tier | null) {
    const detail = required
      ? `tool "${tool}" requires tier "${required}", caller has "${callerTier}"`
      : `tool "${tool}" is not in the tier registry and is unreachable`;
    super(`${ERR_TIER_FORBIDDEN}: ${detail}`);
    this.name = "TierForbiddenError";
    this.tool = tool;
    this.required = required;
    this.callerTier = callerTier;
  }
}

export class ToolRegistry {
  private readonly tiers = new Map<string, Tier>();

  register(name: string, tier: Tier): void {
    if (this.tiers.has(name)) {
      throw new Error(`tool "${name}" is already registered`);
    }
    this.tiers.set(name, tier);
  }

  tierOf(name: string): Tier | undefined {
    return this.tiers.get(name);
  }

  require(name: string, callerTier: Tier): Tier {
    const required = this.tiers.get(name);
    if (!required) throw new TierForbiddenError(name, callerTier, null);
    if (!tierAllows(callerTier, required)) throw new TierForbiddenError(name, callerTier, required);
    return required;
  }

  list(): Array<{ name: string; tier: Tier }> {
    return [...this.tiers].map(([name, tier]) => ({ name, tier }));
  }
}
