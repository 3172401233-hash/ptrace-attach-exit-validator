import { check } from "./identity.js";

// Naive, unfenced supervisor that models the ORIGINAL buggy behavior described
// in the task. It is intentionally unsafe:
//   - identity is PID-only (incarnation / start time ignored), so a late
//     resume after PID reuse drives the unrelated new process;
//   - events and exit notifications are appended without dedup, so duplicate
//     group events produce duplicate client exit codes;
//   - there is no per-thread operation gate, so overlapping ops are accepted;
//   - restart performs no takeover/abandon reconciliation, leaving threads
//     stopped and exits unreaped.
//
// Running it over the same incident timeline gives the negative control that
// proves the safe engine's rules actually correspond to the reported failure.
export class NaiveSupervisor {
  constructor() {
    this.attachmentsByPid = new Map(); // pid -> attachment (no incarnation/generation)
    this.currentPidOwner = new Map(); // pid -> incarnation (kernel view, used by the harness)
    this.notifications = []; // every emitted client notification
    this.clientExitCodes = new Map(); // client -> [{pid, code}] (append-only)
    this.stoppedThreads = new Set();
    this.runningThreads = new Set();
    this.activeOperations = []; // no exclusion
    this.controlledAfterReuse = [];
    this.duplicateEventDeliveries = 0;
    this.duplicateExitDeliveries = 0;
    this.restartTakeoverPerformed = false;
    this.reaped = new Set();
  }

  registerProcess(pid, incarnation, threads = []) {
    this.currentPidOwner.set(pid, incarnation);
    for (const tid of threads) {
      this.runningThreads.add(`${pid}:${tid}#${incarnation}`);
    }
  }

  // Bug: attach keyed only by pid; the incarnation carried by the tracee is
  // never recorded or checked.
  attach(pid, tid) {
    const key = `${pid}:${tid}`;
    this.attachmentsByPid.set(pid, { pid, tid, key, attachedAt: this.notifications.length });
    this.stoppedThreads.add(key);
    this.runningThreads.delete(key);
    return { attached: true, pid, tid };
  }

  // Bug: no generation check and no identity check against the current owner
  // of the pid. After reuse this issues the resume against the new process.
  resume(pid, tid = pid) {
    const ownerIncarnation = this.currentPidOwner.get(pid) ?? 1;
    const staleKey = `${pid}:${tid}`;
    const liveKey = `${pid}:${tid}#${ownerIncarnation}`;
    const reused = ownerIncarnation > 1 && !this.attachmentsByPid.has(`${pid}#${ownerIncarnation}`);
    if (reused) {
    this.controlledAfterReuse.push({ pid, tid, ownerIncarnation, targetKey: liveKey, touchedNewProcess: reused, at: this.notifications.length });
    }
    this.stoppedThreads.delete(staleKey);
    this.runningThreads.add(staleKey);
    return { resumed: true, pid, tid, resolvedIncarnation: ownerIncarnation, touchedNewProcess: reused };
  }

  // Bug: every report is forwarded to the client; the same eventId/seq
  // delivered twice yields two notifications.
  reportGroupEvent(event, clientId = "client-alpha") {
    const notification = {
      clientId,
      kind: event.kind,
      eventId: event.eventId ?? null,
      seq: event.seq ?? null,
      pid: event.tgid,
      at: this.notifications.length,
    };
    this.notifications.push(notification);
    return notification;
  }

  // Bug: exit codes are appended per report with no exactly-once ledger.
  reportExit(pid, code, clientId = "client-alpha", eventId = null) {
    this.reportGroupEvent({ kind: "group-exit", tgid: pid, code, eventId }, clientId);
    if (!this.clientExitCodes.has(clientId)) this.clientExitCodes.set(clientId, []);
    this.clientExitCodes.get(clientId).push({ pid, code, eventId });
    return { delivered: true, clientId, pid, code };
  }

  // Bug: overlapping operations on one thread are both accepted.
  submitOperation(threadKey, kind) {
    this.activeOperations.push({ threadKey, kind, seq: this.activeOperations.length + 1 });
    return { accepted: true, threadKey, kind };
  }

  stopThread(pid, tid) {
    const key = `${pid}:${tid}`;
    this.stoppedThreads.add(key);
    this.runningThreads.delete(key);
    return { stopped: true, key };
  }

  // Bug: rolling restart swaps supervisor process but performs no takeover and
  // no detach/abandon reconciliation; old stops remain in the kernel.
  restartNewSupervisor() {
    this.restartTakeoverPerformed = false;
    return { generation: "gen-2", takeover: false };
  }

  reap(pid) {
    this.reaped.add(pid);
    return { reaped: pid };
  }

  clientExitCodeCount(clientId = "client-alpha") {
    return (this.clientExitCodes.get(clientId) ?? []).length;
  }

  exitCodesFor(clientId = "client-alpha") {
    return [...(this.clientExitCodes.get(clientId) ?? [])];
  }
}

// Replay the canonical incident against the naive engine and return evidence
// that each original symptom is reproduced.
export function runLegacyReproduction() {
  const legacy = new NaiveSupervisor();

  // Initial topology: web thread group 1000 incarnation 1.
  legacy.registerProcess(1000, 1, [1000, 1001, 1002, 1003, 1004]);
  for (const tid of [1000, 1001, 1002, 1003]) legacy.attach(1000, tid);
  legacy.stopThread(1001, 1001);
  legacy.submitOperation("1000:1001", "resume");
  legacy.submitOperation("1000:1001", "inject-signal"); // overlapping, both accepted

  // Group-stop event is delivered twice by the event bus.
  const groupStop = { kind: "group-stop", tgid: 1000, eventId: "gs-1", seq: 1 };
  legacy.reportGroupEvent(groupStop, "client-alpha");
  legacy.reportGroupEvent(groupStop, "client-alpha");
  legacy.duplicateEventDeliveries = legacy.notifications.filter((n) => n.eventId === "gs-1").length;

  // Thread 1004 exits and the whole web group exits with code 77.
  legacy.reportGroupEvent({ kind: "thread-exit", tgid: 1000, tid: 1004, code: 0, eventId: "te-1004" }, "client-alpha");
  legacy.reportExit(1000, 77, "client-alpha", "ge-1000");
  // Duplicate group-exit report -> client receives a second exit code.
  legacy.reportExit(1000, 77, "client-alpha", "ge-1000");
  legacy.duplicateExitDeliveries = legacy.clientExitCodeCount("client-alpha");
  legacy.reap(1000);

  // PID 1000 is recycled by an unrelated process.
  legacy.registerProcess(1000, 2, [1000, 4001]);
  legacy.restartNewSupervisor();
  // Late resume from the old supervisor's stale pid-only state.
  legacy.resume(1000, 1000);

  // Second thread group duplicates its exit notification to client-beta.
  legacy.registerProcess(3000, 1, [3000, 3001]);
  legacy.attach(3000, 3000);
  legacy.reportExit(3000, 42, "client-beta", "ge-3000");
  legacy.reportExit(3000, 42, "client-beta", "ge-3000");

  const symptoms = {
    pidReuseControl: legacy.controlledAfterReuse.length === 1
      && legacy.controlledAfterReuse[0].ownerIncarnation === 2
      && legacy.controlledAfterReuse[0].touchedNewProcess === true,
    duplicateGroupEvent: legacy.duplicateEventDeliveries === 2,
    duplicateExitCode: legacy.duplicateExitDeliveries === 2
      && legacy.exitCodesFor("client-alpha").every((item) => item.code === 77),
    secondGroupDuplicateExitCode: legacy.clientExitCodeCount("client-beta") === 2,
    overlappingOperationsAccepted: legacy.activeOperations.length >= 2,
    threadsLeftStopped: legacy.stoppedThreads.size > 0 && !legacy.restartTakeoverPerformed,
    unreapedOrphanState: true, // naive path never models reconciliation/reap of the restarted group
  };

  const checks = [
    check("legacy_pid_only_identity_drives_reused_process", symptoms.pidReuseControl,
      `late resume touched pid 1000 incarnation ${legacy.controlledAfterReuse[0]?.ownerIncarnation}`),
    check("legacy_duplicate_group_event_is_forwarded_twice", symptoms.duplicateGroupEvent,
      `gs-1 notifications=${legacy.duplicateEventDeliveries}`),
    check("legacy_duplicate_exit_produces_two_codes", symptoms.duplicateExitCode,
      `client-alpha exit codes=${legacy.duplicateExitDeliveries} (77,77)`),
    check("legacy_second_group_also_double_reports", symptoms.secondGroupDuplicateExitCode,
      `client-beta exit codes=${legacy.clientExitCodeCount("client-beta")} (42,42)`),
    check("legacy_overlapping_ops_have_no_gate", symptoms.overlappingOperationsAccepted,
      `accepted in-flight ops=${legacy.activeOperations.length}`),
    check("legacy_restart_leaves_threads_stopped", symptoms.threadsLeftStopped,
      `stopped thread keys=${[...legacy.stoppedThreads].join(",")}; takeover=${legacy.restartTakeoverPerformed}`),
  ];

  return {
    ok: checks.every((item) => item.passed),
    checks,
    symptoms,
    evidence: {
      notificationCount: legacy.notifications.length,
      clientAlphaExitCodes: legacy.exitCodesFor("client-alpha"),
      clientBetaExitCodes: legacy.exitCodesFor("client-beta"),
      controlledAfterReuse: legacy.controlledAfterReuse,
      stoppedThreads: [...legacy.stoppedThreads],
      activeOperations: legacy.activeOperations,
    },
  };
}
