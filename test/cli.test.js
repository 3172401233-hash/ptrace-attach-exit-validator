import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "validate.js");

function runCli(args) {
  return execFileSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("demo command runs the campaign and reports success", () => {
  const output = runCli(["demo", "--quick"]);
  assert.match(output, /Campaign: \d+\/\d+ checks passed; ok=true/);
  assert.match(output, /PASS  late_resume_stale_incarnation_rejected_by_identity/);
});

test("acceptance command writes a passing report with all gates true", () => {
  const outputPath = path.join(os.tmpdir(), `ptrace-acceptance-${process.pid}.json`);
  try {
    const output = runCli(["acceptance", "--quick", "--output", outputPath]);
    assert.match(output, /Acceptance ok=true/);
    const report = JSON.parse(fs.readFileSync(outputPath, "utf8"));
    assert.equal(report.ok, true);
    for (const passed of Object.values(report.gates)) assert.equal(passed, true);
  } finally {
    fs.rmSync(outputPath, { force: true });
  }
});

test("validate command replays the shipped example strictly as JSON", () => {
  const output = runCli(["validate", "examples/rolling-restart-scenario.json", "--strict"]);
  const report = JSON.parse(output);
  assert.equal(report.ok, true);
  assert.equal(report.assertCount, 68);
  assert.equal(report.invariants.ok, true);
});

test("unknown command exits with code 2", () => {
  assert.throws(() => runCli(["nope"]), (error) => error.status === 2);
});
