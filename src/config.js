export const TOOL_NAME = "ptrace-attach-exit-validator";
export const VERSION = "1.0.0";

// Fixed virtual clock so campaign timelines are reproducible.
export const VIRTUAL_START_MS = 1797000000000;

// Acceptance thresholds taken directly from the task statement.
export const THRESHOLDS = Object.freeze({
  recoveryDeadlineMs: 2000,
  throughputFloorRatio: 0.75,
  p99MaxRatio: 1.15,
  slo: Object.freeze({
    groups: 8,
    threadsPerGroup: 8,
    opsPerThread: 240,
    quickOpsPerThread: 60,
    seed: 0x71a7c0de,
    // Modeled kernel/debug-service cost in microseconds per operation class.
    costUs: Object.freeze({
      attach: 42,
      stop: 18,
      resume: 14,
      signal: 22,
      event: 26,
      guard: 1.4,
      takeoverThread: 9,
      restartFixedMs: 120,
    }),
    // Deterministic target-side scheduling jitter (microseconds).
    jitterMeanUs: 120,
    jitterSpreadUs: 46,
  }),
  probe: Object.freeze({
    groups: 16,
    threadsPerGroup: 16,
    ops: 12000,
    quickOps: 1500,
    p99BudgetMs: 5,
  }),
});

// Real entry-count AND UTF-8/JSON byte caps for every long-lived registry.
// These are enforced at insertion time, not just asserted after the fact.
export const CAPS = Object.freeze({
  threads: Object.freeze({ name: "traceeThreads", maxEntries: 1024, maxBytes: 524_288 }),
  groupRelations: Object.freeze({ name: "threadGroups", maxEntries: 128, maxBytes: 131_072 }),
  attachments: Object.freeze({ name: "attachments", maxEntries: 512, maxBytes: 262_144 }),
  pendingSignals: Object.freeze({ name: "pendingSignals", maxEntries: 256, maxBytes: 65_536 }),
  stopEvents: Object.freeze({ name: "stopEvents", maxEntries: 1024, maxBytes: 262_144 }),
  exitNotices: Object.freeze({ name: "exitNotices", maxEntries: 512, maxBytes: 131_072 }),
  dedupKeys: Object.freeze({ name: "eventDedup", maxEntries: 4096, maxBytes: 524_288 }),
  clientNotifications: Object.freeze({ name: "clientNotifications", maxEntries: 2048, maxBytes: 262_144 }),
  clientOutbox: Object.freeze({ name: "clientOutbox", maxEntries: 512, maxBytes: 65_536 }),
  opAudit: Object.freeze({ name: "opAudit", maxEntries: 4096, maxBytes: 524_288 }),
});

// The five registries explicitly named by the task statement.
export const REQUIRED_REGISTRIES = Object.freeze([
  "attachments",
  "pendingSignals",
  "stopEvents",
  "groupRelations",
  "exitNotices",
]);

export const REJECTION_CODES = Object.freeze({
  UNKNOWN_GENERATION: "unknown_generation",
  GENERATION_FENCED: "generation_fenced",
  UNKNOWN_TRACEE: "unknown_tracee",
  UNKNOWN_THREAD: "unknown_thread",
  IDENTITY_MISMATCH: "identity_mismatch",
  PID_REUSED: "pid_reused",
  TRACEE_EXITED: "tracee_exited",
  TRACEE_REAPED: "tracee_reaped",
  THREAD_BUSY: "thread_op_busy",
  NOT_OWNER: "not_tracee_owner",
  NOT_STOPPED: "thread_not_stopped",
  NOT_RUNNING: "thread_not_running",
  ATTACH_CAPACITY: "attach_capacity",
  SIGNAL_QUEUE_FULL: "pending_signal_capacity",
  GROUP_NOT_EXITED: "group_not_exited",
  UNKNOWN_CLIENT: "unknown_client",
  RESOURCE_CAPACITY: "resource_capacity_exceeded",
  BAD_SCRIPT: "bad_scenario",
});
