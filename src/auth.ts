import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { isTier, type Tier } from "./tiers.js";

export interface ClientIdentity {
  client: string;
  tier: Tier;
}

export interface ClientRecord extends ClientIdentity {
  token: string;
}

interface StoredClient extends ClientIdentity {
  digest: Buffer;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export class ClientStore {
  private readonly clients: StoredClient[];

  constructor(records: ClientRecord[]) {
    const clients: StoredClient[] = [];
    const seen = new Map<string, number>();

    records.forEach((record, index) => {
      if (typeof record.token !== "string" || record.token.length === 0) {
        throw new Error(`clients[${index}].token must be a non-empty string`);
      }
      if (typeof record.client !== "string" || record.client.length === 0) {
        throw new Error(`clients[${index}].client must be a non-empty string`);
      }
      if (!isTier(record.tier)) {
        throw new Error(`clients[${index}].tier must be one of read, stage, deploy, admin`);
      }
      const digest = sha256(record.token);
      const key = digest.toString("hex");
      const duplicateOf = seen.get(key);
      if (duplicateOf !== undefined) {
        throw new Error(`clients[${index}].token duplicates clients[${duplicateOf}].token`);
      }
      seen.set(key, index);
      clients.push({ client: record.client, tier: record.tier, digest });
    });

    this.clients = clients;
  }

  static fromJson(raw: unknown): ClientStore {
    if (!Array.isArray(raw)) {
      throw new Error("clients must be a JSON array");
    }

    const records: ClientRecord[] = [];
    raw.forEach((entry, index) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new Error(`clients[${index}] must be an object`);
      }
      const obj = entry as Record<string, unknown>;
      if (typeof obj.token !== "string" || obj.token.length === 0) {
        throw new Error(`clients[${index}].token must be a non-empty string`);
      }
      if (typeof obj.client !== "string" || obj.client.length === 0) {
        throw new Error(`clients[${index}].client must be a non-empty string`);
      }
      if (!isTier(obj.tier)) {
        throw new Error(`clients[${index}].tier must be one of read, stage, deploy, admin`);
      }
      records.push({ token: obj.token, client: obj.client, tier: obj.tier });
    });

    return new ClientStore(records);
  }

  static loadFile(path: string): ClientStore {
    let contents: string;
    try {
      contents = readFileSync(path, "utf8");
    } catch (err) {
      throw new Error(`failed to read clients file "${path}"`, { cause: err });
    }

    let raw: unknown;
    try {
      raw = JSON.parse(contents);
    } catch (err) {
      throw new Error(`invalid JSON in clients file "${path}"`, { cause: err });
    }

    try {
      return ClientStore.fromJson(raw);
    } catch (err) {
      const detail = err instanceof Error ? err.message : "invalid records";
      throw new Error(`invalid clients file "${path}": ${detail}`, { cause: err });
    }
  }

  authorize(token: string | undefined): ClientIdentity | undefined {
    if (token === undefined) return undefined;
    const digest = sha256(token);
    let match: ClientIdentity | undefined;
    for (const record of this.clients) {
      if (timingSafeEqual(record.digest, digest) && match === undefined) {
        match = { client: record.client, tier: record.tier };
      }
    }
    return match;
  }

  authorizeRequest(req: IncomingMessage): ClientIdentity | undefined {
    const header = req.headers.authorization;
    if (typeof header !== "string") return undefined;
    const match = /^Bearer (\S+)$/i.exec(header);
    if (!match) return undefined;
    return this.authorize(match[1]);
  }
}
