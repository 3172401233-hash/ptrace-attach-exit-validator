#!/usr/bin/env node
import { runCanonicalCampaign } from "./src/scenario.js";
import { buildAcceptanceReport, writeAcceptanceReport } from "./src/acceptance.js";
import { runScenarioFile, stringifyReport } from "./src/loader.js";
import { TOOL_NAME, VERSION } from "./src/config.js";

function parseFlags(argv) {
  const flags = { quick: false, json: false, write: true, strict: false };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--quick") flags.quick = true;
    else if (arg === "--json") flags.json = true;
    else if (arg === "--no-write") flags.write = false;
    else if (arg === "--strict") flags.strict = true;
    else if (arg === "--output") flags.output = argv[++index];
    else if (arg.startsWith("--output=")) flags.output = arg.slice("--output=".length);
    else positional.push(arg);
  }
  return { flags, positional };
}

function printHelp() {
  console.log(`${TOOL_NAME} v${VERSION}

Zero-dependency deterministic validator for ptrace supervisor rolling restart.

Usage:
  node validate.js demo [--quick] [--json]
  node validate.js acceptance [--quick] [--output artifacts/acceptance-report.json] [--no-write] [--json]
  node validate.js validate <scenario.json> [--strict] [--json]

Examples:
  node validate.js demo
  node validate.js acceptance
  node validate.js validate examples/rolling-restart-scenario.json --strict
`);
}

function printChecks(checks) {
  for (const check of checks) {
    console.log(`${check.passed ? "PASS" : "FAIL"}  ${check.name}  ${check.detail}`);
  }
}

function runDemo(flags) {
  const campaign = runCanonicalCampaign({ quick: flags.quick });
  if (flags.json) {
    console.log(stringifyReport(campaign));
  } else {
    printChecks(campaign.checks);
    console.log(`\nCampaign: ${campaign.passedCount}/${campaign.checkCount} checks passed; ok=${campaign.ok}`);
    console.log(`SLO throughputRatio=${campaign.slo.ratios.throughputRatio} p99Ratio=${campaign.slo.ratios.p99Ratio}; recoveryMs=${campaign.slo.treated.recoveryMs}`);
    console.log(`Memory: ${campaign.evidence.memory.totalEntries} entries / ${campaign.evidence.memory.totalBytes} bytes across ${campaign.evidence.memory.registries.length} registries`);
  }
  return campaign.ok ? 0 : 1;
}

function runAcceptance(flags) {
  const report = buildAcceptanceReport({ quick: flags.quick });
  const output = flags.output ?? (flags.quick
    ? "artifacts/acceptance-quick.json"
    : "artifacts/acceptance-report.json");
  if (flags.write) {
    const resolved = writeAcceptanceReport(report, output);
    console.log(`Wrote ${resolved}`);
  }
  console.log(`Acceptance ok=${report.ok} (campaign ${report.summary.campaignChecks}, resources ${report.summary.resourceChecks}, legacy ${report.summary.legacyChecks})`);
  for (const [name, passed] of Object.entries(report.gates)) {
    console.log(`  ${passed ? "PASS" : "FAIL"}  gate ${name}`);
  }
  console.log(`SLO throughput=${report.summary.throughputRatio} p99=${report.summary.p99Ratio} recovery=${report.summary.maxObservedRecoveryMs}ms; probe ${report.summary.probeOpsPerSec} ops/s p99=${report.summary.probeP99Ms}ms`);
  if (flags.json) console.log(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 1;
}

async function runValidate(positional, flags) {
  const file = positional[0];
  if (!file) {
    printHelp();
    return 2;
  }
  const result = await runScenarioFile(file, { strict: flags.strict });
  if (flags.json || !process.stdout.isTTY) {
    console.log(stringifyReport(result));
  } else {
    for (const assertion of result.asserts) {
      console.log(`${assertion.passed ? "PASS" : "FAIL"}  ${assertion.name}  ${assertion.detail}`);
    }
    for (const gate of result.gateResults) {
      console.log(`${gate.passed ? "PASS" : "FAIL"}  gate ${gate.name}  ${gate.detail}`);
    }
    console.log(`\nScenario ${result.name}: ${result.passedAsserts}/${result.assertCount} asserts; ok=${result.ok}`);
  }
  return result.ok ? 0 : 1;
}

async function main() {
  const { flags, positional } = parseFlags(process.argv.slice(2));
  const command = positional[0];
  if (!command || command === "--help" || command === "-h" || command === "help") {
    printHelp();
    return 0;
  }
  if (command === "demo") return runDemo(flags);
  if (command === "acceptance") return runAcceptance(flags);
  if (command === "validate") return runValidate(positional.slice(1), flags);
  console.error(`Unknown command: ${command}`);
  printHelp();
  return 2;
}

main().then((code) => process.exit(code)).catch((error) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
});
