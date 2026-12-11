import fs from "node:fs";
import path from "node:path";
import { runCanonicalCampaign } from "./scenario.js";
import { runResourceBudget } from "./resources.js";
import { THRESHOLDS, CAPS, REQUIRED_REGISTRIES, VERSION, TOOL_NAME } from "./config.js";

const REQUIREMENTS = Object.freeze({
  one_current_generation_per_tracee_operation: true,
  old_supervisor_cannot_control_new_or_reused_process: true,
  pid_incarnation_identity_guard_against_reuse: true,
  duplicate_attach_has_one_effective_result: true,
  duplicate_group_events_deliver_once: true,
  duplicate_exit_notifications_yield_one_exit_code: true,
  restart_full_takeover_or_explicit_abandon: true,
  no_permanently_stopped_threads: true,
  no_unreaped_threads_or_groups: true,
  recovery_within_2000_ms: true,
  throughput_at_least_75_percent_baseline: true,
  p99_increase_at_most_15_percent: true,
  five_named_registries_have_entry_and_byte_caps: true,
  unaffected_process_keeps_running: true,
  legacy_incident_reproduced_as_negative_control: true,
});

function checkByName(checks, name) {
  return checks.find((item) => item.name === name) ?? null;
}

function passed(checks, name) {
  return checkByName(checks, name)?.passed === true;
}

export function buildAcceptanceReport(options = {}) {
  const quick = Boolean(options.quick);
  const campaign = runCanonicalCampaign({ quick });
  const resourceBudget = runResourceBudget();
  const slo = campaign.slo;
  const probe = campaign.probe;
  const checks = campaign.checks;

  const recoveryMs = Math.max(campaign.evidence.recoveryMs ?? 0, slo.treated.recoveryMs, probe.aggregate.maxSwitchDurationMs ?? 0);

  const gates = {
    combined_chaos_campaign: campaign.ok,
    per_thread_single_generation_lane:
      passed(checks, "concurrent_stop_while_op_in_flight_rejected")
      && passed(checks, "concurrent_resume_while_op_in_flight_rejected")
      && passed(checks, "all_per_thread_operation_gates_released")
      && passed(checks, "old_generation_stop_rejected")
      && passed(checks, "old_generation_resume_rejected")
      && passed(checks, "old_generation_signal_inject_rejected")
      && passed(checks, "old_generation_detach_rejected"),
    pid_reuse_identity_fence:
      passed(checks, "late_resume_stale_incarnation_rejected_by_identity")
      && passed(checks, "pid_only_late_resume_blocked_by_generation_fence")
      && passed(checks, "stale_event_for_old_incarnation_rejected")
      && passed(checks, "no_attachment_created_for_reused_incarnation"),
    idempotent_attach_group_event_exit:
      passed(checks, "duplicate_attach_same_request_is_replayed")
      && passed(checks, "duplicate_web_group_stop_is_deduped")
      && passed(checks, "duplicate_web_group_exit_is_deduped")
      && passed(checks, "batch_duplicate_group_stop_deduped")
      && passed(checks, "batch_duplicate_exit_deduped")
      && passed(checks, "client_alpha_receives_exit_code_77_once")
      && passed(checks, "client_beta_receives_exit_code_42_once"),
    restart_takeover_or_abandon_complete:
      passed(checks, "new_generation_takes_over_web_group_fully")
      && passed(checks, "batch_group_takeover_reconciled")
      && passed(checks, "adhoc_group_explicitly_abandoned")
      && passed(checks, "campaign_engine_invariants_hold"),
    no_stopped_or_zombie_leftovers:
      passed(checks, "no_thread_left_permanently_stopped")
      && passed(checks, "no_unreaped_threads_or_groups")
      && passed(checks, "web_group_reaped")
      && passed(checks, "batch_group_reaped"),
    recovery_within_2_seconds: recoveryMs <= THRESHOLDS.recoveryDeadlineMs
      && passed(checks, "takeover_completes_within_2_seconds"),
    throughput_floor_0_75: slo.gates.throughput,
    p99_overhead_max_1_15: slo.gates.p99,
    memory_real_caps: resourceBudget.ok && campaign.evidence.memory.allWithinLimits,
    unaffected_process_continues:
      passed(checks, "cache_traffic_reaches_150_after_all_chaos")
      && passed(checks, "cache_process_never_attached"),
    legacy_negative_control_reproduces_incident:
      campaign.legacy.ok && passed(checks, "legacy_duplicate_exit_produces_two_codes"),
    engine_probe_healthy: probe.ok && probe.aggregate.totalFailures === 0,
    resource_capacity_checks: resourceBudget.ok,
  };

  const ok = Object.values(gates).every(Boolean)
    && campaign.ok
    && resourceBudget.ok
    && slo.ok
    && probe.ok;

  return {
    tool: TOOL_NAME,
    version: VERSION,
    generatedAt: new Date().toISOString(),
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
    options: { quick },
    thresholds: { ...THRESHOLDS },
    caps: CAPS,
    requiredRegistries: REQUIRED_REGISTRIES,
    requirements: REQUIREMENTS,
    gates,
    ok,
    summary: {
      campaignChecks: `${campaign.passedCount}/${campaign.checkCount}`,
      scenarioAsserts: `${campaign.scenario.passedAsserts}/${campaign.scenario.assertCount}`,
      resourceChecks: `${resourceBudget.passedCount}/${resourceBudget.checkCount}`,
      legacyChecks: `${campaign.legacy.passedCount ?? campaign.legacy.checks.length}/${campaign.legacy.checks.length}`,
      throughputRatio: slo.ratios.throughputRatio,
      p99Ratio: slo.ratios.p99Ratio,
      modeledRecoveryMs: slo.treated.recoveryMs,
      maxObservedRecoveryMs: Math.round(recoveryMs * 1000) / 1000,
      probeOpsPerSec: probe.aggregate.throughputOpsPerSec,
      probeP99Ms: probe.aggregate.pooledGuardedLatency.p99Ms,
      totalFailures: probe.aggregate.totalFailures,
      memoryTotalEntries: campaign.evidence.memory.totalEntries,
      memoryTotalBytes: campaign.evidence.memory.totalBytes,
      metrics: campaign.evidence.metrics,
    },
    campaign: {
      name: campaign.name,
      ok: campaign.ok,
      checkCount: campaign.checkCount,
      passedCount: campaign.passedCount,
      checks: campaign.checks,
    },
    scenario: {
      name: campaign.scenario.name,
      ok: campaign.scenario.ok,
      assertCount: campaign.scenario.assertCount,
      passedAsserts: campaign.scenario.passedAsserts,
      asserts: campaign.scenario.asserts,
      gateResults: campaign.scenario.gateResults,
      failures: campaign.scenario.failures,
      summary: campaign.scenario.summary,
      memory: campaign.scenario.memory,
      metrics: campaign.scenario.metrics,
      recoveryMs: campaign.scenario.recoveryMs,
      timeline: campaign.scenario.steps,
    },
    resourceBudget,
    performance: slo,
    engineProbe: probe,
    legacy: campaign.legacy,
  };
}

export function writeAcceptanceReport(report, outputPath) {
  const resolved = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return resolved;
}
