import { test } from "node:test";
import assert from "node:assert/strict";
import { BoundedMap, BoundedRing, byteLength } from "../src/bounded.js";
import { ResourceCapacityError } from "../src/errors.js";

test("BoundedMap enforces entry count with typed capacity error", () => {
  const store = new BoundedMap({ name: "t", maxEntries: 2, maxBytes: 1_000_000 });
  store.set("a", { v: 1 });
  store.set("b", { v: 2 });
  assert.equal(store.size, 2);
  assert.throws(() => store.set("c", { v: 3 }), ResourceCapacityError);
  assert.equal(store.rejectedCount, 1);
  assert.equal(store.size, 2);
});

test("BoundedMap enforces UTF-8 byte cap and accounts updates", () => {
  const store = new BoundedMap({ name: "t", maxEntries: 100, maxBytes: 80 });
  store.set("k", "x");
  const afterFirst = store.bytes;
  assert.ok(afterFirst > 0);
  assert.throws(() => store.set("big", "y".repeat(200)), ResourceCapacityError);
  assert.equal(store.bytes, afterFirst);
  store.set("k", "z");
  assert.equal(store.size, 1);
  assert.ok(store.snapshot().withinByteLimit);
});

test("BoundedMap LRU evicts oldest entries", () => {
  const store = new BoundedMap({ name: "t", maxEntries: 2, maxBytes: 1_000_000, eviction: "lru" });
  store.set("a", 1);
  store.set("b", 2);
  store.set("c", 3);
  assert.deepEqual(store.keys(), ["b", "c"]);
  assert.equal(store.evictedCount, 1);
  store.touch("b");
  store.set("d", 4);
  assert.deepEqual(store.keys(), ["b", "d"]);
});

test("BoundedRing is circular, bounds size and evicts oldest", () => {
  const ring = new BoundedRing({ name: "t", maxEntries: 3, maxBytes: 1_000_000 });
  for (let i = 0; i < 6; i += 1) ring.push(`k${i}`, { i });
  assert.equal(ring.size, 3);
  assert.equal(ring.evictedCount, 3);
  assert.deepEqual(ring.toArray().map((item) => item.i), [3, 4, 5]);
  assert.deepEqual(ring.drain().map((item) => item.i), [3, 4, 5]);
  assert.equal(ring.size, 0);
});

test("byteLength understands Map/Set domain objects", () => {
  assert.equal(byteLength("héllo"), Buffer.byteLength("héllo", "utf8"));
  assert.ok(byteLength({ a: new Map([["x", 1]]) }) > 0);
  assert.ok(byteLength(new Set([1, 2])) > 0);
});
