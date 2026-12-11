import { test } from "node:test";
import assert from "node:assert/strict";
import { runDeterministicSlo, runEngineProbe } from "../src/performance.js";

test("deterministic paired SLO model stays inside task gates and is reproducible", () => {
  const first = runDeterministicSlo();
  const second = runDeterministicSlo();
  assert.equal(first.ok, true);
  assert.ok(first.ratios.throughputRatio >= 0.75, `throughput ratio ${first.ratios.throughputRatio}`);
  assert.ok(first.ratios.p99Ratio <= 1.15, `p99 ratio ${first.ratios.p99Ratio}`);
  assert.ok(first.treated.recoveryMs <= 2000);
  assert.deepEqual(first.ratios, second.ratios);
  assert.ok(first.baseline.throughputOpsPerSec > 0);
  assert.ok(first.treated.throughputOpsPerSec > 0);
});

test("quick SLO run also passes gates", () => {
  const slo = runDeterministicSlo({ quick: true });
  assert.equal(slo.gates.throughput, true);
  assert.equal(slo.gates.p99, true);
  assert.equal(slo.gates.recovery, true);
});

test("real engine probe has no failures and fast restart", () => {
  const probe = runEngineProbe({ quick: true });
  assert.equal(probe.ok, true);
  assert.equal(probe.aggregate.totalFailures, 0);
  assert.ok(probe.aggregate.maxSwitchDurationMs <= 2000);
  assert.equal(probe.gates.invariants, true);
  assert.ok(probe.aggregate.throughputOpsPerSec > 1000);
});
