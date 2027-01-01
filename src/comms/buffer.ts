export const COMMS_CATEGORIES = ["debug", "status", "notification", "other"] as const;
export type CommsCategory = (typeof COMMS_CATEGORIES)[number];

export const DEFAULT_MAX_ENTRIES_PER_CATEGORY = 500;
export const DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024;

export function categoryForTopic(topic: string): CommsCategory {
  for (const category of ["debug", "status", "notification"] as const) {
    if (topic === category || topic.startsWith(`${category}/`)) return category;
  }
  return "other";
}

export interface CommsRingBufferOptions {
  maxEntriesPerCategory?: number;
  maxTotalBytes?: number;
}

export interface CommsEvent {
  category: CommsCategory;
  topic: string;
  timestamp: number;
  data: Record<string, unknown>;
  bytes: number;
}

export interface CategoryStats {
  entries: number;
  dropped: number;
  bytes: number;
}

export interface CommsBufferStats {
  entries: number;
  dropped: number;
  bytes: number;
  maxTotalBytes: number;
  maxEntriesPerCategory: number;
  categories: Record<CommsCategory, CategoryStats>;
}

interface StoredEvent extends CommsEvent {
  seq: number;
}

function stringifyForSize(data: unknown): string {
  try {
    return JSON.stringify(data) ?? "";
  } catch {
    const seen = new WeakSet<object>();
    try {
      return (
        JSON.stringify(data, (_key, value: unknown) => {
          if (value !== null && typeof value === "object") {
            if (seen.has(value)) return "[Circular]";
            seen.add(value);
          }
          return value;
        }) ?? ""
      );
    } catch {
      return String(data);
    }
  }
}

function measureBytes(topic: string, data: Record<string, unknown>): number {
  return Buffer.byteLength(topic, "utf8") + Buffer.byteLength(stringifyForSize(data), "utf8");
}

function cloneValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value === null || typeof value !== "object") return value;
  const existing = seen.get(value);
  if (existing !== undefined) return existing;
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(cloneValue(item, seen));
    return copy;
  }
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    copy[key] = cloneValue(entry, seen);
  }
  return copy;
}

function cloneData(data: Record<string, unknown>): Record<string, unknown> {
  return cloneValue(data, new WeakMap<object, unknown>()) as Record<string, unknown>;
}

/** Node-RED puts the node id of a status event only in its topic. */
export function statusNodeId(topic: string): string {
  return topic.slice("status/".length);
}

export class CommsRingBuffer {
  private readonly maxEntriesPerCategory: number;
  private readonly maxTotalBytes: number;
  private readonly events: StoredEvent[] = [];
  private readonly dropped: Record<CommsCategory, number> = {
    debug: 0,
    status: 0,
    notification: 0,
    other: 0,
  };
  private totalBytes = 0;
  private seq = 0;
  /** Current status per node, kept apart from the ring so busy nodes cannot evict quiet ones. */
  private statuses = new Map<string, CommsEvent>();
  /** Statuses from before a reconnect; set while Node-RED is replaying the current ones. */
  private previousStatuses?: Map<string, CommsEvent>;

  constructor(options: CommsRingBufferOptions = {}) {
    const maxEntriesPerCategory = options.maxEntriesPerCategory ?? DEFAULT_MAX_ENTRIES_PER_CATEGORY;
    const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    if (!Number.isInteger(maxEntriesPerCategory) || maxEntriesPerCategory <= 0) {
      throw new Error("maxEntriesPerCategory must be a positive integer");
    }
    if (!Number.isInteger(maxTotalBytes) || maxTotalBytes <= 0) {
      throw new Error("maxTotalBytes must be a positive integer");
    }
    this.maxEntriesPerCategory = maxEntriesPerCategory;
    this.maxTotalBytes = maxTotalBytes;
  }

  push(category: CommsCategory, topic: string, data: Record<string, unknown>, timestamp = Date.now()): void {
    const bytes = measureBytes(topic, data);
    if (category === "status" && this.recordStatus({ category, topic, timestamp, data, bytes })) return;
    if (bytes > this.maxTotalBytes) {
      this.dropped[category]++;
      return;
    }
    this.events.push({ category, topic, timestamp, data, bytes, seq: ++this.seq });
    this.totalBytes += bytes;

    let count = this.events.reduce((n, e) => (e.category === category ? n + 1 : n), 0);
    while (count > this.maxEntriesPerCategory) {
      const index = this.events.findIndex((e) => e.category === category);
      this.removeAt(index);
      this.dropped[category]++;
      count--;
    }

    while (this.totalBytes > this.maxTotalBytes) {
      let oldest = 0;
      for (let i = 1; i < this.events.length; i++) {
        if (this.events[i].seq < this.events[oldest].seq) oldest = i;
      }
      this.dropped[this.events[oldest].category]++;
      this.removeAt(oldest);
    }
  }

  /** Returns true when the event only repeats a status already known before a reconnect. */
  private recordStatus(event: CommsEvent): boolean {
    const id = statusNodeId(event.topic);
    const known = this.previousStatuses?.get(id);
    const repeated = known !== undefined && JSON.stringify(known.data) === JSON.stringify(event.data);
    // Node-RED clears a status by sending an empty one.
    if (Object.keys(event.data).length === 0) this.statuses.delete(id);
    else this.statuses.set(id, repeated ? known : event);
    return repeated;
  }

  /** Call before subscribing: Node-RED answers with every status it currently holds. */
  beginStatusReplay(): void {
    this.previousStatuses = new Map([...(this.previousStatuses ?? []), ...this.statuses]);
    this.statuses = new Map();
  }

  endStatusReplay(): void {
    this.previousStatuses = undefined;
  }

  /** The current status event of each node, sorted by node id. */
  currentStatuses(): CommsEvent[] {
    return [...this.statuses.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, event]) => ({ ...event, data: cloneData(event.data) }));
  }

  private removeAt(index: number): void {
    const [removed] = this.events.splice(index, 1);
    this.totalBytes -= removed.bytes;
  }

  private cloneEvent({ category, topic, timestamp, data, bytes }: StoredEvent): CommsEvent {
    return { category, topic, timestamp, data: cloneData(data), bytes };
  }

  snapshot(category?: CommsCategory): CommsEvent[] {
    return this.events
      .filter((e) => category === undefined || e.category === category)
      .sort((a, b) => a.seq - b.seq)
      .map((e) => this.cloneEvent(e));
  }

  /** Monotonic cursor for snapshotSince: events pushed afterwards carry a higher seq. */
  nextSeq(): number {
    return this.seq;
  }

  /** Events with internal seq greater than the cursor, in push order, deep-cloned like snapshot(). */
  snapshotSince(seq: number): CommsEvent[] {
    return this.events
      .filter((e) => e.seq > seq)
      .sort((a, b) => a.seq - b.seq)
      .map((e) => this.cloneEvent(e));
  }

  stats(): CommsBufferStats {
    const categories = {} as Record<CommsCategory, CategoryStats>;
    for (const category of COMMS_CATEGORIES) {
      const entries = this.events.filter((e) => e.category === category);
      categories[category] = {
        entries: entries.length,
        dropped: this.dropped[category],
        bytes: entries.reduce((sum, e) => sum + e.bytes, 0),
      };
    }
    return {
      entries: this.events.length,
      dropped: COMMS_CATEGORIES.reduce((sum, c) => sum + this.dropped[c], 0),
      bytes: this.totalBytes,
      maxTotalBytes: this.maxTotalBytes,
      maxEntriesPerCategory: this.maxEntriesPerCategory,
      categories,
    };
  }

  clear(): void {
    this.events.length = 0;
    this.totalBytes = 0;
    this.statuses.clear();
    // Keep seq monotonic so cursors captured before clear() still see post-clear events.
    for (const category of COMMS_CATEGORIES) this.dropped[category] = 0;
  }
}
