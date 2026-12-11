import { CAPS, REQUIRED_REGISTRIES } from "./config.js";
import { BoundedMap, BoundedRing } from "./bounded.js";
import { SupervisorEngine } from "./engine.js";
import { check } from "./identity.js";
import { ResourceCapacityError } from "./errors.js";

function expectCapacityError(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof ResourceCapacityError ? error : error;
  }
}

// Eight hard capacity checks proving the five named registries (plus dedup,
// notification and audit ledgers) have real entry/byte bounds and that
// overflow is rejected or evicted with accounting instead of growing forever.
export function runResourceBudget() {
  const checks = [];

  // 1. BoundedMap entry-count cap rejects insertion.
  {
    const store = new BoundedMap({ name: "entry-cap-test", maxEntries: 4, maxBytes: 1024 * 1024 });
    for (let i = 0; i < 4; i += 1) store.set(`k${i}`, { i });
    const error = expectCapacityError(() => store.set("k4", { i: 4 }));
    checks.push(check(
      "bounded_map_entry_limit_enforced",
      error?.code === "resource_capacity_exceeded" && store.size === 4 && store.rejectedCount === 1,
      `size=${store.size} rejected=${store.rejectedCount} code=${error?.code ?? "none"}`,
    ));
  }

  // 2. BoundedMap byte cap rejects an oversized value and accounts bytes.
  {
    const store = new BoundedMap({ name: "byte-cap-test", maxEntries: 100, maxBytes: 64 });
    store.set("small", { x: 1 });
    const before = store.bytes;
    const error = expectCapacityError(() => store.set("big", { payload: "x".repeat(512) }));
    checks.push(check(
      "bounded_map_byte_limit_enforced",
      error?.code === "resource_capacity_exceeded" && store.size === 1 && store.bytes === before,
      `bytes=${store.bytes} maxBytes=64 rejected=${store.rejectedCount}`,
    ));
  }

  // 3. BoundedRing is a true circular bound with oldest eviction.
  {
    const ring = new BoundedRing({ name: "ring-cap-test", maxEntries: 5, maxBytes: 1024 * 1024 });
    for (let i = 0; i < 10; i += 1) ring.push(`e${i}`, { i });
    const values = ring.toArray().map((item) => item.i);
    checks.push(check(
      "bounded_ring_evicts_oldest",
      ring.size === 5 && ring.evictedCount === 5 && JSON.stringify(values) === JSON.stringify([5, 6, 7, 8, 9]),
      `size=${ring.size} evicted=${ring.evictedCount} retained=[${values}]`,
    ));
  }

  // 4. Attach registry capacity produces a protocol-level attach rejection.
  {
    const engine = new SupervisorEngine({
      caps: {
        ...CAPS,
        attachments: { name: "attachments", maxEntries: 2, maxBytes: 1024 * 1024 },
        threads: { ...CAPS.threads, maxEntries: 64 },
        groupRelations: { ...CAPS.groupRelations, maxEntries: 8 },
      },
    });
    engine.startSupervisor({ generation: "gen-1" });
    engine.registerProcess({ tgid: 9001, incarnation: 1, threads: [9001, 9002, 9003] });
    const first = engine.attach({ generation: "gen-1", tgid: 9001, tid: 9001, incarnation: 1 });
    const second = engine.attach({ generation: "gen-1", tgid: 9001, tid: 9002, incarnation: 1 });
    const third = engine.attach({ generation: "gen-1", tgid: 9001, tid: 9003, incarnation: 1 });
    checks.push(check(
      "attach_registry_cap_backpressures",
      first.ok && second.ok && third.ok === false && third.code === "attach_capacity",
      `first=${first.ok} second=${second.ok} thirdCode=${third.code ?? "none"} attachments=${engine.attachments.size}`,
    ));
  }

  // 5. Pending signal queue has a real cap and returns signal_queue_full.
  {
    const engine = new SupervisorEngine({
      caps: {
        ...CAPS,
        pendingSignals: { name: "pendingSignals", maxEntries: 2, maxBytes: 1024 * 1024 },
        attachments: { ...CAPS.attachments, maxEntries: 16 },
      },
    });
    engine.startSupervisor({ generation: "gen-1" });
    engine.registerProcess({ tgid: 9002, incarnation: 1, threads: [9002] });
    engine.attach({ generation: "gen-1", tgid: 9002, tid: 9002, incarnation: 1 });
    const s1 = engine.injectSignal({ generation: "gen-1", tgid: 9002, tid: 9002, incarnation: 1, signal: 10 });
    const s2 = engine.injectSignal({ generation: "gen-1", tgid: 9002, tid: 9002, incarnation: 1, signal: 12 });
    // The gate is released after each synchronous op; the queue itself is bounded.
    const s3 = engine.injectSignal({ generation: "gen-1", tgid: 9002, tid: 9002, incarnation: 1, signal: 14 });
    checks.push(check(
      "pending_signal_registry_cap",
      s1.ok && s2.ok && s3.ok === false && s3.code === "pending_signal_capacity",
      `queued=${engine.pendingSignals.size} thirdCode=${s3.code ?? "none"} rejected=${engine.pendingSignals.rejectedCount}`,
    ));
  }

  // 6. Flooding stop events only retains the bounded newest window.
  {
    const engine = new SupervisorEngine();
    engine.startSupervisor({ generation: "gen-1" });
    engine.registerProcess({ tgid: 9003, incarnation: 1, threads: [9003] });
    engine.attach({ generation: "gen-1", tgid: 9003, tid: 9003, incarnation: 1 });
    for (let i = 0; i < 5000; i += 1) {
      engine.ingestEvent({
        kind: "syscall-entry",
        tgid: 9003,
        tid: 9003,
        incarnation: 1,
        syscall: `sys-${i}`,
        seq: `flood-${i}`,
        eventId: `flood-event-${i}`,
      });
    }
    const snapshot = engine.stopEvents.snapshot();
    checks.push(check(
      "stop_event_ring_capped_under_flood",
      snapshot.entries <= CAPS.stopEvents.maxEntries && snapshot.evicted > 0 && snapshot.withinByteLimit,
      `entries=${snapshot.entries}/${snapshot.maxEntries} evicted=${snapshot.evicted} bytes=${snapshot.bytes}/${snapshot.maxBytes}`,
    ));
  }

  // 7. Group relation and exit notice registries enforce their own caps; the
  // dedup LRU ledger evicts old keys while keeping the working window.
  {
    const engine = new SupervisorEngine({
      caps: {
        ...CAPS,
        groupRelations: { name: "threadGroups", maxEntries: 8, maxBytes: 1024 * 1024 },
        exitNotices: { name: "exitNotices", maxEntries: 2, maxBytes: 1024 * 1024 },
        dedupKeys: { name: "eventDedup", maxEntries: 3, maxBytes: 1024 * 1024, eviction: "lru" },
        threads: { ...CAPS.threads, maxEntries: 64 },
      },
    });
    engine.startSupervisor({ generation: "gen-1" });
    const g1 = engine.registerProcess({ tgid: 9101, incarnation: 1, threads: [9101] });
    const g2 = engine.registerProcess({ tgid: 9102, incarnation: 1, threads: [9102] });
    const g3 = engine.registerProcess({ tgid: 9103, incarnation: 1, threads: [9103] });
    engine.ingestEvent({ kind: "group-exit", tgid: 9101, incarnation: 1, code: 0, eventId: "e1" });
    engine.ingestEvent({ kind: "group-exit", tgid: 9102, incarnation: 1, code: 1, eventId: "e2" });
    const thirdExit = engine.ingestEvent({ kind: "group-exit", tgid: 9103, incarnation: 1, code: 2, eventId: "e3" });
    for (let i = 0; i < 8; i += 1) {
      engine.dedup.set(`dedup-key-${i}`, { i });
    }
    const dedupSnapshot = engine.dedup.snapshot();
    checks.push(check(
      "group_and_exit_registry_caps_and_dedup_lru",
      g1.ok && g2.ok && g3.ok
        && thirdExit.ok === false && thirdExit.code === "resource_capacity_exceeded"
        && engine.exitNotices.size === 2
        && dedupSnapshot.entries <= 3 && dedupSnapshot.evicted >= 5,
      `groups=${engine.groups.size} exitNotices=${engine.exitNotices.size} thirdCode=${thirdExit.code} dedup=${dedupSnapshot.entries} evicted=${dedupSnapshot.evicted}`,
    ));
  }

  // 8. After an inline chaos replay (restart, duplicates, exit, reuse and a
  // flood of events) every registry stays inside both limits and the five
  // task-named registries all carry positive entry and byte caps.
  {
    const engine = new SupervisorEngine();
    engine.startSupervisor({ generation: "gen-1" });
    engine.addClient("client-alpha", ["1000#1"]);
    engine.registerProcess({ tgid: 1000, incarnation: 1, name: "web", threads: [1000, 1001, 1002] });
    for (const tid of [1000, 1001, 1002]) engine.attach({ generation: "gen-1", tgid: 1000, tid, incarnation: 1 });
    engine.ingestEvent({ kind: "group-stop", tgid: 1000, incarnation: 1, seq: 1, eventId: "gs1" });
    engine.ingestEvent({ kind: "group-stop", tgid: 1000, incarnation: 1, seq: 1, eventId: "gs1" });
    engine.fenceGeneration("gen-1");
    engine.startSupervisor({ generation: "gen-2" });
    engine.takeoverGroup({ generation: "gen-2", tgid: 1000, incarnation: 1, policy: "resume" });
    engine.ingestEvent({ kind: "group-exit", tgid: 1000, incarnation: 1, code: 77, eventId: "ge1" });
    engine.ingestEvent({ kind: "group-exit", tgid: 1000, incarnation: 1, code: 77, eventId: "ge1" });
    engine.reap({ tgid: 1000, incarnation: 1 });
    engine.reusePid({ tgid: 1000, fromIncarnation: 1, toIncarnation: 2, name: "replacer", threads: [1000, 4001] });
    engine.abandonGroup({ generation: "gen-2", tgid: 1000, incarnation: 2 });
    engine.registerProcess({ tgid: 2000, incarnation: 1, name: "flood", threads: [2000] });
    engine.attach({ generation: "gen-2", tgid: 2000, tid: 2000, incarnation: 1 });
    for (let i = 0; i < 2000; i += 1) {
      engine.ingestEvent({ kind: "syscall-entry", tgid: 2000, tid: 2000, incarnation: 1, syscall: `s${i}`, seq: `x${i}`, eventId: `ev-${i}` });
    }
    const invariants = engine.checkInvariants();
    const memory = engine.memorySnapshot();
    const requiredPresent = REQUIRED_REGISTRIES.every((key) => {
      const prop = { attachments: "attachments", pendingSignals: "pendingSignals", stopEvents: "stopEvents", groupRelations: "threadGroups", exitNotices: "exitNotices" }[key];
      return memory.registries.some((item) => item.name === prop && item.maxEntries > 0 && item.maxBytes > 0);
    });
    checks.push(check(
      "canonical_chaos_memory_within_all_real_caps",
      invariants.ok && memory.allWithinLimits && requiredPresent,
      `invariants=${invariants.ok} totalEntries=${memory.totalEntries} totalBytes=${memory.totalBytes} requiredFive=${requiredPresent}`,
      { memory },
    ));
  }

  const budget = {
    ok: checks.every((item) => item.passed),
    checkCount: checks.length,
    passedCount: checks.filter((item) => item.passed).length,
    checks,
  };
  return budget;
}
