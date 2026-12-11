import { performance } from "node:perf_hooks";

// A Linux PID is only a namespace-local number; it is safe to trust only
// together with an incarnation token (the kernel pid allocation generation,
// equivalent to /proc/<pid>/stat starttime + boot id in a real supervisor).
export function groupKey(tgid, incarnation) {
  return `${tgid}#${incarnation}`;
}

export function threadKey(tgid, tid, incarnation) {
  return `${tgid}:${tid}#${incarnation}`;
}

export function exitNoticeKey(tgid, incarnation) {
  return groupKey(tgid, incarnation);
}

// Deterministic PRNG so paired SLO runs and campaigns are reproducible.
export function mulberry32(seed) {
  let state = seed >>> 0;
  return function nextRandom() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function percentile(sortedAscending, p) {
  if (sortedAscending.length === 0) return 0;
  const clamped = Math.min(1, Math.max(0, p));
  const index = Math.min(
    sortedAscending.length - 1,
    Math.ceil(clamped * sortedAscending.length) - 1,
  );
  return sortedAscending[Math.max(0, index)];
}

export function summarizeSamples(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const count = sorted.length;
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count,
    min: sorted[0] ?? 0,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: sorted[count - 1] ?? 0,
    mean: count ? sum / count : 0,
  };
}

export function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

export function round3(value) {
  return Math.round(value * 1e3) / 1e3;
}

// Synchronous real-wall-clock probe around an engine action.
export function measureSync(action) {
  const started = performance.now();
  const result = action();
  return { result, durationMs: performance.now() - started };
}

export function check(name, passed, detail = "", extra = {}) {
  return { name, passed: Boolean(passed), detail: String(detail), ...extra };
}
