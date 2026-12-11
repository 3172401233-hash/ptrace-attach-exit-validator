import { VIRTUAL_START_MS } from "./config.js";
import { runScenario } from "./script-runner.js";
import { runLegacyReproduction } from "./legacy.js";
import { runDeterministicSlo, runEngineProbe } from "./performance.js";
import { check } from "./identity.js";

const T0 = VIRTUAL_START_MS;
const at = (offsetMs) => T0 + offsetMs;

const assertStep = (name, predicate) => ({ op: "assert", name, predicate });

// The canonical rolling-restart incident. Every step is plain JSON data so the
// same script is shipped as examples/rolling-restart-scenario.json and replayed
// by `node validate.js validate ... --strict`.
export function canonicalSpec() {
  return {
    name: "ptrace-rolling-restart-incident",
    description:
      "Multithreaded ptrace target under rolling supervisor restart: signal/syscall/group stops, thread exit, duplicated group events, PID reuse with a stale late resume, duplicated exit codes and leftover stopped threads.",
    startMs: T0,
    clients: [
      { id: "client-alpha", subscriptions: ["1000#1"] },
      { id: "client-beta", subscriptions: ["3000#1"] },
    ],
    processes: [
      { tgid: 1000, incarnation: 1, name: "web", threads: [1000, 1001, 1002, 1003, 1004] },
      { tgid: 2000, incarnation: 1, name: "cache", threads: [2000, 2001, 2002] },
      { tgid: 3000, incarnation: 1, name: "batch", threads: [3000, 3001] },
      { tgid: 4000, incarnation: 1, name: "adhoc", threads: [4000, 4001] },
    ],
    script: [
      // ---- Phase A: unaffected cache process is healthy before restart ----
      { op: "traffic.tick", tgid: 2000, incarnation: 1, units: 40, at: at(10) },
      assertStep("unaffected_cache_progress_before_restart", {
        type: "traffic", tgid: 2000, incarnation: 1, progress: 40,
      }),

      // ---- Phase B: old generation attaches web and drives stop events ----
      { op: "supervisor.start", generation: "gen-1", at: at(20) },
      assertStep("old_supervisor_generation_active", { type: "last", match: { ok: true, replayed: false } }),

      { op: "attach", generation: "gen-1", tgid: 1000, tid: 1000, incarnation: 1, requestId: "att-web-1000", at: at(30) },
      { op: "resume", generation: "gen-1", tgid: 1000, tid: 1000, incarnation: 1, at: at(31) },
      { op: "attach", generation: "gen-1", tgid: 1000, tid: 1001, incarnation: 1, requestId: "att-web-1001", at: at(32) },
      { op: "attach", generation: "gen-1", tgid: 1000, tid: 1001, incarnation: 1, requestId: "att-web-1001", at: at(33) },
      assertStep("duplicate_attach_same_request_is_replayed", {
        type: "last", match: { ok: true, replayed: true, status: "attached" },
      }),
      { op: "resume", generation: "gen-1", tgid: 1000, tid: 1001, incarnation: 1, at: at(34) },
      { op: "attach", generation: "gen-1", tgid: 1000, tid: 1002, incarnation: 1, requestId: "att-web-1002", at: at(35) },
      { op: "resume", generation: "gen-1", tgid: 1000, tid: 1002, incarnation: 1, at: at(36) },
      { op: "attach", generation: "gen-1", tgid: 1000, tid: 1003, incarnation: 1, requestId: "att-web-1003", at: at(37) },
      { op: "resume", generation: "gen-1", tgid: 1000, tid: 1003, incarnation: 1, at: at(38) },
      { op: "attach", generation: "gen-1", tgid: 1000, tid: 1004, incarnation: 1, requestId: "att-web-1004", at: at(39) },
      { op: "resume", generation: "gen-1", tgid: 1000, tid: 1004, incarnation: 1, at: at(40) },
      assertStep("one_active_attachment_per_web_thread_under_gen1", {
        type: "attachment_count", generation: "gen-1", tgid: 1000, state: "active", equals: 5,
      }),

      // Signal stop on worker 1001 (SIGTERM=15).
      {
        op: "kernel.event", kind: "signal-stop", tgid: 1000, tid: 1001, incarnation: 1,
        signal: 15, seq: "sig-1001-1", eventId: "ev-sig-1001", at: at(100),
      },
      assertStep("signal_stop_transitions_tracee", {
        type: "thread", tgid: 1000, tid: 1001, incarnation: 1, state: "stopped", stopKind: "signal", ownerGeneration: "gen-1",
      }),
      { op: "resume", generation: "gen-1", tgid: 1000, tid: 1001, incarnation: 1, at: at(101) },

      // Syscall entry/exit pair on worker 1002 (write).
      {
        op: "kernel.event", kind: "syscall-entry", tgid: 1000, tid: 1002, incarnation: 1,
        syscall: "write", seq: "sc-1002-in", eventId: "ev-sc-in-1002", at: at(110),
      },
      {
        op: "kernel.event", kind: "syscall-exit", tgid: 1000, tid: 1002, incarnation: 1,
        syscall: "write", result: 24, seq: "sc-1002-out", eventId: "ev-sc-out-1002", at: at(111),
      },
      assertStep("syscall_entry_exit_events_tracked", {
        type: "thread", tgid: 1000, tid: 1002, incarnation: 1, state: "stopped", stopKind: "syscall-exit",
      }),
      assertStep("stop_event_ledger_records_kernel_stops", {
        type: "registry", registry: "stopEvents", field: "entries", min: 8,
      }),
      { op: "resume", generation: "gen-1", tgid: 1000, tid: 1002, incarnation: 1, at: at(112) },

      // Per-thread operation gate: a held stop blocks concurrent ops.
      { op: "op.hold", kind: "stop", generation: "gen-1", tgid: 1000, tid: 1003, incarnation: 1, requestId: "hold-1003", at: at(140) },
      { op: "stop", generation: "gen-1", tgid: 1000, tid: 1003, incarnation: 1, at: at(141) },
      assertStep("concurrent_stop_while_op_in_flight_rejected", { type: "last_code", code: "thread_op_busy" }),
      { op: "resume", generation: "gen-1", tgid: 1000, tid: 1003, incarnation: 1, at: at(142) },
      assertStep("concurrent_resume_while_op_in_flight_rejected", { type: "last_code", code: "thread_op_busy" }),
      { op: "op.release", at: at(143) },
      { op: "stop", generation: "gen-1", tgid: 1000, tid: 1003, incarnation: 1, reason: "interrupt", at: at(144) },
      assertStep("held_stop_succeeds_after_gate_release", { type: "last_ok" }),
      { op: "inject-signal", generation: "gen-1", tgid: 1000, tid: 1003, incarnation: 1, signal: 10, requestId: "sig-1003", at: at(145) },
      assertStep("signal_injection_is_queued", { type: "last", match: { ok: true, signal: 10, queuedSignalId: "sig-1" } }),
      { op: "resume", generation: "gen-1", tgid: 1000, tid: 1003, incarnation: 1, at: at(146) },
      assertStep("queued_signal_delivered_on_resume", { type: "last", match: { ok: true, deliveredSignal: 10 } }),

      // Duplicated thread-group stop event.
      {
        op: "kernel.event", kind: "group-stop", tgid: 1000, incarnation: 1, signal: 19,
        seq: "gs-web-1", eventId: "gs-web-1", at: at(200),
      },
      {
        op: "kernel.event", kind: "group-stop", tgid: 1000, incarnation: 1, signal: 19,
        seq: "gs-web-1", eventId: "gs-web-1", at: at(201),
      },
      assertStep("duplicate_web_group_stop_is_deduped", { type: "last", match: { ok: true, deduped: true } }),
      assertStep("web_group_stop_notified_client_exactly_once", {
        type: "client_stat", client: "client-alpha", path: "byKind.group-stop", equals: 1,
      }),
      assertStep("web_group_stop_seq_coalesced", {
        type: "group", tgid: 1000, incarnation: 1, groupStopSeq: 1,
      }),

      // Adhoc group attached by old gen but left stopped (candidate for abandon).
      { op: "attach", generation: "gen-1", tgid: 4000, tid: 4000, incarnation: 1, requestId: "att-4000", at: at(220) },
      { op: "attach", generation: "gen-1", tgid: 4000, tid: 4001, incarnation: 1, requestId: "att-4001", at: at(221) },
      assertStep("adhoc_group_attached_by_old_generation", {
        type: "attachment_count", generation: "gen-1", tgid: 4000, state: "active", equals: 2,
      }),

      // Batch group attached and running under old gen.
      { op: "attach", generation: "gen-1", tgid: 3000, tid: 3000, incarnation: 1, requestId: "att-3000", at: at(230) },
      { op: "resume", generation: "gen-1", tgid: 3000, tid: 3000, incarnation: 1, at: at(231) },
      { op: "attach", generation: "gen-1", tgid: 3000, tid: 3001, incarnation: 1, requestId: "att-3001", at: at(232) },
      { op: "resume", generation: "gen-1", tgid: 3000, tid: 3001, incarnation: 1, at: at(233) },
      assertStep("batch_group_attached_by_old_generation", {
        type: "attachment_count", generation: "gen-1", tgid: 3000, state: "active", equals: 2,
      }),

      // Cache keeps making progress while the restart approaches.
      { op: "traffic.tick", tgid: 2000, incarnation: 1, units: 60, at: at(260) },
      assertStep("cache_traffic_reaches_100_before_restart", {
        type: "traffic", tgid: 2000, incarnation: 1, progress: 100,
      }),

      // ---- Phase C: rolling restart fences gen-1 and gen-2 reconciles ----
      { op: "supervisor.fence", generation: "gen-1", reason: "rolling_restart", at: at(300) },
      assertStep("old_supervisor_generation_fenced", { type: "last", match: { ok: true, fenced: true } }),

      { op: "stop", generation: "gen-1", tgid: 1000, tid: 1000, incarnation: 1, at: at(301) },
      assertStep("old_generation_stop_rejected", { type: "last_code", code: "generation_fenced" }),
      { op: "resume", generation: "gen-1", tgid: 1000, tid: 1001, incarnation: 1, at: at(302) },
      assertStep("old_generation_resume_rejected", { type: "last_code", code: "generation_fenced" }),
      { op: "inject-signal", generation: "gen-1", tgid: 1000, tid: 1002, incarnation: 1, signal: 1, at: at(303) },
      assertStep("old_generation_signal_inject_rejected", { type: "last_code", code: "generation_fenced" }),
      { op: "detach", generation: "gen-1", tgid: 4000, tid: 4000, incarnation: 1, at: at(304) },
      assertStep("old_generation_detach_rejected", { type: "last_code", code: "generation_fenced" }),

      { op: "supervisor.start", generation: "gen-2", at: at(320) },
      assertStep("new_supervisor_generation_active", { type: "last_ok" }),

      { op: "takeover", generation: "gen-2", tgid: 1000, incarnation: 1, policy: "resume", at: at(330) },
      assertStep("new_generation_takes_over_web_group_fully", {
        type: "last", match: { ok: true, generation: "gen-2", policy: "resume", attached: 5, already: 0, resumed: 5, held: 0, withinDeadline: true },
      }),
      assertStep("takeover_completes_within_2_seconds", { type: "recovery_deadline", maxMs: 2000 }),
      assertStep("web_worker_running_under_new_generation", {
        type: "thread", tgid: 1000, tid: 1001, incarnation: 1, state: "running", ownerGeneration: "gen-2",
      }),
      assertStep("web_leader_running_under_new_generation", {
        type: "thread", tgid: 1000, tid: 1000, incarnation: 1, state: "running", ownerGeneration: "gen-2",
      }),
      assertStep("old_web_attachments_superseded", {
        type: "attachment_count", generation: "gen-1", tgid: 1000, state: "active", equals: 0,
      }),
      assertStep("new_web_attachments_active", {
        type: "attachment_count", generation: "gen-2", tgid: 1000, state: "active", equals: 5,
      }),

      { op: "takeover", generation: "gen-2", tgid: 3000, incarnation: 1, policy: "resume", at: at(340) },
      assertStep("batch_group_takeover_reconciled", {
        type: "last", match: { ok: true, attached: 2, resumed: 2, withinDeadline: true },
      }),
      assertStep("batch_threads_owned_by_new_generation", {
        type: "thread", tgid: 3000, tid: 3001, incarnation: 1, state: "running", ownerGeneration: "gen-2",
      }),

      { op: "abandon", generation: "gen-2", tgid: 4000, incarnation: 1, reason: "explicit_rollback_abandon", at: at(350) },
      assertStep("adhoc_group_explicitly_abandoned", { type: "last", match: { ok: true, detached: 2 } }),
      assertStep("adhoc_group_marked_abandoned", {
        type: "group", tgid: 4000, incarnation: 1, state: "alive", ownership: "abandoned", currentGeneration: null, abandonedBy: "gen-2",
      }),
      assertStep("abandoned_adhoc_threads_running_unowned", {
        type: "thread", tgid: 4000, tid: 4000, incarnation: 1, state: "running", ownerGeneration: null,
      }),
      { op: "traffic.tick", tgid: 4000, incarnation: 1, units: 10, at: at(360) },
      assertStep("abandoned_adhoc_traffic_continues", { type: "traffic", tgid: 4000, incarnation: 1, progress: 10 }),

      // ---- Phase D: thread exit, duplicated group exit, PID reuse --------
      {
        op: "kernel.event", kind: "thread-exit", tgid: 1000, tid: 1004, incarnation: 1,
        code: 0, seq: "te-1004", eventId: "te-1004", at: at(500),
      },
      assertStep("worker_thread_exit_recorded", {
        type: "thread", tgid: 1000, tid: 1004, incarnation: 1, state: "exited", exitCode: 0, reaped: false,
      }),
      { op: "reap", tgid: 1000, tid: 1004, incarnation: 1, at: at(501) },
      assertStep("worker_thread_exit_reaped", {
        type: "thread", tgid: 1000, tid: 1004, incarnation: 1, reaped: true,
      }),

      {
        op: "kernel.event", kind: "group-exit", tgid: 1000, incarnation: 1,
        code: 77, seq: "ge-web-1", eventId: "ge-web-1", at: at(520),
      },
      {
        op: "kernel.event", kind: "group-exit", tgid: 1000, incarnation: 1,
        code: 77, seq: "ge-web-1", eventId: "ge-web-1", at: at(521),
      },
      assertStep("duplicate_web_group_exit_is_deduped", { type: "last", match: { ok: true, deduped: true } }),
      assertStep("client_alpha_receives_exit_code_77_once", {
        type: "client_exit_code", client: "client-alpha", tgid: 1000, incarnation: 1, code: 77,
      }),
      assertStep("client_alpha_single_exit_notification", {
        type: "client_stat", client: "client-alpha", path: "byKind.exit", equals: 1,
      }),
      { op: "client.drain", client: "client-alpha", at: at(522) },
      assertStep("client_alpha_drain_has_one_exit", { type: "drain_count", client: "client-alpha", kind: "exit", count: 1 }),
      { op: "reap", tgid: 1000, incarnation: 1, at: at(530) },
      assertStep("web_group_reaped", { type: "group", tgid: 1000, incarnation: 1, state: "reaped" }),

      // PID 1000 is recycled by an unrelated new process.
      {
        op: "process.reuse", tgid: 1000, fromIncarnation: 1, toIncarnation: 2,
        name: "replacer", threads: [1000, 4001], at: at(600),
      },
      assertStep("pid_1000_reused_by_unrelated_process", {
        type: "group", tgid: 1000, incarnation: 2, state: "alive", name: "replacer", ownership: "unattached",
      }),
      { op: "traffic.tick", tgid: 2000, incarnation: 1, units: 20, at: at(610) },
      assertStep("cache_traffic_reaches_120_after_pid_reuse", {
        type: "traffic", tgid: 2000, incarnation: 1, progress: 120,
      }),

      // Late resume carrying the OLD incarnation from stale attach state.
      {
        op: "resume", generation: "gen-1", tgid: 1000, tid: 1000, incarnation: 1,
        requestId: "late-resume-reused-pid", at: at(700),
      },
      assertStep("late_resume_stale_incarnation_rejected_by_identity", {
        type: "last",
        match: { ok: false, code: "identity_mismatch", details: { pidReused: true, liveIncarnation: 2 } },
      }),
      assertStep("reused_leader_remains_running_unowned", {
        type: "thread", tgid: 1000, tid: 1000, incarnation: 2, state: "running", ownerGeneration: null,
      }),
      assertStep("reused_worker_remains_running_unowned", {
        type: "thread", tgid: 1000, tid: 4001, incarnation: 2, state: "running", ownerGeneration: null,
      }),
      assertStep("no_attachment_created_for_reused_incarnation", {
        type: "attachment_count", tgid: 1000, incarnation: 2, equals: 0,
      }),

      // A pid-only stale request is still stopped by the generation fence.
      { op: "resume", generation: "gen-1", tgid: 1000, tid: 1000, at: at(701) },
      assertStep("pid_only_late_resume_blocked_by_generation_fence", { type: "last_code", code: "generation_fenced" }),
      assertStep("reused_process_still_running_after_pid_only_request", {
        type: "thread", tgid: 1000, tid: 1000, incarnation: 2, state: "running", ownerGeneration: null,
      }),

      // A late kernel event tagged with the dead incarnation is rejected too.
      {
        op: "kernel.event", kind: "thread-exit", tgid: 1000, tid: 1000, incarnation: 1,
        code: 0, seq: "late-old-incarnation", eventId: "late-old-1", at: at(710),
      },
      assertStep("stale_event_for_old_incarnation_rejected", { type: "last_code", code: "identity_mismatch" }),
      assertStep("reused_process_unaffected_by_stale_event", {
        type: "thread", tgid: 1000, tid: 1000, incarnation: 2, state: "running",
      }),

      // ---- Phase E: second thread group repeats the event/exit dup ------
      {
        op: "kernel.event", kind: "group-stop", tgid: 3000, incarnation: 1, signal: 19,
        seq: "gs-batch-1", eventId: "gs-batch-1", at: at(800),
      },
      {
        op: "kernel.event", kind: "group-stop", tgid: 3000, incarnation: 1, signal: 19,
        seq: "gs-batch-1", eventId: "gs-batch-1", at: at(801),
      },
      assertStep("batch_duplicate_group_stop_deduped", { type: "last", match: { ok: true, deduped: true } }),
      assertStep("client_beta_group_stop_once", {
        type: "client_stat", client: "client-beta", path: "byKind.group-stop", equals: 1,
      }),

      {
        op: "kernel.event", kind: "group-exit", tgid: 3000, incarnation: 1,
        code: 42, seq: "ge-batch-1", eventId: "ge-batch-1", at: at(820),
      },
      {
        op: "kernel.event", kind: "group-exit", tgid: 3000, incarnation: 1,
        code: 42, seq: "ge-batch-1", eventId: "ge-batch-1", at: at(821),
      },
      assertStep("batch_duplicate_exit_deduped", { type: "last", match: { ok: true, deduped: true } }),
      assertStep("client_beta_receives_exit_code_42_once", {
        type: "client_exit_code", client: "client-beta", tgid: 3000, incarnation: 1, code: 42,
      }),
      assertStep("client_beta_single_exit_notification", {
        type: "client_stat", client: "client-beta", path: "byKind.exit", equals: 1,
      }),
      { op: "client.drain", client: "client-beta", at: at(822) },
      assertStep("client_beta_drain_has_one_exit", { type: "drain_count", client: "client-beta", kind: "exit", count: 1 }),
      { op: "reap", tgid: 3000, incarnation: 1, at: at(830) },
      assertStep("batch_group_reaped", { type: "group", tgid: 3000, incarnation: 1, state: "reaped" }),

      // ---- Phase F: unaffected cache finishes all its traffic -------------
      { op: "traffic.tick", tgid: 2000, incarnation: 1, units: 30, at: at(900) },
      assertStep("cache_traffic_reaches_150_after_all_chaos", {
        type: "traffic", tgid: 2000, incarnation: 1, progress: 150,
      }),
      assertStep("cache_process_never_attached", { type: "attachment_count", tgid: 2000, equals: 0 }),

      // ---- Final safety net ----------------------------------------------
      assertStep("all_per_thread_operation_gates_released", {
        type: "metric", path: "activeOpCount", operator: "==", value: 0,
      }),
      assertStep("stop_event_registry_within_cap", {
        type: "registry", registry: "stopEvents", field: "withinEntryLimit", equals: true,
      }),
      assertStep("exit_notice_registry_within_cap", {
        type: "registry", registry: "exitNotices", field: "withinByteLimit", equals: true,
      }),
      assertStep("campaign_engine_invariants_hold", { type: "invariants" }),
      assertStep("no_thread_left_permanently_stopped", { type: "no_stopped_threads" }),
      assertStep("no_unreaped_threads_or_groups", { type: "no_zombies" }),
    ],
    expect: {
      invariants: true,
      noPermanentlyStopped: true,
      noZombies: true,
      allCaps: true,
      recoveryDeadlineMs: 2000,
      slo: { throughputFloorRatio: 0.75, p99MaxRatio: 1.15, recoveryDeadlineMs: 2000 },
    },
  };
}

export function runCanonicalCampaign(options = {}) {
  const quick = Boolean(options.quick);
  const spec = canonicalSpec();
  const scenario = runScenario(spec, { quick });
  const legacy = runLegacyReproduction();
  const slo = runDeterministicSlo({ quick });
  const probe = runEngineProbe({ quick });

  const checks = [
    ...scenario.asserts.map((item) => check(item.name, item.passed, item.detail)),
    ...legacy.checks,
    check(
      "slo_throughput_at_least_75_percent_and_p99_at_most_115_percent",
      slo.gates.throughput && slo.gates.p99 && slo.gates.recovery,
      `throughputRatio=${slo.ratios.throughputRatio} (floor 0.75); p99Ratio=${slo.ratios.p99Ratio} (ceiling 1.15); modeledRecoveryMs=${slo.treated.recoveryMs} (limit 2000)`,
    ),
    check(
      "real_engine_probe_has_zero_failures_and_fast_takeover",
      probe.ok,
      `ops=${probe.aggregate.totalOperations} failures=${probe.aggregate.totalFailures} takeoverMs=${probe.aggregate.maxSwitchDurationMs} p99Ms=${probe.aggregate.pooledGuardedLatency.p99Ms} throughput=${probe.aggregate.throughputOpsPerSec}ops/s`,
      { probe },
    ),
  ];

  const ok = scenario.ok && legacy.ok && slo.ok && probe.ok && checks.every((item) => item.passed);
  return {
    tool: "ptrace-attach-exit-validator",
    name: spec.name,
    ok,
    quick,
    checkCount: checks.length,
    passedCount: checks.filter((item) => item.passed).length,
    checks,
    scenario,
    legacy,
    slo,
    probe,
    evidence: {
      memory: scenario.memory,
      metrics: scenario.metrics,
      recoveryMs: scenario.recoveryMs,
      legacySymptoms: legacy.symptoms,
      legacyEvidence: legacy.evidence,
      sloRatios: slo.ratios,
      sloGates: slo.gates,
      probeAggregate: probe.aggregate,
      timeline: scenario.steps,
    },
  };
}
