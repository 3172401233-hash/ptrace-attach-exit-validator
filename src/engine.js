import { CAPS, THRESHOLDS, VIRTUAL_START_MS, REJECTION_CODES as R } from "./config.js";
import { accept, reject } from "./errors.js";
import { BoundedMap, BoundedRing, ledgerSnapshot } from "./bounded.js";
import { groupKey, threadKey, measureSync } from "./identity.js";

const STOP_KINDS = Object.freeze([
  "attach",
  "debug-stop",
  "signal",
  "syscall-entry",
  "syscall-exit",
  "group",
  "exit",
]);

// Authoritative, generation-fenced ptrace supervisor model.
//
// The engine is the single reconciliation authority used by the canonical
// campaign and by the CLI scenario runner. Both rolling-restart generations
// are represented inside it: an old generation keeps its stale attachment
// records (partial attach state) but is fenced, while the new generation either
// takes over every surviving thread or explicitly abandons the group.
export class SupervisorEngine {
  constructor(options = {}) {
    this.caps = options.caps ?? CAPS;
    this.thresholds = options.thresholds ?? THRESHOLDS;
    this.clockMs = options.startMs ?? VIRTUAL_START_MS;

    this.generations = new Map();
    this.activeGenerationId = null;
    this.clients = new Map();

    this.threads = new BoundedMap({ ...this.caps.threads, name: this.caps.threads.name });
    this.groups = new BoundedMap({ ...this.caps.groupRelations, name: this.caps.groupRelations.name });
    this.attachments = new BoundedMap({ ...this.caps.attachments, name: this.caps.attachments.name });
    this.pendingSignals = new BoundedMap({ ...this.caps.pendingSignals, name: this.caps.pendingSignals.name });
    this.stopEvents = new BoundedRing({ ...this.caps.stopEvents, name: this.caps.stopEvents.name });
    this.exitNotices = new BoundedMap({ ...this.caps.exitNotices, name: this.caps.exitNotices.name });
    this.dedup = new BoundedMap({
      ...this.caps.dedupKeys,
      name: this.caps.dedupKeys.name,
      eviction: "lru",
    });
    this.notifications = new BoundedMap({
      ...this.caps.clientNotifications,
      name: this.caps.clientNotifications.name,
    });
    this.audit = new BoundedRing({ ...this.caps.opAudit, name: this.caps.opAudit.name });

    // threadKey -> opId currently holding the per-thread operation gate.
    this.activeOps = new Map();

    this.seq = { att: 0, sig: 0, evt: 0, notification: 0, op: 0, audit: 0 };
    this.metrics = {
      opsAccepted: 0,
      opsRejected: 0,
      eventsApplied: 0,
      eventsDeduped: 0,
      attachmentsCreated: 0,
      attachReplays: 0,
      takeovers: 0,
      abandons: 0,
      reaps: 0,
      notificationsEmitted: 0,
      signalsDelivered: 0,
      signalsDiscardedOnDetach: 0,
      pidReuses: 0,
      capacityRejections: 0,
      maxRecoveryMs: 0,
      rejectionCodes: {},
    };
  }

  setClock(ms) {
    this.clockMs = ms;
    return this.clockMs;
  }

  advance(ms) {
    this.clockMs += ms;
    return this.clockMs;
  }

  _nextId(prefix) {
    this.seq[prefix] += 1;
    return `${prefix}-${this.seq[prefix]}`;
  }

  _audit(entry) {
    this.seq.audit += 1;
    this.audit.push(`audit-${this.seq.audit}`, {
      seq: this.seq.audit,
      at: this.clockMs,
      ...entry,
    });
  }

  _recordRejection(code, context = {}) {
    this.metrics.opsRejected += 1;
    this.metrics.rejectionCodes[code] = (this.metrics.rejectionCodes[code] ?? 0) + 1;
    this._audit({ type: "rejection", code, ...context });
  }

  // ------------------------------------------------------------------
  // Generations (supervisor incarnations across a rolling restart)
  // ------------------------------------------------------------------

  startSupervisor({ generation, id, at } = {}) {
    const generationId = id ?? generation;
    if (!generationId) return reject(R.UNKNOWN_GENERATION, "supervisor generation id required");
    if (at !== undefined) this.clockMs = at;
    const existing = this.generations.get(generationId);
    if (existing) {
      if (existing.status === "active") {
        this.activeGenerationId = generationId;
        return accept({ generation: existing, replayed: true });
      }
      return reject(R.GENERATION_FENCED, `generation ${generationId} was already fenced`, {
        generation: generationId,
      });
    }
    const record = {
      id: generationId,
      label: generation ?? generationId,
      startedAt: this.clockMs,
      status: "active",
      fencedAt: null,
      fenceReason: null,
    };
    this.generations.set(generationId, record);
    this.activeGenerationId = generationId;
    this._audit({ type: "supervisor-start", generation: generationId });
    return accept({ generation: record, replayed: false });
  }

  fenceGeneration(generation, reason = "rolling_restart") {
    const record = this.generations.get(generation);
    if (!record) return reject(R.UNKNOWN_GENERATION, `unknown supervisor generation ${generation}`, { generation });
    if (record.status === "fenced") {
      return accept({ generation: record, replayed: true, fenced: true });
    }
    record.status = "fenced";
    record.fencedAt = this.clockMs;
    record.fenceReason = reason;
    if (this.activeGenerationId === generation) this.activeGenerationId = null;
    this._audit({ type: "supervisor-fence", generation, reason });
    return accept({ generation: record, fenced: true });
  }

  _generationGate(generation) {
    const record = this.generations.get(generation);
    if (!record) {
      return reject(R.UNKNOWN_GENERATION, `unknown supervisor generation ${generation}`, { generation });
    }
    if (record.status !== "active") {
      return reject(
        R.GENERATION_FENCED,
        `supervisor generation ${generation} is fenced and cannot control tracees`,
        { generation, fenceReason: record.fenceReason, fencedAt: record.fencedAt },
      );
    }
    return null;
  }

  // ------------------------------------------------------------------
  // Clients and notifications
  // ------------------------------------------------------------------

  addClient(clientId, subscriptions = ["*"]) {
    if (!clientId) throw new Error("clientId required");
    if (this.clients.has(clientId)) return this.clients.get(clientId);
    const client = {
      id: clientId,
      subscriptions: new Set(subscriptions),
      outbox: new BoundedRing({ ...this.caps.clientOutbox, name: `clientOutbox:${clientId}` }),
      stats: { notifications: 0, byKind: {}, exitCodes: new Map() },
    };
    this.clients.set(clientId, client);
    return client;
  }

  subscribeClient(clientId, groupKeyValue) {
    const client = this.clients.get(clientId) ?? this.addClient(clientId);
    client.subscriptions.add(groupKeyValue);
    return client;
  }

  drainClient(clientId) {
    const client = this.clients.get(clientId);
    if (!client) return reject(R.UNKNOWN_CLIENT, `unknown client ${clientId}`, { clientId });
    const notifications = client.outbox.drain();
    return accept({ clientId, notifications, count: notifications.length });
  }

  clientExitCodes(clientId) {
    const client = this.clients.get(clientId);
    if (!client) return new Map();
    return new Map(client.stats.exitCodes);
  }

  _subscribersFor(groupKeyValue) {
    const targets = [];
    for (const client of this.clients.values()) {
      if (client.subscriptions.has("*") || client.subscriptions.has(groupKeyValue)) {
        targets.push(client);
      }
    }
    return targets;
  }

  _emitNotice(groupKeyValue, notice) {
    const emitted = [];
    for (const client of this._subscribersFor(groupKeyValue)) {
      const notificationId = `n:${client.id}:${notice.dedupKey}`;
      if (this.notifications.has(notificationId)) {
        continue;
      }
      const record = {
        id: notificationId,
        clientId: client.id,
        at: this.clockMs,
        ...notice,
      };
      try {
        this.notifications.set(notificationId, record);
      } catch {
        this.metrics.capacityRejections += 1;
        continue;
      }
      client.outbox.push(notificationId, record, { at: this.clockMs });
      client.stats.notifications += 1;
      client.stats.byKind[notice.kind] = (client.stats.byKind[notice.kind] ?? 0) + 1;
      if (notice.kind === "exit" && notice.groupKey) {
        if (!client.stats.exitCodes.has(notice.groupKey)) {
          client.stats.exitCodes.set(notice.groupKey, notice.code);
        }
      }
      this.metrics.notificationsEmitted += 1;
      emitted.push({ clientId: client.id, notificationId });
    }
    return emitted;
  }

  // ------------------------------------------------------------------
  // Process / thread-group topology and PID incarnation identity
  // ------------------------------------------------------------------

  registerProcess({ tgid, incarnation = 1, name = `pid-${tgid}`, threads = [], at } = {}) {
    if (at !== undefined) this.clockMs = at;
    if (!Number.isInteger(tgid) || tgid <= 0) {
      return reject(R.BAD_SCRIPT, "registerProcess requires a positive integer tgid");
    }
    const gk = groupKey(tgid, incarnation);
    const existingGroup = this.groups.get(gk);
    if (existingGroup) {
      return accept({ group: existingGroup, replayed: true });
    }
    const threadMembers = [];
    for (const tid of threads) {
      const tk = threadKey(tgid, tid, incarnation);
      if (this.threads.has(tk)) continue;
      const thread = {
        key: tk,
        tgid,
        tid,
        incarnation,
        groupKey: gk,
        state: "running",
        stopKind: null,
        stopSignal: null,
        stopSyscall: null,
        ownerGeneration: null,
        attachmentId: null,
        activeOpId: null,
        reaped: false,
        exitCode: null,
        createdAt: this.clockMs,
        updatedAt: this.clockMs,
      };
      try {
        this.threads.set(tk, thread);
      } catch (error) {
        this.metrics.capacityRejections += 1;
        return reject(R.RESOURCE_CAPACITY, error.message, error.details);
      }
      threadMembers.push({ tid, key: tk });
    }
    const group = {
      key: gk,
      tgid,
      incarnation,
      name,
      state: "alive",
      exitCode: null,
      exitEventId: null,
      currentGeneration: null,
      ownership: "unattached",
      groupStopSeq: 0,
      threadMembers,
      trafficProgress: 0,
      createdAt: this.clockMs,
      updatedAt: this.clockMs,
      takeoverDurationMs: 0,
      abandonedBy: null,
    };
    try {
      this.groups.set(gk, group);
    } catch (error) {
      this.metrics.capacityRejections += 1;
      return reject(R.RESOURCE_CAPACITY, error.message, error.details);
    }
    this._audit({ type: "process-register", groupKey: gk, name, threads: threadMembers.length });
    return accept({ group, registeredThreads: threadMembers.length, replayed: false });
  }

  // Model a PID being freed and reallocated to an unrelated new process.
  reusePid({ tgid, fromIncarnation, toIncarnation, name, threads, at } = {}) {
    if (at !== undefined) this.clockMs = at;
    this.metrics.pidReuses += 1;
    const result = this.registerProcess({ tgid, incarnation: toIncarnation, name, threads, at });
    if (result.ok) {
      this._audit({
        type: "pid-reuse",
        tgid,
        fromIncarnation,
        toIncarnation,
        newGroupKey: result.group.key,
      });
    }
    return result;
  }

  // Find the group that currently owns a PID number (kernel allocator view).
  _liveGroupForPid(tgid) {
    const candidates = this.groups
      .values()
      .filter((group) => group.tgid === tgid && group.state !== "reaped")
      .sort((a, b) => b.incarnation - a.incarnation);
    return candidates[0] ?? null;
  }

  // Identity-first resolution: a stale cached pid+incarnation must never be
  // allowed to mutate the unrelated process that recycled the PID.
  _resolveForOperation({ tgid, tid, incarnation }) {
    if (!Number.isInteger(tgid)) return { error: reject(R.BAD_SCRIPT, "integer tgid required") };
    const liveGroup = this._liveGroupForPid(tgid);
    if (incarnation !== undefined && incarnation !== null && liveGroup && liveGroup.incarnation !== incarnation) {
      return {
        error: reject(
          R.IDENTITY_MISMATCH,
          `pid ${tgid} incarnation ${incarnation} no longer exists; pid is owned by incarnation ${liveGroup.incarnation} (${liveGroup.name})`,
          {
            code: R.PID_REUSED,
            pid: tgid,
            requestedIncarnation: incarnation,
            liveIncarnation: liveGroup.incarnation,
            liveGroupKey: liveGroup.key,
            pidReused: true,
          },
        ),
      };
    }
    const gk = groupKey(tgid, incarnation ?? liveGroup?.incarnation ?? 1);
    const group = this.groups.get(gk);
    if (!group) {
      if (liveGroup) {
        return {
          error: reject(R.IDENTITY_MISMATCH, `identity ${gk} does not match live ${liveGroup.key}`, {
            requestedGroupKey: gk,
            liveGroupKey: liveGroup.key,
          }),
        };
      }
      return { error: reject(R.UNKNOWN_TRACEE, `no thread group for pid ${tgid}`, { tgid }) };
    }
    if (tid === undefined || tid === null) return { group, groupKey: gk };
    const tk = threadKey(tgid, tid, group.incarnation);
    const thread = this.threads.get(tk);
    if (!thread) {
      return { error: reject(R.UNKNOWN_THREAD, `no tracee thread ${tk}`, { threadKey: tk }) };
    }
    return { group, thread, threadKey: tk, groupKey: gk };
  }

  tickTraffic({ tgid, incarnation, units = 1 } = {}) {
    const gk = groupKey(tgid, incarnation);
    const group = this.groups.get(gk);
    if (!group) return reject(R.UNKNOWN_TRACEE, `unknown group ${gk}`);
    group.trafficProgress += units;
    group.updatedAt = this.clockMs;
    return accept({ groupKey: gk, progress: group.trafficProgress });
  }

  // ------------------------------------------------------------------
  // Idempotent attach
  // ------------------------------------------------------------------

  attach({ generation, tgid, tid, incarnation, requestId, at } = {}) {
    if (at !== undefined) this.clockMs = at;
    const gateError = this._generationGate(generation);
    if (gateError) {
      this._recordRejection(gateError.code, { generation, tgid, tid });
      return gateError;
    }
    const resolved = this._resolveForOperation({ tgid, tid, incarnation });
    if (resolved.error) {
      this._recordRejection(resolved.error.code, { generation, tgid, tid, incarnation });
      return resolved.error;
    }
    const { group, thread, threadKey: tk } = resolved;

    if (requestId) {
      const requestKey = `request:${requestId}`;
      const cached = this.dedup.get(requestKey);
      if (cached && cached.result) {
        this.metrics.attachReplays += 1;
        return accept({ ...cached.result, replayed: true, idempotentRequest: requestId });
      }
    }

    // Natural idempotency: the same generation already owns a live attachment.
    const existingAttachment = thread.attachmentId
      ? this.attachments.get(thread.attachmentId)
      : null;
    if (
      existingAttachment &&
      existingAttachment.state === "active" &&
      existingAttachment.generation === generation
    ) {
      this.metrics.attachReplays += 1;
      const result = {
        attachmentId: existingAttachment.id,
        threadKey: tk,
        generation,
        status: "already_attached",
        replayed: true,
      };
      if (requestId) this._cacheRequest(requestId, result);
      this._audit({ type: "attach-replay", threadKey: tk, generation });
      return accept(result);
    }

    const attachmentId = this._nextId("att");
    const attachment = {
      id: attachmentId,
      generation,
      groupKey: group.key,
      threadKey: tk,
      tgid,
      tid,
      incarnation: group.incarnation,
      requestId: requestId ?? null,
      state: "active",
      attachedAt: this.clockMs,
      supersededAt: null,
    };
    try {
      this.attachments.set(attachmentId, attachment);
    } catch (error) {
      this.metrics.capacityRejections += 1;
      this._recordRejection(R.ATTACH_CAPACITY, { threadKey: tk, error: error.code });
      return reject(R.ATTACH_CAPACITY, "attach registry is at capacity", error.details);
    }

    // A new tracer handoff supersedes the previous generation's record, but
    // the stale record itself remains in the bounded registry as partial state.
    if (thread.attachmentId) {
      const previous = this.attachments.get(thread.attachmentId);
      if (previous && previous.state === "active") {
        previous.state = "superseded";
        previous.supersededAt = this.clockMs;
      }
    }

    thread.ownerGeneration = generation;
    thread.attachmentId = attachmentId;
    thread.state = "stopped";
    thread.stopKind = "attach";
    thread.stopSignal = null;
    thread.updatedAt = this.clockMs;
    group.currentGeneration = generation;
    group.ownership = "attached";
    group.updatedAt = this.clockMs;

    const stopEvent = this._recordStopEvent({
      kind: "attach",
      groupKey: group.key,
      threadKey: tk,
      tgid,
      tid,
      incarnation: group.incarnation,
      detail: { attachmentId },
    });

    this.metrics.attachmentsCreated += 1;
    const result = {
      attachmentId,
      threadKey: tk,
      generation,
      status: "attached",
      stopEventId: stopEvent.id,
      replayed: false,
    };
    if (requestId) this._cacheRequest(requestId, result);
    this._audit({ type: "attach", attachmentId, threadKey: tk, generation });
    return accept(result);
  }

  _cacheRequest(requestId, result) {
    const key = `request:${requestId}`;
    try {
      this.dedup.set(key, { at: this.clockMs, kind: "request", result }, { at: this.clockMs });
    } catch {
      // Request dedup is best-effort under the LRU cap; natural attachment
      // idempotency still holds.
    }
  }

  // ------------------------------------------------------------------
  // Per-thread operation gate and the four controlled operation kinds
  // ------------------------------------------------------------------

  // Acquire the single in-flight operation slot for a thread. This models the
  // rule that a tracee accepts at most one current-generation stop/resume/
  // signal/detach operation at any instant.
  holdOperation({ generation, kind, tgid, tid, incarnation, requestId, at } = {}) {
    if (at !== undefined) this.clockMs = at;
    const resolved = this._resolveForOperation({ tgid, tid, incarnation });
    if (resolved.error) {
      this._recordRejection(resolved.error.code, { generation, kind, tgid, tid });
      return resolved.error;
    }
    const gateError = this._generationGate(generation);
    if (gateError) {
      this._recordRejection(gateError.code, { generation, kind, tgid, tid });
      return gateError;
    }
    const { thread, threadKey: tk } = resolved;
    if (thread.state === "exited") {
      const code = thread.reaped ? R.TRACEE_REAPED : R.TRACEE_EXITED;
      const error = reject(code, `thread ${tk} has exited`, { threadKey: tk });
      this._recordRejection(code, { generation, kind, threadKey: tk });
      return error;
    }
    if (this.activeOps.has(tk) || thread.activeOpId) {
      const busy = this.activeOps.get(tk);
      const error = reject(R.THREAD_BUSY, `thread ${tk} already has an in-flight operation`, {
        threadKey: tk,
        activeOp: busy ?? thread.activeOpId,
        requestedKind: kind,
      });
      this._recordRejection(R.THREAD_BUSY, { generation, kind, threadKey: tk, activeOp: busy ?? thread.activeOpId });
      return error;
    }
    if (thread.ownerGeneration && thread.ownerGeneration !== generation) {
      const ownerRecord = this.generations.get(thread.ownerGeneration);
      const code = ownerRecord?.status === "fenced" ? R.GENERATION_FENCED : R.NOT_OWNER;
      const error = reject(code, `thread ${tk} is owned by generation ${thread.ownerGeneration}`, {
        threadKey: tk,
        ownerGeneration: thread.ownerGeneration,
      });
      this._recordRejection(code, { generation, kind, threadKey: tk });
      return error;
    }

    const opId = this._nextId("op");
    const op = {
      opId,
      kind,
      generation,
      requestId: requestId ?? null,
      threadKey: tk,
      startedAt: this.clockMs,
    };
    this.activeOps.set(tk, op);
    thread.activeOpId = opId;
    this._audit({ type: "op-hold", opId, kind, threadKey: tk, generation });
    return accept({ op, opId, threadKey: tk });
  }

  releaseOperation(opId) {
    for (const [tk, op] of this.activeOps) {
      if (op.opId === opId) {
        this.activeOps.delete(tk);
        const thread = this.threads.get(tk);
        if (thread && thread.activeOpId === opId) thread.activeOpId = null;
        this._audit({ type: "op-release", opId, threadKey: tk });
        return accept({ opId, threadKey: tk });
      }
    }
    return reject(R.UNKNOWN_THREAD, `unknown operation ${opId}`, { opId });
  }

  _beginControlledOp(params, kind) {
    const held = this.holdOperation({ ...params, kind });
    if (!held.ok) return { error: held };
    return { op: held.op, threadKey: held.threadKey };
  }

  _finishOp(op, thread, outcome) {
    this.activeOps.delete(op.threadKey);
    thread.activeOpId = null;
    this.metrics.opsAccepted += 1;
    this._audit({
      type: "op-complete",
      opId: op.opId,
      kind: op.kind,
      threadKey: op.threadKey,
      generation: op.generation,
      outcome,
    });
    return accept({ opId: op.opId, kind: op.kind, threadKey: op.threadKey, ...outcome });
  }

  stopThread(params = {}) {
    const begun = this._beginControlledOp(params, "stop");
    if (begun.error) return begun.error;
    const { op, threadKey: tk } = begun;
    const thread = this.threads.get(tk);
    thread.state = "stopped";
    thread.stopKind = "debug-stop";
    thread.stopSignal = params.signal ?? null;
    thread.updatedAt = this.clockMs;
    const event = this._recordStopEvent({
      kind: "debug-stop",
      groupKey: thread.groupKey,
      threadKey: tk,
      tgid: thread.tgid,
      tid: thread.tid,
      incarnation: thread.incarnation,
      detail: { opId: op.opId, reason: params.reason ?? null },
    });
    return this._finishOp(op, thread, {
      state: "stopped",
      stopKind: "debug-stop",
      stopEventId: event.id,
    });
  }

  injectSignal(params = {}) {
    const signal = Number(params.signal);
    if (!Number.isInteger(signal) || signal <= 0 || signal > 64) {
      return reject(R.BAD_SCRIPT, "injectSignal requires a valid Linux signal number (1..64)", { signal });
    }
    const begun = this._beginControlledOp(params, "signal");
    if (begun.error) return begun.error;
    const { op, threadKey: tk } = begun;
    const thread = this.threads.get(tk);
    const signalId = this._nextId("sig");
    const pending = {
      id: signalId,
      threadKey: tk,
      groupKey: thread.groupKey,
      tgid: thread.tgid,
      tid: thread.tid,
      incarnation: thread.incarnation,
      signal,
      generation: op.generation,
      requestId: params.requestId ?? null,
      queuedAt: this.clockMs,
      delivered: false,
    };
    try {
      this.pendingSignals.set(signalId, pending);
    } catch (error) {
      this.activeOps.delete(tk);
      thread.activeOpId = null;
      this.metrics.capacityRejections += 1;
      this._recordRejection(R.SIGNAL_QUEUE_FULL, { threadKey: tk, signal });
      return reject(R.SIGNAL_QUEUE_FULL, "pending signal registry is at capacity", error.details);
    }
    return this._finishOp(op, thread, {
      queuedSignalId: signalId,
      signal,
      pendingSignalCount: this._pendingCountFor(tk),
    });
  }

  _pendingCountFor(threadKey) {
    return this.pendingSignals.values().filter((signal) => signal.threadKey === threadKey && !signal.delivered).length;
  }

  resumeThread(params = {}) {
    const begun = this._beginControlledOp(params, "resume");
    if (begun.error) return begun.error;
    const { op, threadKey: tk } = begun;
    const thread = this.threads.get(tk);
    if (thread.state !== "stopped") {
      this.activeOps.delete(tk);
      thread.activeOpId = null;
      this._recordRejection(R.NOT_STOPPED, { threadKey: tk, state: thread.state });
      return reject(R.NOT_STOPPED, `thread ${tk} is ${thread.state}, not stopped`, {
        threadKey: tk,
        state: thread.state,
      });
    }

    let deliveredSignal = params.signal ?? null;
    let deliveredSignalId = null;
    if (deliveredSignal === null || deliveredSignal === undefined) {
      const queued = this.pendingSignals
        .values()
        .filter((signal) => signal.threadKey === tk && !signal.delivered)
        .sort((a, b) => a.queuedAt - b.queuedAt || a.id.localeCompare(b.id))[0];
      if (queued) {
        deliveredSignal = queued.signal;
        deliveredSignalId = queued.id;
        queued.delivered = true;
        this.metrics.signalsDelivered += 1;
      }
    }

    thread.state = "running";
    thread.stopKind = null;
    thread.stopSignal = null;
    thread.stopSyscall = null;
    thread.updatedAt = this.clockMs;

    let deliveryEventId = null;
    if (deliveredSignal !== null) {
      const event = this._recordStopEvent({
        kind: "signal-delivery",
        groupKey: thread.groupKey,
        threadKey: tk,
        tgid: thread.tgid,
        tid: thread.tid,
        incarnation: thread.incarnation,
        detail: { signal: deliveredSignal, signalId: deliveredSignalId },
      });
      deliveryEventId = event.id;
    }

    return this._finishOp(op, thread, {
      state: "running",
      deliveredSignal,
      deliveredSignalId,
      deliveryEventId,
    });
  }

  detachThread(params = {}) {
    const begun = this._beginControlledOp(params, "detach");
    if (begun.error) return begun.error;
    const { op, threadKey: tk } = begun;
    const thread = this.threads.get(tk);

    const attachment = thread.attachmentId ? this.attachments.get(thread.attachmentId) : null;
    if (attachment && attachment.state === "active") {
      attachment.state = "detached";
      attachment.detachedAt = this.clockMs;
    }

    // Signals still queued for a thread we are detaching cannot be injected
    // through the old attachment anymore; account for them explicitly.
    const abandonedSignals = this.pendingSignals
      .values()
      .filter((signal) => signal.threadKey === tk && !signal.delivered);
    for (const signal of abandonedSignals) {
      signal.delivered = true;
      signal.discarded = true;
      this.metrics.signalsDiscardedOnDetach += 1;
    }

    thread.ownerGeneration = null;
    thread.attachmentId = null;
    thread.state = "running";
    thread.stopKind = null;
    thread.stopSignal = null;
    thread.updatedAt = this.clockMs;
    const group = this.groups.get(thread.groupKey);
    if (group && group.currentGeneration === op.generation) {
      const stillOwned = this._threadsOfGroup(group.key).some((candidate) => candidate.ownerGeneration === op.generation);
      if (!stillOwned) {
        group.currentGeneration = null;
        group.ownership = "unattached";
      }
    }
    this._audit({ type: "detach", threadKey: tk, generation: op.generation });
    return this._finishOp(op, thread, {
      state: "running",
      detached: true,
      discardedSignals: abandonedSignals.length,
    });
  }

  _threadsOfGroup(groupKeyValue) {
    return this.threads.values().filter((thread) => thread.groupKey === groupKeyValue);
  }

  // ------------------------------------------------------------------
  // Kernel event ingestion with stable dedup and exact-once notification
  // ------------------------------------------------------------------

  _eventDedupKey(event) {
    if (event.dedupKey) return event.dedupKey;
    const gk = event.groupKey ?? groupKey(event.tgid, event.incarnation ?? 1);
    const scope = event.tid === undefined || event.tid === null ? "group" : `tid-${event.tid}`;
    const sequence = event.seq ?? event.eventId ?? "seq0";
    return `evt:${event.kind}:${gk}:${scope}:${sequence}`;
  }

  _recordStopEvent(payload) {
    const id = this._nextId("evt");
    const record = {
      id,
      at: this.clockMs,
      kind: payload.kind,
      groupKey: payload.groupKey,
      threadKey: payload.threadKey ?? null,
      tgid: payload.tgid,
      tid: payload.tid ?? null,
      incarnation: payload.incarnation,
      signal: payload.detail?.signal ?? null,
      syscall: payload.detail?.syscall ?? null,
      result: payload.detail?.result ?? null,
      code: payload.detail?.code ?? null,
      dedupKey: payload.dedupKey ?? null,
    };
    this.stopEvents.push(id, record, { at: this.clockMs });
    return record;
  }

  ingestEvent(event = {}) {
    if (!event.kind) return reject(R.BAD_SCRIPT, "kernel event requires kind");
    if (event.at !== undefined) this.clockMs = event.at;

    const dedupKey = this._eventDedupKey(event);
    const cached = this.dedup.get(dedupKey);
    if (cached) {
      this.metrics.eventsDeduped += 1;
      this._audit({ type: "event-dedup", dedupKey, kind: event.kind });
      return accept({
        applied: false,
        deduped: true,
        dedupKey,
        firstResult: cached.result ?? null,
        notifications: cached.notifications ?? [],
      });
    }

    // Identity guard for kernel facts too: a late event tagged with a dead
    // incarnation must never mutate the PID's new owner.
    const resolved = this._resolveForOperation({
      tgid: event.tgid,
      tid: event.tid,
      incarnation: event.incarnation,
    });
    if (resolved.error) {
      this._recordRejection(resolved.error.code, { eventKind: event.kind, dedupKey, tgid: event.tgid });
      return resolved.error;
    }

    const result = this._applyKernelEvent(event, dedupKey, resolved);
    if (!result.ok) return result;

    this.metrics.eventsApplied += 1;
    try {
      this.dedup.set(dedupKey, {
        at: this.clockMs,
        kind: event.kind,
        result: { applied: true, kind: event.kind, ...result.summary },
        notifications: result.notifications,
      });
    } catch {
      this.metrics.capacityRejections += 1;
    }
    this._audit({ type: "event-applied", kind: event.kind, dedupKey, ...result.summary });
    return accept({ applied: true, deduped: false, dedupKey, ...result.summary, notifications: result.notifications });
  }

  _applyKernelEvent(event, dedupKey, resolved) {
    const { group, thread } = resolved;
    const notifications = [];

    switch (event.kind) {
      case "signal-stop": {
        if (!thread) return reject(R.UNKNOWN_THREAD, "signal-stop requires tid");
        if (thread.state === "exited") return reject(R.TRACEE_EXITED, "signal stop for exited thread");
        thread.state = "stopped";
        thread.stopKind = "signal";
        thread.stopSignal = Number(event.signal ?? 0);
        thread.updatedAt = this.clockMs;
        const stop = this._recordStopEvent({
          kind: "signal",
          groupKey: group.key,
          threadKey: thread.key,
          tgid: group.tgid,
          tid: thread.tid,
          incarnation: group.incarnation,
          detail: { signal: event.signal },
          dedupKey,
        });
        notifications.push(
          ...this._emitNotice(group.key, {
            kind: "stop",
            noticeType: "signal-stop",
            dedupKey,
            groupKey: group.key,
            threadKey: thread.key,
            signal: event.signal,
            eventId: event.eventId ?? null,
          }),
        );
        return accept({ summary: { stopEventId: stop.id, threadKey: thread.key, stopKind: "signal" }, notifications });
      }
      case "syscall-entry":
      case "syscall-exit": {
        if (!thread) return reject(R.UNKNOWN_THREAD, `${event.kind} requires tid`);
        thread.state = "stopped";
        thread.stopKind = event.kind === "syscall-entry" ? "syscall-entry" : "syscall-exit";
        thread.stopSyscall = event.syscall ?? null;
        if (event.kind === "syscall-exit") thread.syscallResult = event.result ?? null;
        thread.updatedAt = this.clockMs;
        const stop = this._recordStopEvent({
          kind: event.kind,
          groupKey: group.key,
          threadKey: thread.key,
          tgid: group.tgid,
          tid: thread.tid,
          incarnation: group.incarnation,
          detail: { syscall: event.syscall, result: event.result },
          dedupKey,
        });
        return accept({ summary: { stopEventId: stop.id, threadKey: thread.key, syscall: event.syscall }, notifications });
      }
      case "group-stop": {
        group.groupStopSeq += 1;
        group.updatedAt = this.clockMs;
        const affected = [];
        for (const candidate of this._threadsOfGroup(group.key)) {
          if (candidate.state === "exited") continue;
          candidate.state = "stopped";
          candidate.stopKind = "group";
          candidate.stopSignal = Number(event.signal ?? candidate.stopSignal ?? 0);
          candidate.updatedAt = this.clockMs;
          affected.push(candidate.key);
        }
        const stop = this._recordStopEvent({
          kind: "group",
          groupKey: group.key,
          tgid: group.tgid,
          incarnation: group.incarnation,
          detail: { seq: group.groupStopSeq, signal: event.signal, threads: affected },
          dedupKey,
        });
        notifications.push(
          ...this._emitNotice(group.key, {
            kind: "group-stop",
            noticeType: "group-stop",
            dedupKey,
            groupKey: group.key,
            seq: group.groupStopSeq,
            signal: event.signal ?? null,
            threads: affected,
            eventId: event.eventId ?? null,
          }),
        );
        return accept({ summary: { stopEventId: stop.id, groupStopSeq: group.groupStopSeq, affectedThreads: affected.length }, notifications });
      }
      case "thread-exit": {
        if (!thread) return reject(R.UNKNOWN_THREAD, "thread-exit requires tid");
        thread.state = "exited";
        thread.stopKind = "exit";
        thread.exitCode = event.code ?? null;
        thread.updatedAt = this.clockMs;
        const stop = this._recordStopEvent({
          kind: "exit",
          groupKey: group.key,
          threadKey: thread.key,
          tgid: group.tgid,
          tid: thread.tid,
          incarnation: group.incarnation,
          detail: { code: event.code },
          dedupKey,
        });
        const exitKey = `threadExit:${thread.key}`;
        try {
          this.exitNotices.set(exitKey, {
            key: exitKey,
            scope: "thread",
            groupKey: group.key,
            threadKey: thread.key,
            tgid: group.tgid,
            tid: thread.tid,
            incarnation: group.incarnation,
            code: event.code ?? null,
            eventId: event.eventId ?? null,
            at: this.clockMs,
          });
        } catch (error) {
          this.metrics.capacityRejections += 1;
          return reject(R.RESOURCE_CAPACITY, error.message, error.details);
        }
        notifications.push(
          ...this._emitNotice(group.key, {
            kind: "thread-exit",
            noticeType: "thread-exit",
            dedupKey,
            groupKey: group.key,
            threadKey: thread.key,
            tid: thread.tid,
            code: event.code ?? null,
            eventId: event.eventId ?? null,
          }),
        );
        return accept({ summary: { threadKey: thread.key, exitCode: event.code ?? null }, notifications });
      }
      case "group-exit": {
        group.state = "exited";
        group.exitCode = event.code ?? null;
        group.exitEventId = event.eventId ?? dedupKey;
        group.updatedAt = this.clockMs;
        for (const candidate of this._threadsOfGroup(group.key)) {
          if (candidate.state !== "exited") {
            candidate.state = "exited";
            candidate.stopKind = "exit";
            candidate.exitCode = event.code ?? candidate.exitCode;
            candidate.updatedAt = this.clockMs;
          }
        }
        this._recordStopEvent({
          kind: "exit",
          groupKey: group.key,
          tgid: group.tgid,
          incarnation: group.incarnation,
          detail: { code: event.code, scope: "group" },
          dedupKey,
        });
        const notice = {
          key: group.key,
          scope: "group",
          groupKey: group.key,
          tgid: group.tgid,
          incarnation: group.incarnation,
          code: event.code ?? null,
          eventId: event.eventId ?? null,
          at: this.clockMs,
        };
        try {
          this.exitNotices.set(group.key, notice);
        } catch (error) {
          this.metrics.capacityRejections += 1;
          return reject(R.RESOURCE_CAPACITY, error.message, error.details);
        }
        notifications.push(
          ...this._emitNotice(group.key, {
            kind: "exit",
            noticeType: "group-exit",
            dedupKey,
            groupKey: group.key,
            tgid: group.tgid,
            incarnation: group.incarnation,
            code: event.code ?? null,
            eventId: event.eventId ?? null,
          }),
        );
        return accept({ summary: { groupKey: group.key, exitCode: event.code ?? null }, notifications });
      }
      default:
        return reject(R.BAD_SCRIPT, `unknown kernel event kind ${event.kind}`, { kind: event.kind });
    }
  }

  // ------------------------------------------------------------------
  // Reaping (waitpid) so exits never leave zombies
  // ------------------------------------------------------------------

  reap({ tgid, tid, incarnation, at } = {}) {
    if (at !== undefined) this.clockMs = at;
    const resolved = this._resolveForOperation({ tgid, tid, incarnation });
    if (resolved.error) {
      this._recordRejection(resolved.error.code, { type: "reap", tgid, tid });
      return resolved.error;
    }
    if (tid !== undefined && tid !== null) {
      const { thread } = resolved;
      if (thread.state !== "exited") {
        return reject(R.GROUP_NOT_EXITED, `thread ${thread.key} has not exited`, { threadKey: thread.key });
      }
      thread.reaped = true;
      thread.updatedAt = this.clockMs;
      this.metrics.reaps += 1;
      this._audit({ type: "reap-thread", threadKey: thread.key });
      return accept({ reaped: "thread", threadKey: thread.key });
    }
    const { group } = resolved;
    if (group.state !== "exited") {
      return reject(R.GROUP_NOT_EXITED, `group ${group.key} has not exited`, { groupKey: group.key, state: group.state });
    }
    for (const thread of this._threadsOfGroup(group.key)) {
      thread.reaped = true;
    }
    group.state = "reaped";
    group.updatedAt = this.clockMs;
    this.metrics.reaps += 1;
    this._audit({ type: "reap-group", groupKey: group.key });
    return accept({ reaped: "group", groupKey: group.key });
  }

  // ------------------------------------------------------------------
  // Restart reconciliation: full takeover or explicit abandon
  // ------------------------------------------------------------------

  takeoverGroup({ generation, tgid, incarnation, policy = "resume", at } = {}) {
    if (at !== undefined) this.clockMs = at;
    const gateError = this._generationGate(generation);
    if (gateError) {
      this._recordRejection(gateError.code, { action: "takeover", generation, tgid });
      return gateError;
    }
    const resolved = this._resolveForOperation({ tgid, incarnation });
    if (resolved.error) {
      this._recordRejection(resolved.error.code, { action: "takeover", generation, tgid });
      return resolved.error;
    }
    const group = resolved.group;
    if (group.state === "reaped") {
      return reject(R.TRACEE_REAPED, `group ${group.key} is already reaped`);
    }
    if (policy !== "resume" && policy !== "hold") {
      return reject(R.BAD_SCRIPT, "takeover policy must be 'resume' or 'hold'");
    }

    const { result, durationMs } = measureSync(() => {
      let attached = 0;
      let already = 0;
      let resumed = 0;
      let held = 0;
      let exited = 0;
      const reconciled = [];
      for (const thread of this._threadsOfGroup(group.key)) {
        if (thread.state === "exited") {
          exited += 1;
          reconciled.push({ threadKey: thread.key, outcome: "exited" });
          continue;
        }
        if (thread.ownerGeneration === generation && thread.attachmentId) {
          const current = this.attachments.get(thread.attachmentId);
          if (current && current.state === "active") {
            already += 1;
          } else {
            attached += 1;
            this._reattachForTakeover(thread, group, generation);
          }
        } else {
          attached += 1;
          this._reattachForTakeover(thread, group, generation);
        }

        if (thread.state === "stopped") {
          const priorStopKind = thread.stopKind;
          if (policy === "resume") {
            thread.state = "running";
            thread.stopKind = null;
            thread.stopSignal = null;
            resumed += 1;
            reconciled.push({ threadKey: thread.key, outcome: "resumed", priorStopKind });
          } else {
            held += 1;
            reconciled.push({ threadKey: thread.key, outcome: "held", priorStopKind });
          }
        } else {
          reconciled.push({ threadKey: thread.key, outcome: "already-running" });
        }
        thread.updatedAt = this.clockMs;
      }
      group.currentGeneration = generation;
      group.ownership = policy === "hold" ? "attached-held" : "attached";
      group.updatedAt = this.clockMs;
      this.metrics.takeovers += 1;
      return { attached, already, resumed, held, exited, reconciled };
    });
    group.takeoverDurationMs = durationMs;
    this.metrics.maxRecoveryMs = Math.max(this.metrics.maxRecoveryMs, durationMs);
    this._audit({ type: "takeover", groupKey: group.key, generation, policy, ...result, durationMs });
    return accept({
      groupKey: group.key,
      generation,
      policy,
      durationMs: Math.round(durationMs * 1000) / 1000,
      withinDeadline: durationMs <= this.thresholds.recoveryDeadlineMs,
      ...result,
    });
  }

  _reattachForTakeover(thread, group, generation) {
    if (thread.attachmentId) {
      const previous = this.attachments.get(thread.attachmentId);
      if (previous && previous.state === "active") {
        previous.state = "superseded";
        previous.supersededAt = this.clockMs;
      }
    }
    const attachmentId = this._nextId("att");
    const attachment = {
      id: attachmentId,
      generation,
      groupKey: group.key,
      threadKey: thread.key,
      tgid: thread.tgid,
      tid: thread.tid,
      incarnation: thread.incarnation,
      requestId: null,
      state: "active",
      attachedAt: this.clockMs,
      supersededAt: null,
      takeover: true,
    };
    this.attachments.set(attachmentId, attachment);
    this.metrics.attachmentsCreated += 1;
    thread.ownerGeneration = generation;
    thread.attachmentId = attachmentId;
    if (thread.state === "running") {
      // PTRACE_SEIZE/ATTACH stops the tracee; the reconciliation policy then
      // resumes or holds it. Record the handoff stop for the event ledger.
      thread.state = "stopped";
      thread.stopKind = "attach";
      this._recordStopEvent({
        kind: "attach",
        groupKey: group.key,
        threadKey: thread.key,
        tgid: thread.tgid,
        tid: thread.tid,
        incarnation: thread.incarnation,
        detail: { attachmentId, takeover: true },
      });
    }
  }

  // Explicit abandonment: detach every thread so the group keeps running
  // without a debugger. This is the sanctioned alternative to full takeover.
  abandonGroup({ generation, tgid, incarnation, reason = "explicit_abandon", at } = {}) {
    if (at !== undefined) this.clockMs = at;
    const gateError = this._generationGate(generation);
    if (gateError) {
      this._recordRejection(gateError.code, { action: "abandon", generation, tgid });
      return gateError;
    }
    const resolved = this._resolveForOperation({ tgid, incarnation });
    if (resolved.error) {
      this._recordRejection(resolved.error.code, { action: "abandon", generation, tgid });
      return resolved.error;
    }
    const group = resolved.group;
    if (group.state === "reaped") return reject(R.TRACEE_REAPED, `group ${group.key} is reaped`);

    const { result, durationMs } = measureSync(() => {
      let detached = 0;
      for (const thread of this._threadsOfGroup(group.key)) {
        if (thread.state === "exited") continue;
        if (thread.attachmentId) {
          const attachment = this.attachments.get(thread.attachmentId);
          if (attachment && attachment.state === "active") {
            attachment.state = "detached";
            attachment.detachedAt = this.clockMs;
          }
        }
        for (const signal of this.pendingSignals.values()) {
          if (signal.threadKey === thread.key && !signal.delivered) {
            signal.delivered = true;
            signal.discarded = true;
            this.metrics.signalsDiscardedOnDetach += 1;
          }
        }
        thread.ownerGeneration = null;
        thread.attachmentId = null;
        thread.activeOpId = null;
        thread.state = "running";
        thread.stopKind = null;
        thread.stopSignal = null;
        detached += 1;
      }
      for (const [tk, op] of this.activeOps) {
        if (op.threadKey.startsWith(`${group.tgid}:`) && tk.endsWith(`#${group.incarnation}`)) {
          this.activeOps.delete(tk);
        }
      }
      group.currentGeneration = null;
      group.ownership = "abandoned";
      group.abandonedBy = generation;
      group.updatedAt = this.clockMs;
      this.metrics.abandons += 1;
      return { detached };
    });
    this._audit({ type: "abandon", groupKey: group.key, generation, reason, ...result, durationMs });
    return accept({ groupKey: group.key, generation, reason, durationMs: Math.round(durationMs * 1000) / 1000, ...result });
  }

  // Convenience rolling-restart sequence used by the performance probe.
  rollingRestart({ oldGeneration, newGeneration, groups = [], policy = "resume", at } = {}) {
    if (at !== undefined) this.clockMs = at;
    const fence = this.fenceGeneration(oldGeneration, "rolling_restart");
    if (!fence.ok) return fence;
    const started = this.startSupervisor({ generation: newGeneration, at: this.clockMs });
    if (!started.ok) return started;
    const takeovers = [];
    const abandons = [];
    const deadlineBudgetMs = this.thresholds.recoveryDeadlineMs;
    for (const target of groups) {
      if (target.action === "abandon") {
        abandons.push(this.abandonGroup({ generation: newGeneration, ...target }));
      } else {
        takeovers.push(this.takeoverGroup({ generation: newGeneration, policy, ...target }));
      }
    }
    const recoveryMs = Math.max(0, ...takeovers.map((item) => item.durationMs ?? 0), ...abandons.map((item) => item.durationMs ?? 0));
    const ok = [...takeovers, ...abandons].every((item) => item.ok);
    return accept({
      ok,
      recoveryMs: Math.round(recoveryMs * 1000) / 1000,
      withinDeadline: recoveryMs <= deadlineBudgetMs,
      fencedOld: oldGeneration,
      newGeneration,
      takeovers,
      abandons,
    });
  }

  // ------------------------------------------------------------------
  // Invariants and memory accounting
  // ------------------------------------------------------------------

  checkInvariants() {
    const violations = [];
    for (const thread of this.threads.values()) {
      if (thread.state === "stopped") {
        const owner = thread.ownerGeneration ? this.generations.get(thread.ownerGeneration) : null;
        if (!owner || owner.status !== "active") {
          violations.push({
            code: "stopped_thread_without_active_owner",
            threadKey: thread.key,
            ownerGeneration: thread.ownerGeneration,
            stopKind: thread.stopKind,
          });
        }
      }
      if (thread.state === "exited" && !thread.reaped) {
        violations.push({ code: "unreaped_exited_thread", threadKey: thread.key });
      }
      if (thread.activeOpId && !this.activeOps.has(thread.key)) {
        violations.push({ code: "orphan_thread_op_marker", threadKey: thread.key, opId: thread.activeOpId });
      }
    }
    for (const group of this.groups.values()) {
      if (group.state === "exited") {
        violations.push({ code: "unreaped_exited_group", groupKey: group.key });
      }
      if (group.currentGeneration) {
        const owner = this.generations.get(group.currentGeneration);
        if (!owner || owner.status !== "active") {
          violations.push({
            code: "group_owned_by_fenced_generation",
            groupKey: group.key,
            generation: group.currentGeneration,
          });
        }
      }
    }
    for (const attachment of this.attachments.values()) {
      if (attachment.state === "active") {
        const generation = this.generations.get(attachment.generation);
        if (!generation || generation.status !== "active") {
          violations.push({
            code: "active_attachment_belongs_to_fenced_generation",
            attachmentId: attachment.id,
            threadKey: attachment.threadKey,
            generation: attachment.generation,
          });
        }
      }
    }
    for (const [threadKey, op] of this.activeOps) {
      if (this.threads.get(threadKey)?.activeOpId !== op.opId) {
        violations.push({ code: "op_gate_desync", threadKey, opId: op.opId });
      }
    }
    for (const client of this.clients.values()) {
      for (const [groupKey, code] of client.stats.exitCodes) {
        const notice = this.exitNotices.get(groupKey);
        if (notice && notice.code !== code) {
          violations.push({ code: "exit_code_mismatch", clientId: client.id, groupKey, clientCode: code, noticeCode: notice.code });
        }
      }
    }

    const ledger = this.memorySnapshot();
    if (!ledger.allWithinLimits) {
      for (const registry of ledger.registries) {
        if (!registry.withinEntryLimit || !registry.withinByteLimit) {
          violations.push({ code: "memory_cap_exceeded", registry: registry.name, snapshot: registry });
        }
      }
    }
    return { ok: violations.length === 0, violations, ledger };
  }

  memorySnapshot() {
    const clientOutboxes = [...this.clients.values()].map((client) => client.outbox.snapshot());
    const ledger = ledgerSnapshot([
      this.threads,
      this.groups,
      this.attachments,
      this.pendingSignals,
      this.stopEvents,
      this.exitNotices,
      this.dedup,
      this.notifications,
      this.audit,
      ...[...this.clients.values()].map((client) => client.outbox),
    ]);
    return { ...ledger, clientOutboxes, metrics: { ...this.metrics, rejectionCodes: { ...this.metrics.rejectionCodes } } };
  }

  // Convenience view for reports/tests.
  stateSummary() {
    const threads = this.threads.values();
    const byState = {};
    for (const thread of threads) byState[thread.state] = (byState[thread.state] ?? 0) + 1;
    const groups = this.groups.values();
    const byGroupState = {};
    for (const group of groups) byGroupState[group.state] = (byGroupState[group.state] ?? 0) + 1;
    return {
      activeGeneration: this.activeGenerationId,
      generations: [...this.generations.values()].map((record) => ({ ...record })),
      threadCount: this.threads.size,
      groupCount: this.groups.size,
      threadsByState: byState,
      groupsByState: byGroupState,
      activeOpCount: this.activeOps.size,
      stoppedThreads: threads.filter((thread) => thread.state === "stopped").map((thread) => ({
        threadKey: thread.key,
        stopKind: thread.stopKind,
        ownerGeneration: thread.ownerGeneration,
      })),
      unreapedThreads: threads.filter((thread) => thread.state === "exited" && !thread.reaped).map((t) => t.key),
      unreapedGroups: groups.filter((group) => group.state === "exited").map((g) => g.key),
      exitCodes: Object.fromEntries(
        [...this.clients.values()].map((client) => [client.id, Object.fromEntries(client.stats.exitCodes)]),
      ),
    };
  }
}

export { STOP_KINDS };
