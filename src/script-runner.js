import { SupervisorEngine } from "./engine.js";
import { runDeterministicSlo } from "./performance.js";
import { ScenarioError } from "./errors.js";

const REGISTRY_ENGINE_PROP = Object.freeze({
  traceeThreads: "threads",
  threads: "threads",
  threadGroups: "groups",
  groupRelations: "groups",
  attachments: "attachments",
  pendingSignals: "pendingSignals",
  stopEvents: "stopEvents",
  exitNotices: "exitNotices",
  eventDedup: "dedup",
  clientNotifications: "notifications",
  opAudit: "audit",
});

function deepSubset(actual, expected) {
  if (expected === undefined) return true;
  if (expected === null || typeof expected !== "object") {
    return actual === expected;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return false;
    return expected.every((item, index) => deepSubset(actual[index], item));
  }
  if (actual === null || typeof actual !== "object") return false;
  return Object.entries(expected).every(([key, value]) => deepSubset(actual[key], value));
}

function compareNumber(actual, operator, expected) {
  switch (operator) {
    case "<": return actual < expected;
    case "<=": return actual <= expected;
    case ">": return actual > expected;
    case ">=": return actual >= expected;
    case "==":
    case "=": return actual === expected;
    case "!=": return actual !== expected;
    default: return false;
  }
}

function resolvePath(source, path) {
  return path.split(".").reduce((current, part) => (current === undefined || current === null ? undefined : current[part]), source);
}

export function evaluatePredicate(predicate, ctx) {
  const { engine, last, drains } = ctx;
  const p = predicate ?? {};
  const fail = (detail) => ({ passed: false, detail });
  const pass = (detail) => ({ passed: true, detail });

  switch (p.type) {
    case "last": {
      const passed = deepSubset(last, p.match ?? {});
      return passed ? pass(`last result matches ${JSON.stringify(p.match ?? {})}`)
        : fail(`last result ${JSON.stringify(last)} does not match ${JSON.stringify(p.match ?? {})}`);
    }
    case "last_code": {
      const code = last?.code ?? (last?.ok ? null : "unexpected");
      return code === p.code
        ? pass(`last rejection code=${p.code}`)
        : fail(`expected last code ${p.code}, got ${code} (last=${JSON.stringify(last)})`);
    }
    case "last_ok": {
      return last?.ok === true ? pass("last operation succeeded") : fail(`last operation not ok: ${JSON.stringify(last)}`);
    }
    case "thread": {
      const tk = `${p.tgid}:${p.tid}#${p.incarnation}`;
      const thread = engine.threads.get(tk);
      if (!thread) return fail(`thread ${tk} not found`);
      const constraints = {};
      for (const field of ["state", "stopKind", "ownerGeneration", "attachmentId", "reaped", "exitCode"]) {
        if (p[field] !== undefined) constraints[field] = p[field];
      }
      return deepSubset(thread, constraints)
        ? pass(`thread ${tk} matches ${JSON.stringify(constraints)}`)
        : fail(`thread ${tk} is ${JSON.stringify({ state: thread.state, stopKind: thread.stopKind, ownerGeneration: thread.ownerGeneration, reaped: thread.reaped })}; expected ${JSON.stringify(constraints)}`);
    }
    case "group": {
      const gk = `${p.tgid}#${p.incarnation}`;
      const group = engine.groups.get(gk);
      if (!group) return fail(`group ${gk} not found`);
      const constraints = {};
      for (const field of ["state", "currentGeneration", "ownership", "exitCode", "abandonedBy", "groupStopSeq"]) {
        if (p[field] !== undefined) constraints[field] = p[field];
      }
      return deepSubset(group, constraints)
        ? pass(`group ${gk} matches ${JSON.stringify(constraints)}`)
        : fail(`group ${gk} is ${JSON.stringify({ state: group.state, currentGeneration: group.currentGeneration, ownership: group.ownership, exitCode: group.exitCode })}; expected ${JSON.stringify(constraints)}`);
    }
    case "attachment_count": {
      const attachments = engine.attachments.values().filter((attachment) => {
        if (p.generation !== undefined && attachment.generation !== p.generation) return false;
        if (p.tgid !== undefined && attachment.tgid !== p.tgid) return false;
        if (p.incarnation !== undefined && attachment.incarnation !== p.incarnation) return false;
        if (p.state !== undefined && attachment.state !== p.state) return false;
        return true;
      });
      const actual = attachments.length;
      return actual === p.equals
        ? pass(`attachment count=${actual} for filter ${JSON.stringify({ generation: p.generation, tgid: p.tgid, state: p.state })}`)
        : fail(`attachment count=${actual}, expected ${p.equals}`);
    }
    case "registry": {
      const prop = REGISTRY_ENGINE_PROP[p.registry] ?? p.registry;
      const store = engine[prop];
      if (!store || typeof store.snapshot !== "function") return fail(`unknown registry ${p.registry}`);
      const snapshot = store.snapshot();
      const actual = p.field ? snapshot[p.field] : snapshot.entries;
      const ok = p.equals !== undefined ? actual === p.equals
        : p.min !== undefined ? actual >= p.min
        : p.max !== undefined ? actual <= p.max
        : true;
      return ok ? pass(`registry ${p.registry}.${p.field ?? "entries"}=${actual}`)
        : fail(`registry ${p.registry}.${p.field ?? "entries"}=${actual} expected ${JSON.stringify({ equals: p.equals, min: p.min, max: p.max })}`);
    }
    case "client_exit_code": {
      const codes = engine.clientExitCodes(p.client);
      const key = p.groupKey ?? `${p.tgid}#${p.incarnation}`;
      const actual = codes.get(key);
      return actual === p.code
        ? pass(`client ${p.client} exit code for ${key}=${actual}`)
        : fail(`client ${p.client} exit code for ${key}=${JSON.stringify(actual)}, expected ${p.code}; ledger=${JSON.stringify(Object.fromEntries(codes))}`);
    }
    case "client_stat": {
      const client = engine.clients.get(p.client);
      if (!client) return fail(`unknown client ${p.client}`);
      const source = {
        notifications: client.stats.notifications,
        byKind: client.stats.byKind,
        exitCodes: Object.fromEntries(client.stats.exitCodes),
      };
      const actual = resolvePath(source, p.path);
      const ok = p.equals !== undefined ? actual === p.equals
        : p.min !== undefined ? actual >= p.min
        : p.max !== undefined ? actual <= p.max
        : true;
      return ok ? pass(`client ${p.client}.${p.path}=${actual}`)
        : fail(`client ${p.client}.${p.path}=${JSON.stringify(actual)} expected ${JSON.stringify({ equals: p.equals, min: p.min, max: p.max })}`);
    }
    case "drain_count": {
      const drain = drains.get(p.client);
      if (!drain?.ok) return fail(`no successful drain recorded for client ${p.client}`);
      const count = drain.notifications.filter((notice) => notice.kind === p.kind || notice.noticeType === p.kind).length;
      return count === p.count
        ? pass(`drain(${p.client}) ${p.kind} notifications=${count}`)
        : fail(`drain(${p.client}) ${p.kind} notifications=${count}, expected ${p.count}`);
    }
    case "traffic": {
      const group = engine.groups.get(`${p.tgid}#${p.incarnation}`);
      if (!group) return fail(`group ${p.tgid}#${p.incarnation} not found`);
      const actual = group.trafficProgress;
      const ok = p.progress !== undefined ? actual === p.progress : actual >= (p.gte ?? 0);
      return ok ? pass(`traffic ${p.tgid}#${p.incarnation} progress=${actual}`)
        : fail(`traffic progress=${actual}, expected gte ${p.gte ?? p.progress}`);
    }
    case "invariants": {
      const result = engine.checkInvariants();
      return result.ok ? pass("engine invariants hold")
        : fail(`invariant violations: ${JSON.stringify(result.violations)}`);
    }
    case "metric": {
      const source = {
        recoveryMs: engine.metrics.maxRecoveryMs,
        clockMs: engine.clockMs,
        activeOpCount: engine.activeOps.size,
        threadCount: engine.threads.size,
        groupCount: engine.groups.size,
        ...engine.metrics,
      };
      const actual = resolvePath(source, p.path);
      const ok = compareNumber(Number(actual), p.operator ?? "<=", p.value);
      return ok ? pass(`metric ${p.path}=${actual} ${p.operator ?? "<="} ${p.value}`)
        : fail(`metric ${p.path}=${actual} not ${p.operator ?? "<="} ${p.value}`);
    }
    case "recovery_deadline": {
      const limit = p.maxMs ?? 2000;
      const actual = engine.metrics.maxRecoveryMs;
      return actual <= limit ? pass(`max takeover/abandon wall time ${actual.toFixed(3)}ms <= ${limit}ms`)
        : fail(`recovery wall time ${actual}ms exceeds ${limit}ms`);
    }
    case "no_stopped_threads": {
      const stopped = engine.stateSummary().stoppedThreads;
      return stopped.length === 0 ? pass("no thread remains stopped at end of scenario")
        : fail(`threads still stopped: ${JSON.stringify(stopped)}`);
    }
    case "no_zombies": {
      const summary = engine.stateSummary();
      const ok = summary.unreapedThreads.length === 0 && summary.unreapedGroups.length === 0;
      return ok ? pass("all exited threads and groups reaped")
        : fail(`zombies threads=${JSON.stringify(summary.unreapedThreads)} groups=${JSON.stringify(summary.unreapedGroups)}`);
    }
    default:
      return fail(`unknown predicate type ${p.type}`);
  }
}

function dispatchStep(step, engine, ctx) {
  switch (step.op) {
    case "clock":
      if (step.at !== undefined) engine.setClock(step.at);
      if (step.ms !== undefined) engine.advance(step.ms);
      return { ok: true };
    case "tick":
      engine.advance(step.ms ?? 1);
      return { ok: true };
    case "supervisor.start":
      return engine.startSupervisor(step);
    case "supervisor.fence":
      return engine.fenceGeneration(step.generation, step.reason);
    case "client.add":
      engine.addClient(step.id, step.subscriptions ?? ["*"]);
      return { ok: true, clientId: step.id };
    case "client.subscribe":
      engine.subscribeClient(step.client, step.groupKey);
      return { ok: true };
    case "client.drain": {
      const result = engine.drainClient(step.client);
      ctx.drains.set(step.client, result);
      return result;
    }
    case "process.register":
      return engine.registerProcess(step.process ?? step);
    case "process.reuse":
      return engine.reusePid(step);
    case "attach":
      return engine.attach(step);
    case "op.hold": {
      const result = engine.holdOperation(step);
      if (result.ok) ctx.heldOpId = result.opId;
      return result;
    }
    case "op.release":
      return engine.releaseOperation(step.opId ?? ctx.heldOpId);
    case "stop":
      return engine.stopThread(step);
    case "resume":
      return engine.resumeThread(step);
    case "inject-signal":
      return engine.injectSignal(step);
    case "detach":
      return engine.detachThread(step);
    case "kernel.event":
      return engine.ingestEvent(step.event ?? step);
    case "reap":
      return engine.reap(step);
    case "traffic.tick":
      return engine.tickTraffic(step);
    case "takeover":
      return engine.takeoverGroup(step);
    case "abandon":
      return engine.abandonGroup(step);
    case "restart":
      return engine.rollingRestart(step);
    case "assert":
      return { ok: true, assertStep: true };
    default:
      throw new ScenarioError(`unknown script op '${step.op}'`, { step });
  }
}

export function runScenario(spec, options = {}) {
  if (!spec || typeof spec !== "object") throw new ScenarioError("scenario must be a JSON object");
  const engine = new SupervisorEngine({
    caps: spec.config?.caps ?? options.caps,
    thresholds: spec.config?.thresholds ?? options.thresholds,
    startMs: spec.startMs,
  });

  for (const client of spec.clients ?? []) {
    engine.addClient(client.id, client.subscriptions ?? ["*"]);
  }
  for (const process of spec.processes ?? []) {
    const result = engine.registerProcess(process);
    if (!result.ok) throw new ScenarioError(`failed to register process ${process.tgid}`, result);
  }

  const ctx = { engine, last: null, drains: new Map(), heldOpId: null };
  const steps = [];
  const asserts = [];
  const failures = [];

  (spec.script ?? []).forEach((step, index) => {
    let result;
    try {
      result = dispatchStep(step, engine, ctx);
    } catch (error) {
      result = { ok: false, status: "threw", code: error.code ?? "threw", message: error.message };
      failures.push({ kind: "thrown_step", index, op: step.op, message: error.message });
    }
    // Assert steps evaluate against the preceding action result; the assert
    // dispatch itself must not replace ctx.last.
    if (step.op !== "assert") ctx.last = result;
    steps.push({
      index,
      op: step.op,
      ok: result?.ok === true,
      code: result?.code ?? null,
      detail: result?.message ?? null,
    });

    if (step.op === "assert") {
      const predicate = step.predicate ?? step.check ?? {};
      const evaluation = evaluatePredicate(predicate, ctx);
      const record = {
        index,
        name: step.name ?? `assert-${index}`,
        passed: evaluation.passed,
        detail: evaluation.detail,
        predicate,
      };
      asserts.push(record);
      if (!record.passed) failures.push({ kind: "assert", name: record.name, detail: record.detail });
    }
  });

  const invariants = engine.checkInvariants();
  if (!invariants.ok) {
    failures.push({ kind: "invariants", violations: invariants.violations });
  }

  const expect = spec.expect ?? {};
  const gateResults = [];
  const addGate = (name, passed, detail) => {
    gateResults.push({ name, passed: Boolean(passed), detail: String(detail) });
    if (!passed) failures.push({ kind: "expect", name, detail });
  };
  if (expect.invariants !== false) addGate("invariants", invariants.ok, invariants.ok ? "all invariants hold" : JSON.stringify(invariants.violations));
  if (expect.noPermanentlyStopped) {
    const stopped = engine.stateSummary().stoppedThreads;
    addGate("no_permanently_stopped", stopped.length === 0, `stopped=${stopped.length}`);
  }
  if (expect.noZombies) {
    const summary = engine.stateSummary();
    addGate("no_zombies", summary.unreapedThreads.length === 0 && summary.unreapedGroups.length === 0,
      `threads=${summary.unreapedThreads.length} groups=${summary.unreapedGroups.length}`);
  }
  if (expect.allCaps !== false) {
    addGate("memory_caps", invariants.ledger.allWithinLimits, "all registries within entry/byte caps");
  }
  if (expect.recoveryDeadlineMs !== undefined) {
    addGate(
      "recovery_deadline",
      engine.metrics.maxRecoveryMs <= expect.recoveryDeadlineMs,
      `maxRecoveryMs=${engine.metrics.maxRecoveryMs.toFixed(3)} limit=${expect.recoveryDeadlineMs}`,
    );
  }

  let slo = null;
  if (expect.slo) {
    slo = runDeterministicSlo({ quick: Boolean(options.quick), config: spec.config?.slo });
    addGate("throughput_floor_0_75", slo.gates.throughput,
      `throughputRatio=${slo.ratios.throughputRatio} floor=${expect.slo.throughputFloorRatio ?? 0.75}`);
    addGate("p99_overhead_max_1_15", slo.gates.p99,
      `p99Ratio=${slo.ratios.p99Ratio} max=${expect.slo.p99MaxRatio ?? 1.15}`);
    if (expect.slo.recoveryDeadlineMs !== undefined) {
      addGate("slo_recovery_deadline", slo.gates.recovery, `modeledRecoveryMs=${slo.treated.recoveryMs}`);
    }
  }

  const ok = failures.length === 0 && asserts.every((item) => item.passed);
  return {
    tool: "ptrace-attach-exit-validator",
    name: spec.name ?? "unnamed-scenario",
    description: spec.description ?? "",
    ok,
    strict: Boolean(options.strict),
    stepCount: steps.length,
    executedSteps: steps.filter((step) => step.op !== "assert").length,
    steps,
    assertCount: asserts.length,
    passedAsserts: asserts.filter((item) => item.passed).length,
    asserts,
    gateResults,
    failures,
    invariants: { ok: invariants.ok, violations: invariants.violations },
    summary: engine.stateSummary(),
    memory: invariants.ledger,
    metrics: engine.metrics,
    recoveryMs: engine.metrics.maxRecoveryMs,
    slo,
    engine,
  };
}
