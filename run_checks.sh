#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

echo "== syntax check =="
node --check validate.js
while IFS= read -r -d '' file; do
  node --check "$file"
done < <(find src test -type f -name '*.js' -print0)

echo "== node:test =="
npm test --silent

echo "== example scenario replay (strict) =="
node validate.js validate examples/rolling-restart-scenario.json --strict > /tmp/ptrace-example-replay.json
node --input-type=module - <<'NODE'
import fs from "node:fs";
const report = JSON.parse(fs.readFileSync("/tmp/ptrace-example-replay.json", "utf8"));
if (!report.ok || report.passedAsserts !== report.assertCount || report.invariants.ok !== true) {
  console.error("example replay failed", report.failures);
  process.exit(1);
}
if (report.slo.gates.throughput !== true || report.slo.gates.p99 !== true) {
  console.error("example SLO gates failed", report.slo.gates, report.slo.ratios);
  process.exit(1);
}
console.log(`example replay PASS asserts=${report.passedAsserts}/${report.assertCount} deduped=${report.metrics.eventsDeduped} throughputRatio=${report.slo.ratios.throughputRatio} p99Ratio=${report.slo.ratios.p99Ratio}`);
NODE

echo "== quick acceptance =="
node validate.js acceptance --quick --output artifacts/acceptance-quick.json > /tmp/ptrace-accept-quick.log

echo "== full acceptance =="
node validate.js acceptance --output artifacts/acceptance-report.json > /tmp/ptrace-accept-full.log

node --input-type=module - <<'NODE'
import fs from "node:fs";
for (const file of ["artifacts/acceptance-quick.json", "artifacts/acceptance-report.json"]) {
  const report = JSON.parse(fs.readFileSync(file, "utf8"));
  const failedGates = Object.entries(report.gates).filter(([, passed]) => !passed).map(([name]) => name);
  const failedCampaign = report.campaign.checks.filter((check) => !check.passed).map((check) => check.name);
  const failedResources = report.resourceBudget.checks.filter((check) => !check.passed).map((check) => check.name);
  if (!report.ok || failedGates.length || failedCampaign.length || failedResources.length) {
    console.error(`${file} gate failure`, { ok: report.ok, failedGates, failedCampaign, failedResources });
    process.exit(1);
  }
  console.log(`${file} PASS campaign=${report.summary.campaignChecks} resources=${report.summary.resourceChecks} legacy=${report.summary.legacyChecks} gates=${Object.keys(report.gates).length} memory=${report.summary.memoryTotalEntries}entries/${report.summary.memoryTotalBytes}B throughput=${report.summary.throughputRatio} p99=${report.summary.p99Ratio} recovery=${report.summary.maxObservedRecoveryMs}ms`);
}
NODE

echo "== real kernel ptrace smoke (optional, skips without ptrace) =="
if command -v python3 >/dev/null 2>&1; then
  set +e
  timeout 25 python3 tools/real_ptrace_smoke.py --output artifacts/real-ptrace-smoke.json > /tmp/ptrace-smoke.log 2>&1
  smoke_code=$?
  set -e
  if [ "$smoke_code" -eq 2 ]; then
    echo "real ptrace smoke SKIPPED (ptrace unavailable in this environment)"
  elif [ "$smoke_code" -ne 0 ]; then
    cat /tmp/ptrace-smoke.log
    echo "real ptrace smoke failed (exit $smoke_code)"
    exit 1
  else
    node --input-type=module - <<'NODE'
import fs from "node:fs";
const report = JSON.parse(fs.readFileSync("artifacts/real-ptrace-smoke.json", "utf8"));
if (!report.ok) {
  console.error("real ptrace smoke report not ok", report);
  process.exit(1);
}
console.log(`real ptrace smoke PASS checks=${report.checks.length} sequenceMs=${report.observations.sequenceMs}`);
NODE
  fi
else
  echo "python3 not found; skipping real ptrace smoke"
fi

echo "All checks passed."
