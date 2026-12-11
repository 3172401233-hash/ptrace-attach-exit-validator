import fs from "node:fs";
import path from "node:path";
import { runScenario } from "./script-runner.js";
import { ScenarioError } from "./errors.js";

export function loadScenarioFile(file) {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) {
    throw new ScenarioError(`scenario file not found: ${resolved}`, { file: resolved });
  }
  const raw = fs.readFileSync(resolved, "utf8");
  let spec;
  try {
    spec = JSON.parse(raw);
  } catch (error) {
    throw new ScenarioError(`scenario file is not valid JSON: ${error.message}`, { file: resolved });
  }
  return { spec, file: resolved };
}

export async function runScenarioFile(file, options = {}) {
  const { spec, file: resolved } = loadScenarioFile(file);
  const result = runScenario(spec, options);
  return { ...result, file: resolved };
}

// JSON.stringify replacer that keeps reports free of live engine handles.
export function reportReplacer(key, value) {
  if (key === "engine") return undefined;
  if (value instanceof Map) return Object.fromEntries(value);
  return value;
}

export function stringifyReport(report) {
  return JSON.stringify(report, reportReplacer, 2);
}
