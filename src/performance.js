import { THRESHOLDS, CAPS } from "./config.js";
import { mulberry32, summarizeSamples, round6, measureSync } from "./identity.js";
import { SupervisorEngine } from "./engine.js";

// Deterministic paired latency/throughput model.
//
// Baseline: one stable supervisor generation services a fixed mix of attach,
// stop, kernel-event and resume/signal operations on a fixed thread fleet.
// Treated: the same workload (same seeded jitter draws) plus a rolling restart
// at the midpoint: generation guards, identity checks, dedup lookups and a
// full takeover reconciliation. The model keeps real cost accounting in
// microseconds so the 0.75 throughput floor and 1.15 P99 ceiling are gates on
// computed numbers rather than constants.
export function runDeterministicSlo(options = {}) {
  const quick = Boolean(options.quick);
  const cfg = options.config ?? THRESHOLDS.slo;
  const groups = cfg.groups;
  const threadsPerGroup = cfg.threadsPerGroup;
  const opsPerThread = quick ? cfg.quickOpsPerThread : cfg.opsPerThread;
  const threadCount = groups * threadsPerGroup;
  const totalOps = threadCount * opsPerThread;
  const costs = cfg.costUs;

  const baselineRng = mulberry32(cfg.seed);
  const treatedRng = mulberry32(cfg.seed); // paired: identical jitter sequence

  function jitterUs(rng) {
    // Bounded log-normal-ish jitter around jitterMeanUs.
    const uniform = rng();
    const shaped = Math.pow(uniform, 1.7);
    return cfg.jitterMeanUs + (shaped - 0.35) * cfg.jitterSpreadUs * 2;
  }

  function runArm({ treated }) {
    const rng = treated ? treatedRng : baselineRng;
    const latencies = [];
    let busyUs = 0;
    let opIndex = 0;

    for (let groupIndex = 0; groupIndex < groups; groupIndex += 1) {
      for (let threadIndex = 0; threadIndex < threadsPerGroup; threadIndex += 1) {
        // One attach per thread (amortized over the whole workload).
        const attachJitter = jitterUs(rng) * 0.25;
        const attachLatency = costs.attach + attachJitter + (treated ? costs.guard : 0);
        latencies.push(attachLatency);
        busyUs += attachLatency;

        for (let op = 0; op < opsPerThread; op += 1) {
          const cycle = op % 4;
          let baseCost;
          let kind;
          if (cycle === 0) {
            kind = "stop";
            baseCost = costs.stop;
          } else if (cycle === 1) {
            kind = "event";
            baseCost = costs.event;
          } else if (cycle === 2) {
            kind = "resume";
            baseCost = costs.resume;
          } else {
            kind = "signal";
            baseCost = costs.signal;
          }
          const jitter = jitterUs(rng);
          // Safe engine adds a generation/identity/dedup guard to every op.
          const guard = treated ? costs.guard + (kind === "event" ? costs.guard * 0.5 : 0) : 0;
          const latency = baseCost + jitter + guard;
          latencies.push(latency);
          busyUs += latency;
          opIndex += 1;
        }
      }
    }

    let recoveryMs = 0;
    if (treated) {
      // Rolling restart mid-workload: fixed supervisor handoff plus per-thread
      // takeover reconciliation (attach validation + stop reconciliation).
      const takeoverUs = threadCount * costs.takeoverThread
        + threadCount * costs.attach * 0.12;
      recoveryMs = costs.restartFixedMs + takeoverUs / 1000;
      // Recovery is service downtime that reduces target throughput.
      busyUs += recoveryMs * 1000;
    }

    const summary = summarizeSamples(latencies);
    // Throughput over the modeled service timeline (ops including the initial
    // attaches; recovery downtime included for the treated arm).
    const completedOps = latencies.length;
    const wallSeconds = busyUs / 1_000_000;
    const throughputOpsPerSec = completedOps / wallSeconds;
    return {
      completedOps,
      wallSeconds: round6(wallSeconds),
      throughputOpsPerSec: round6(throughputOpsPerSec),
      latencyUs: {
        p50: round6(summary.p50),
        p95: round6(summary.p95),
        p99: round6(summary.p99),
        max: round6(summary.max),
        mean: round6(summary.mean),
      },
      recoveryMs: round6(recoveryMs),
    };
  }

  const baseline = runArm({ treated: false });
  const treated = runArm({ treated: true });
  const throughputRatio = treated.throughputOpsPerSec / baseline.throughputOpsPerSec;
  const p99Ratio = treated.latencyUs.p99 / baseline.latencyUs.p99;
  const recoveryDeadlineMs = THRESHOLDS.recoveryDeadlineMs;

  const gates = {
    throughput: throughputRatio >= THRESHOLDS.throughputFloorRatio,
    p99: p99Ratio <= THRESHOLDS.p99MaxRatio,
    recovery: treated.recoveryMs <= recoveryDeadlineMs,
  };

  return {
    ok: Object.values(gates).every(Boolean),
    quick,
    workload: { groups, threadsPerGroup, threadCount, opsPerThread, totalOps },
    thresholds: {
      throughputFloorRatio: THRESHOLDS.throughputFloorRatio,
      p99MaxRatio: THRESHOLDS.p99MaxRatio,
      recoveryDeadlineMs,
    },
    baseline,
    treated,
    ratios: {
      throughputRatio: round6(throughputRatio),
      p99Ratio: round6(p99Ratio),
      recoveryRatioToDeadline: round6(treated.recoveryMs / recoveryDeadlineMs),
    },
    gates,
  };
}

// Real in-process probe of the actual engine hot path (not the cost model).
// Runs attach -> rolling restart/takeover -> guarded stop/resume cycles and
// measures wall time and per-op latency with performance.now().
export function runEngineProbe(options = {}) {
  const quick = Boolean(options.quick);
  const cfg = THRESHOLDS.probe;
  const groups = cfg.groups;
  const threadsPerGroup = cfg.threadsPerGroup;
  const opCount = quick ? cfg.quickOps : cfg.ops;

  const engine = new SupervisorEngine({
    caps: {
      ...CAPS,
      // Takeover retains the previous generation's superseded attachment
      // records as bounded stale state, so budget both generations.
      attachments: { ...CAPS.attachments, maxEntries: groups * threadsPerGroup * 2 + 16 },
      threads: { ...CAPS.threads, maxEntries: groups * threadsPerGroup + 8 },
    },
  });

  engine.startSupervisor({ generation: "gen-1" });
  const targets = [];
  for (let g = 0; g < groups; g += 1) {
    const tgid = 7000 + g;
    const threads = [];
    for (let t = 0; t < threadsPerGroup; t += 1) threads.push(tgid * 10 + t);
    engine.registerProcess({ tgid, incarnation: 1, name: `probe-${g}`, threads });
    targets.push({ tgid, threads });
    for (const tid of threads) {
      const attached = engine.attach({ generation: "gen-1", tgid, tid, incarnation: 1, requestId: `probe-att-${tgid}-${tid}` });
      if (!attached.ok) throw new Error(`probe attach failed: ${JSON.stringify(attached)}`);
      const resumed = engine.resumeThread({ generation: "gen-1", tgid, tid, incarnation: 1 });
      if (!resumed.ok) throw new Error(`probe initial resume failed: ${JSON.stringify(resumed)}`);
    }
  }

  const restart = engine.rollingRestart({
    oldGeneration: "gen-1",
    newGeneration: "gen-2",
    groups: targets.map((target) => ({ tgid: target.tgid, incarnation: 1, policy: "resume" })),
  });
  if (!restart.ok) throw new Error(`probe restart failed: ${JSON.stringify(restart)}`);

  const rng = mulberry32(0x5eed1234);
  const latencySamplesMs = [];
  let failures = 0;
  let guarded = 0;
  const startedAt = performanceNow();

  // Each probe iteration is a valid stop->resume pair on one chosen thread,
  // matching the real supervisor operation lane (a resume only follows a
  // stop collected from the kernel).
  for (let i = 0; i < opCount; i += 1) {
    const target = targets[i % targets.length];
    const tid = target.threads[Math.floor(rng() * target.threads.length)];
    const stopMeasured = measureSync(() =>
      engine.stopThread({ generation: "gen-2", tgid: target.tgid, tid, incarnation: 1 }));
    latencySamplesMs.push(stopMeasured.durationMs);
    guarded += 1;
    if (!stopMeasured.result.ok) {
      failures += 1;
      if (failures <= 3) console.error("probe stop failure", stopMeasured.result);
    }
    const resumeMeasured = measureSync(() =>
      engine.resumeThread({ generation: "gen-2", tgid: target.tgid, tid, incarnation: 1 }));
    latencySamplesMs.push(resumeMeasured.durationMs);
    guarded += 1;
    if (!resumeMeasured.result.ok) {
      failures += 1;
      if (failures <= 3) console.error("probe resume failure", resumeMeasured.result);
    }
  }
  const elapsedMs = performanceNow() - startedAt;

  const summary = summarizeSamples(latencySamplesMs);
  const invariants = engine.checkInvariants();
  const throughputOpsPerSec = guarded / (elapsedMs / 1000);
  const gates = {
    noFailures: failures === 0,
    invariants: invariants.ok,
    recoveryDeadline: restart.withinDeadline,
    p99Budget: summary.p99 <= cfg.p99BudgetMs,
  };

  return {
    ok: Object.values(gates).every(Boolean),
    quick,
    rounds: [
      {
        guarded: {
          messages: guarded,
          elapsedMs: round6(elapsedMs),
          throughputOpsPerSec: round6(throughputOpsPerSec),
          latencyMs: {
            p50: round6(summary.p50),
            p95: round6(summary.p95),
            p99: round6(summary.p99),
            max: round6(summary.max),
          },
          totalFailures: failures,
        },
        switch: { durationMs: restart.recoveryMs, withinDeadline: restart.withinDeadline },
      },
    ],
    aggregate: {
      totalOperations: guarded,
      totalFailures: failures,
      maxSwitchDurationMs: restart.recoveryMs,
      pooledGuardedLatency: { p99Ms: round6(summary.p99), p50Ms: round6(summary.p50), maxMs: round6(summary.max) },
      throughputOpsPerSec: round6(throughputOpsPerSec),
      invariantsOk: invariants.ok,
    },
    gates,
    memory: engine.memorySnapshot(),
  };
}

function performanceNow() {
  // Indirection keeps the probe usable in any Node ESM context.
  return globalThis.performance.now();
}
