import { test } from "node:test";
import assert from "node:assert/strict";
import {
  groupKey, threadKey, mulberry32, percentile, summarizeSamples, round6,
} from "../src/identity.js";

test("identity keys encode tgid/tid and incarnation", () => {
  assert.equal(groupKey(1000, 1), "1000#1");
  assert.equal(groupKey(1000, 2), "1000#2");
  assert.equal(threadKey(1000, 1001, 1), "1000:1001#1");
  assert.notEqual(threadKey(1000, 1000, 1), threadKey(1000, 1000, 2));
});

test("mulberry32 is deterministic and seed-sensitive", () => {
  const a = mulberry32(42);
  const b = mulberry32(42);
  const c = mulberry32(43);
  const seqA = [a(), a(), a()];
  const seqB = [b(), b(), b()];
  const seqC = [c(), c(), c()];
  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, seqC);
  for (const value of seqA) assert.ok(value >= 0 && value < 1);
});

test("percentile and summary produce stable statistics", () => {
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
  assert.equal(percentile([1, 2, 3, 4], 0.99), 4);
  const summary = summarizeSamples([4, 1, 3, 2]);
  assert.equal(summary.count, 4);
  assert.equal(summary.min, 1);
  assert.equal(summary.max, 4);
  assert.equal(summary.p50, 2);
  assert.equal(round6(1.0000001), 1);
});
