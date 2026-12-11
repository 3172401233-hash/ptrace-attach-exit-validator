import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCanonicalCampaign, canonicalSpec } from "../src/scenario.js";
import { runScenarioFile } from "../src/loader.js";
import { buildAcceptanceReport } from "../src/acceptance.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("canonical campaign passes every named check", () => {
  const campaign = runCanonicalCampaign();
  assert.equal(campaign.ok, true);
  assert.equal(campaign.passedCount, campaign.checkCount);
  assert.ok(campaign.checkCount >= 60, `expected rich campaign, got ${campaign.checkCount}`);
  for (const check of campaign.checks) {
    if (!check.passed) assert.fail(`check failed: ${check.name} :: ${check.detail}`);
  }
});

test("every core safety assertion is present and passed", () => {
  const campaign = runCanonicalCampaign({ quick: true });
  const names = new Set(campaign.checks.map((item) => item.name));
  const required = [
    "late_resume_stale_incarnation_rejected_by_identity",
    "pid_only_late_resume_blocked_by_generation_fence",
    "duplicate_attach_same_request_is_replayed",
    "duplicate_web_group_stop_is_deduped",
    "duplicate_web_group_exit_is_deduped",
    "client_alpha_receives_exit_code_77_once",
    "client_beta_receives_exit_code_42_once",
    "new_generation_takes_over_web_group_fully",
    "adhoc_group_explicitly_abandoned",
    "no_thread_left_permanently_stopped",
    "no_unreaped_threads_or_groups",
    "cache_process_never_attached",
    "cache_traffic_reaches_150_after_all_chaos",
    "legacy_duplicate_exit_produces_two_codes",
    "slo_throughput_at_least_75_percent_and_p99_at_most_115_percent",
  ];
  for (const name of required) assert.ok(names.has(name), `missing check ${name}`);
});

test("legacy negative control reproduces every original symptom", () => {
  const campaign = runCanonicalCampaign({ quick: true });
  assert.equal(campaign.legacy.ok, true);
  for (const [symptom, reproduced] of Object.entries(campaign.legacy.symptoms)) {
    assert.equal(reproduced, true, `legacy symptom not reproduced: ${symptom}`);
  }
});

test("shipped example JSON matches canonical spec and replays strict", async () => {
  const file = path.join(root, "examples", "rolling-restart-scenario.json");
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(onDisk, canonicalSpec());
  const result = await runScenarioFile(file, { strict: true });
  assert.equal(result.ok, true);
  assert.equal(result.assertCount, 68);
  assert.equal(result.passedAsserts, 68);
  assert.equal(result.slo.gates.throughput, true);
  assert.equal(result.slo.gates.p99, true);
  assert.equal(result.invariants.ok, true);
});

test("acceptance report has every top-level gate true", () => {
  const report = buildAcceptanceReport({ quick: true });
  assert.equal(report.ok, true);
  for (const [name, passed] of Object.entries(report.gates)) {
    assert.equal(passed, true, `gate ${name} failed`);
  }
  assert.ok(report.summary.throughputRatio >= 0.75);
  assert.ok(report.summary.p99Ratio <= 1.15);
  assert.ok(report.summary.maxObservedRecoveryMs <= 2000);
  assert.equal(report.resourceBudget.ok, true);
});
