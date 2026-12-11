export class ValidatorError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ValidatorError";
    this.code = code;
    this.details = details;
  }
}

export class ResourceCapacityError extends ValidatorError {
  constructor(registry, details = {}) {
    super(
      "resource_capacity_exceeded",
      `registry '${registry}' exceeded its entry/byte capacity`,
      { registry, ...details },
    );
    this.name = "ResourceCapacityError";
    this.registry = registry;
  }
}

export class ScenarioError extends ValidatorError {
  constructor(message, details = {}) {
    super("bad_scenario", message, details);
    this.name = "ScenarioError";
  }
}

// Protocol-level rejections are normal result envelopes, not exceptions.
export function reject(code, message, details = {}) {
  return { ok: false, accepted: false, status: "rejected", code, message, details };
}

export function accept(payload = {}) {
  return { ok: true, accepted: true, status: "accepted", ...payload };
}
