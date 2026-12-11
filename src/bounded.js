import { ResourceCapacityError } from "./errors.js";

const BOOKKEEPING_OVERHEAD_BYTES = 32;

// Stable JSON serialization that understands Map/Set (used by domain objects).
export function stableSerialize(value) {
  return JSON.stringify(value, (key, candidate) => {
    if (candidate instanceof Map) return Object.fromEntries(candidate);
    if (candidate instanceof Set) return [...candidate];
    return candidate;
  });
}

export function byteLength(value) {
  if (value === undefined) return 0;
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  return Buffer.byteLength(stableSerialize(value), "utf8");
}

function capacityError(registry, { currentEntries, currentBytes, requestedBytes, maxEntries, maxBytes }) {
  return new ResourceCapacityError(registry, {
    currentEntries,
    currentBytes,
    requestedBytes,
    maxEntries,
    maxBytes,
  });
}

// Keyed bounded registry with both entry-count and UTF-8 byte limits.
// eviction: "reject" (default, real backpressure) or "lru" (evict oldest).
export class BoundedMap {
  constructor(options = {}) {
    this.name = options.name ?? "bounded-map";
    this.maxEntries = options.maxEntries ?? Number.MAX_SAFE_INTEGER;
    this.maxBytes = options.maxBytes ?? Number.MAX_SAFE_INTEGER;
    this.eviction = options.eviction ?? "reject";
    this._map = new Map();
    this.bytes = 0;
    this.rejectedCount = 0;
    this.evictedCount = 0;
  }

  get size() {
    return this._map.size;
  }

  has(key) {
    return this._map.has(key);
  }

  get(key) {
    return this._map.get(key)?.value;
  }

  getEntry(key) {
    return this._map.get(key) ?? null;
  }

  keys() {
    return [...this._map.keys()];
  }

  values() {
    return [...this._map.values()].map((entry) => entry.value);
  }

  entries() {
    return [...this._map.entries()].map(([key, entry]) => [key, entry.value]);
  }

  _entryBytes(key, value) {
    return byteLength(key) + byteLength(value) + BOOKKEEPING_OVERHEAD_BYTES;
  }

  _evictOldest() {
    const oldestKey = this._map.keys().next().value;
    const entry = this._map.get(oldestKey);
    this._map.delete(oldestKey);
    this.bytes -= entry.bytes;
    this.evictedCount += 1;
    return oldestKey;
  }

  set(key, value, meta = {}) {
    const entryBytes = this._entryBytes(key, value);
    const existing = this._map.get(key);
    if (existing) {
      this.bytes -= existing.bytes;
      this._map.set(key, { value, bytes: entryBytes, ...meta });
      this.bytes += entryBytes;
      return { updated: true, evicted: 0 };
    }

    if (this.eviction === "lru") {
      let guard = 0;
      while (
        this._map.size > 0 &&
        (this._map.size >= this.maxEntries || this.bytes + entryBytes > this.maxBytes) &&
        guard < this.maxEntries + 1
      ) {
        this._evictOldest();
        guard += 1;
      }
    }

    if (this._map.size >= this.maxEntries || this.bytes + entryBytes > this.maxBytes) {
      this.rejectedCount += 1;
      throw capacityError(this.name, {
        currentEntries: this._map.size,
        currentBytes: this.bytes,
        requestedBytes: entryBytes,
        maxEntries: this.maxEntries,
        maxBytes: this.maxBytes,
      });
    }

    this._map.set(key, { value, bytes: entryBytes, at: meta.at ?? null });
    this.bytes += entryBytes;
    return { updated: false, evicted: 0 };
  }

  // LRU touch for read-through caches (dedup ledger).
  touch(key) {
    const entry = this._map.get(key);
    if (!entry) return false;
    this._map.delete(key);
    this._map.set(key, entry);
    return true;
  }

  delete(key) {
    const entry = this._map.get(key);
    if (!entry) return false;
    this._map.delete(key);
    this.bytes -= entry.bytes;
    return true;
  }

  clear() {
    this._map.clear();
    this.bytes = 0;
  }

  snapshot() {
    return {
      name: this.name,
      kind: "map",
      entries: this._map.size,
      maxEntries: this.maxEntries,
      bytes: this.bytes,
      maxBytes: this.maxBytes,
      rejected: this.rejectedCount,
      evicted: this.evictedCount,
      withinEntryLimit: this._map.size <= this.maxEntries,
      withinByteLimit: this.bytes <= this.maxBytes,
    };
  }
}

// Fixed-capacity circular ring for event streams. Oldest entries are evicted.
export class BoundedRing {
  constructor(options = {}) {
    this.name = options.name ?? "bounded-ring";
    this.maxEntries = options.maxEntries ?? Number.MAX_SAFE_INTEGER;
    this.maxBytes = options.maxBytes ?? Number.MAX_SAFE_INTEGER;
    this._slots = new Array(Math.max(1, this.maxEntries));
    this._oldest = 0;
    this._count = 0;
    this.bytes = 0;
    this.pushedCount = 0;
    this.evictedCount = 0;
    this.rejectedCount = 0;
  }

  get size() {
    return this._count;
  }

  _slotIndex(offset) {
    return (this._oldest + offset) % this._slots.length;
  }

  _evictOldest() {
    const entry = this._slots[this._oldest];
    if (!entry) return;
    this.bytes -= entry.bytes;
    this._slots[this._oldest] = undefined;
    this._oldest = (this._oldest + 1) % this._slots.length;
    this._count -= 1;
    this.evictedCount += 1;
  }

  push(key, value, meta = {}) {
    const entryBytes = byteLength(key) + byteLength(value) + BOOKKEEPING_OVERHEAD_BYTES;
    if (entryBytes > this.maxBytes) {
      this.rejectedCount += 1;
      throw capacityError(this.name, {
        currentEntries: this._count,
        currentBytes: this.bytes,
        requestedBytes: entryBytes,
        maxEntries: this.maxEntries,
        maxBytes: this.maxBytes,
      });
    }
    while (
      this._count > 0 &&
      (this._count >= this.maxEntries || this.bytes + entryBytes > this.maxBytes)
    ) {
      this._evictOldest();
    }
    const index = (this._oldest + this._count) % this._slots.length;
    this._slots[index] = { key, value, bytes: entryBytes, at: meta.at ?? null };
    this.bytes += entryBytes;
    this._count += 1;
    this.pushedCount += 1;
    return entryBytes;
  }

  toArray() {
    const out = [];
    for (let offset = 0; offset < this._count; offset += 1) {
      out.push(this._slots[this._slotIndex(offset)].value);
    }
    return out;
  }

  entries() {
    const out = [];
    for (let offset = 0; offset < this._count; offset += 1) {
      const slot = this._slots[this._slotIndex(offset)];
      out.push([slot.key, slot.value]);
    }
    return out;
  }

  drain() {
    const all = this.toArray();
    this.clear();
    return all;
  }

  clear() {
    this._slots = new Array(this._slots.length);
    this._oldest = 0;
    this._count = 0;
    this.bytes = 0;
  }

  snapshot() {
    return {
      name: this.name,
      kind: "ring",
      entries: this._count,
      maxEntries: this.maxEntries,
      bytes: this.bytes,
      maxBytes: this.maxBytes,
      rejected: this.rejectedCount,
      evicted: this.evictedCount,
      pushed: this.pushedCount,
      withinEntryLimit: this._count <= this.maxEntries,
      withinByteLimit: this.bytes <= this.maxBytes,
    };
  }
}

export function ledgerSnapshot(stores) {
  const registries = stores.map((store) => store.snapshot());
  return {
    totalEntries: registries.reduce((sum, item) => sum + item.entries, 0),
    totalBytes: registries.reduce((sum, item) => sum + item.bytes, 0),
    registries,
    allWithinLimits: registries.every((item) => item.withinEntryLimit && item.withinByteLimit),
  };
}
