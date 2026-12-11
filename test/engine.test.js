import { test } from "node:test";
import assert from "node:assert/strict";
import { SupervisorEngine } from "../src/engine.js";

function setupWeb(engine, generation = "gen-1") {
  engine.startSupervisor({ generation });
  engine.addClient("alpha", ["1000#1"]);
  engine.registerProcess({ tgid: 1000, incarnation: 1, name: "web", threads: [1000, 1001] });
  engine.attach({ generation, tgid: 1000, tid: 1000, incarnation: 1 });
  engine.attach({ generation, tgid: 1000, tid: 1001, incarnation: 1 });
  engine.resumeThread({ generation, tgid: 1000, tid: 1000, incarnation: 1 });
  engine.resumeThread({ generation, tgid: 1000, tid: 1001, incarnation: 1 });
}

test("fenced generation cannot run any controlled operation", () => {
  const engine = new SupervisorEngine();
  setupWeb(engine);
  engine.fenceGeneration("gen-1");
  const attempts = [
    engine.stopThread({ generation: "gen-1", tgid: 1000, tid: 1000, incarnation: 1 }),
    engine.resumeThread({ generation: "gen-1", tgid: 1000, tid: 1000, incarnation: 1 }),
    engine.injectSignal({ generation: "gen-1", tgid: 1000, tid: 1000, incarnation: 1, signal: 1 }),
    engine.detachThread({ generation: "gen-1", tgid: 1000, tid: 1000, incarnation: 1 }),
    engine.attach({ generation: "gen-1", tgid: 1000, tid: 1001, incarnation: 1 }),
  ];
  for (const result of attempts) {
    assert.equal(result.ok, false);
    assert.equal(result.code, "generation_fenced");
  }
  const thread = engine.threads.get("1000:1000#1");
  assert.equal(thread.state, "running");
  assert.equal(thread.ownerGeneration, "gen-1");
});

test("PID reuse with stale incarnation is rejected before touching new process", () => {
  const engine = new SupervisorEngine();
  setupWeb(engine);
  engine.ingestEvent({ kind: "group-exit", tgid: 1000, incarnation: 1, code: 77, eventId: "exit-1" });
  engine.reap({ tgid: 1000, incarnation: 1 });
  engine.reusePid({ tgid: 1000, fromIncarnation: 1, toIncarnation: 2, name: "replacer", threads: [1000, 4001] });

  const late = engine.resumeThread({ generation: "gen-1", tgid: 1000, tid: 1000, incarnation: 1 });
  assert.equal(late.ok, false);
  assert.equal(late.code, "identity_mismatch");
  assert.equal(late.details.pidReused, true);
  assert.equal(late.details.liveIncarnation, 2);

  const replacerLeader = engine.threads.get("1000:1000#2");
  const replacerWorker = engine.threads.get("1000:4001#2");
  assert.equal(replacerLeader.state, "running");
  assert.equal(replacerLeader.ownerGeneration, null);
  assert.equal(replacerWorker.state, "running");
  assert.equal(engine.attachments.values().filter((a) => a.incarnation === 2).length, 0);
});

test("per-thread operation gate admits at most one in-flight op", () => {
  const engine = new SupervisorEngine();
  setupWeb(engine);
  const held = engine.holdOperation({ generation: "gen-1", kind: "stop", tgid: 1000, tid: 1001, incarnation: 1 });
  assert.equal(held.ok, true);
  const busy = engine.stopThread({ generation: "gen-1", tgid: 1000, tid: 1001, incarnation: 1 });
  assert.equal(busy.code, "thread_op_busy");
  assert.equal(engine.activeOps.size, 1);
  engine.releaseOperation(held.opId);
  const stopped = engine.stopThread({ generation: "gen-1", tgid: 1000, tid: 1001, incarnation: 1 });
  assert.equal(stopped.ok, true);
  assert.equal(engine.activeOps.size, 0);
});

test("duplicate group-stop and group-exit produce one client result and code", () => {
  const engine = new SupervisorEngine();
  setupWeb(engine);
  const stop1 = engine.ingestEvent({ kind: "group-stop", tgid: 1000, incarnation: 1, seq: "gs", eventId: "gs" });
  const stop2 = engine.ingestEvent({ kind: "group-stop", tgid: 1000, incarnation: 1, seq: "gs", eventId: "gs" });
  assert.equal(stop1.applied, true);
  assert.equal(stop2.deduped, true);
  assert.equal(engine.clients.get("alpha").stats.byKind["group-stop"], 1);

  const exit1 = engine.ingestEvent({ kind: "group-exit", tgid: 1000, incarnation: 1, code: 77, seq: "ge", eventId: "ge" });
  const exit2 = engine.ingestEvent({ kind: "group-exit", tgid: 1000, incarnation: 1, code: 77, seq: "ge", eventId: "ge" });
  assert.equal(exit1.applied, true);
  assert.equal(exit2.deduped, true);
  assert.equal(engine.clientExitCodes("alpha").get("1000#1"), 77);
  assert.equal(engine.clients.get("alpha").stats.byKind.exit, 1);
  const drained = engine.drainClient("alpha");
  assert.equal(drained.notifications.filter((n) => n.kind === "exit").length, 1);
  assert.equal(drained.notifications.filter((n) => n.kind === "group-stop").length, 1);
});

test("takeover supersedes old attachments and resumes stopped threads", () => {
  const engine = new SupervisorEngine();
  setupWeb(engine);
  engine.ingestEvent({ kind: "group-stop", tgid: 1000, incarnation: 1, seq: "gs", eventId: "gs" });
  engine.fenceGeneration("gen-1");
  engine.startSupervisor({ generation: "gen-2" });
  const takeover = engine.takeoverGroup({ generation: "gen-2", tgid: 1000, incarnation: 1, policy: "resume" });
  assert.equal(takeover.ok, true);
  assert.equal(takeover.attached, 2);
  assert.equal(takeover.resumed, 2);
  assert.ok(takeover.durationMs <= 2000);
  assert.equal(engine.threads.get("1000:1000#1").ownerGeneration, "gen-2");
  assert.equal(engine.threads.get("1000:1001#1").state, "running");
  assert.equal(engine.attachments.values().filter((a) => a.generation === "gen-1" && a.state === "active").length, 0);
  assert.equal(engine.checkInvariants().ok, true);
});

test("explicit abandon detaches all threads and keeps them running", () => {
  const engine = new SupervisorEngine();
  engine.startSupervisor({ generation: "gen-1" });
  engine.registerProcess({ tgid: 4000, incarnation: 1, threads: [4000, 4001] });
  engine.attach({ generation: "gen-1", tgid: 4000, tid: 4000, incarnation: 1 });
  engine.attach({ generation: "gen-1", tgid: 4000, tid: 4001, incarnation: 1 });
  engine.fenceGeneration("gen-1");
  engine.startSupervisor({ generation: "gen-2" });
  const abandon = engine.abandonGroup({ generation: "gen-2", tgid: 4000, incarnation: 1 });
  assert.equal(abandon.ok, true);
  assert.equal(abandon.detached, 2);
  assert.equal(engine.groups.get("4000#1").ownership, "abandoned");
  for (const tid of [4000, 4001]) {
    const thread = engine.threads.get(`4000:${tid}#1`);
    assert.equal(thread.state, "running");
    assert.equal(thread.ownerGeneration, null);
  }
  assert.equal(engine.checkInvariants().ok, true);
});

test("invariants catch a restart that fences old gen without reconciliation", () => {
  const engine = new SupervisorEngine();
  setupWeb(engine);
  engine.stopThread({ generation: "gen-1", tgid: 1000, tid: 1001, incarnation: 1 });
  engine.fenceGeneration("gen-1");
  const result = engine.checkInvariants();
  assert.equal(result.ok, false);
  const codes = result.violations.map((v) => v.code);
  assert.ok(codes.includes("active_attachment_belongs_to_fenced_generation"));
  assert.ok(codes.includes("stopped_thread_without_active_owner"));
});

test("memory snapshot exposes all five task-named bounded registries", () => {
  const engine = new SupervisorEngine();
  const memory = engine.memorySnapshot();
  const names = memory.registries.map((r) => r.name);
  for (const required of ["attachments", "pendingSignals", "stopEvents", "threadGroups", "exitNotices"]) {
    assert.ok(names.includes(required), `missing registry ${required}`);
  }
  assert.equal(memory.allWithinLimits, true);
});

test("queued signal is consumed by resume and counted once delivered", () => {
  const engine = new SupervisorEngine();
  setupWeb(engine);
  engine.stopThread({ generation: "gen-1", tgid: 1000, tid: 1000, incarnation: 1 });
  const queued = engine.injectSignal({ generation: "gen-1", tgid: 1000, tid: 1000, incarnation: 1, signal: 10 });
  assert.equal(queued.ok, true);
  const resumed = engine.resumeThread({ generation: "gen-1", tgid: 1000, tid: 1000, incarnation: 1 });
  assert.equal(resumed.deliveredSignal, 10);
  assert.equal(engine.metrics.signalsDelivered, 1);
});
