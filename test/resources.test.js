import { test } from "node:test";
import assert from "node:assert/strict";
import { runResourceBudget } from "../src/resources.js";

test("resource budget passes all eight capacity checks", () => {
  const budget = runResourceBudget();
  assert.equal(budget.checkCount, 8);
  assert.equal(budget.passedCount, 8);
  assert.equal(budget.ok, true);
  for (const check of budget.checks) {
    if (!check.passed) assert.fail(`${check.name}: ${check.detail}`);
  }
});

test("capacity evidence includes entry and byte limits", () => {
  const budget = runResourceBudget();
  const chaos = budget.checks.find((item) => item.name === "canonical_chaos_memory_within_all_real_caps");
  assert.ok(chaos);
  const memory = chaos.memory;
  assert.ok(memory.totalBytes > 0);
  assert.equal(memory.allWithinLimits, true);
  const required = ["attachments", "pendingSignals", "stopEvents", "threadGroups", "exitNotices"];
  for (const name of required) {
    const registry = memory.registries.find((item) => item.name === name);
    assert.ok(registry, `missing ${name}`);
    assert.ok(registry.maxEntries > 0 && registry.maxBytes > 0);
  }
});
