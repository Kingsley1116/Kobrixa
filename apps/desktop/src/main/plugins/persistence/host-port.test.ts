import type { RecordMeta } from "@kobrixa/plugin-protocol";
import { createHash, randomUUID } from "node:crypto";
import { expect, it, vi, onTestFinished } from "vitest";
import type { DrainRequest, StorageRequestMap } from "@kobrixa/plugin-protocol";
import { createPersistenceHost, lifecycleEvidence } from "./host-port.js";
import { settingsRequests } from "./settings-service.js";
import { bindPersistenceRoutes170 } from "../controller.js";
import type { PersistenceBackend, PublicationTicket, StoredRecovery } from "./engine-port.js";
import type { CommonEventLedgerPort } from "@kobrixa/plugin-runtime";
import { unavailableUi150, type DrainDispatcher } from "@kobrixa/plugin-runtime";
import { LifecycleCoordinator } from "../../device-broker/lifecycle-coordinator.js";
import { Reservations } from "../../device-broker/reservations.js";
import { channel, frame } from "../../device-broker/fake-provider.js";
import { createMemoryChannelPair, RpcPeer } from "@kobrixa/plugin-protocol";
import { RetainedPersistenceChannel } from "../../../../../../packages/plugin-runtime/src/supervisor.js";
const owner = {
  sourceKey: "builtin:test.host",
  pluginId: "test.host",
  generation: 1,
  hostEpoch: "00000000-0000-4000-8000-000000000001",
  processEpoch: "00000000-0000-4000-8000-000000000002",
};
const principal = { kind: "plugin" as const, owner, authorityContext: null };
function fixture() {
  const fail = () => {
    throw new Error("Unexpected I/O");
  };
  const tickets: PublicationTicket[] = [];
  const off = vi.fn();
  const events: CommonEventLedgerPort = {
    diagnostics: fail,
    create: fail,
    owns: fail,
    publish: fail,
    activate: fail,
    resync: fail,
    snapshot: fail,
    ack: fail,
    unsubscribe: fail,
    closeAfterControl: fail,
    onRemoved: vi.fn(() => off),
  };
  const backend: PersistenceBackend = {
    engine: {
      reserve: vi.fn(async (t) => {
        tickets.push(t);
      }),
      append: async (_t, _o, b) => b.length,
      seal: async () => {},
      publish: fail,
      reconcile: async () => ({ disposition: "not-committed" }),
      abort: async () => "aborted",
      fence: () => [],
      fenceTarget: () => [],
    },
    reads: {
      settings: fail,
      stat: fail,
      list: fail,
      open: fail,
      read: fail,
      close: vi.fn(async () => {}),
    },
    evidence: {
      capture: (scope, deadlineMonotonicMs) => ({
        id: randomUUID(),
        scope,
        through: tickets.length,
        deadlineMonotonicMs,
      }),
      tickets: (b) => tickets.slice(0, b.through),
      flush: async (b) => ({
        completedMonotonicMs: input.now(),
        state: "saved",
        accepted: backend.evidence.tickets(b).map((t) => t.id),
        incomplete: [],
        unknown: [],
      }),
      quota: fail,
      settingsDigest: fail,
      auxiliary: async () => null,
      auxiliaryKeys: async () => ({ keys: [], nextCursor: null }),
      recoveryPage: async () => ({ items: [], nextCursor: null }),
      loadRecovery: async () => null,
      saveRecovery: async () => {},
      removeRecovery: async () => {},
    },
    imports: {
      load: fail,
      plan: fail,
      admit: fail,
      tagImport: fail,
      importReceipts: fail,
      record: fail,
      reconcile: fail,
      complete: fail,
    },
    output: {
      begin: fail,
      append: fail,
      commit: fail,
      reconcile: fail,
      abort: async () => "aborted",
    },
    destinations: { register: fail, release: async () => {} },
    sources: {
      resolvePreferences: fail,
      register: fail,
      map: fail,
      appendMapped: fail,
      releasePreferences: fail,
      releaseMapped: fail,
      inventory: fail,
      read: fail,
    },
    dispose: vi.fn(async () => {}),
  };
  const input: Parameters<typeof createPersistenceHost>[0] = {
    profile: { hostEpoch: owner.hostEpoch, assertHeld: vi.fn() },
    composition: {
      backend,
      events,
      sources: { current: () => true, settings: vi.fn(async () => null), coreOwner: () => owner },
      dispatchDrain: async () => ({ ok: true, value: { status: "checkpoint-only", writes: [] } }),
      imports: {
        run: fail,
        acceptPreferences: fail,
        issuePreferences: fail,
        retirePreferences: fail,
        acceptPreferencesEvidence: fail,
      },
    },
    reservations: { validate: () => null, onEnded: fail },
    actions: { claim: fail },
    actionAdapter: { chooseDestination: async () => null, copyText: async () => {} },
    coreActions: { claim: () => false, isClaimed: () => false, complete: () => {} },
    now: () => 0,
    hasPermission: () => true,
  };
  return { input, backend, off };
}
it.each(["disable", "close", "update"] as const)(
  "joins an admitted settings publication before reconciliation during %s",
  async (reason) => {
    const f = fixture();
    f.input.now = () => 125.75;
    const resolved = {
      owner: { sourceKey: owner.sourceKey, pluginId: owner.pluginId, uiResourceGeneration: 1 },
      resource: {
        schemaVersion: 1,
        title: { en: "Settings" },
        fields: [
          { key: "enabled", type: "boolean" as const, label: { en: "Enabled" }, default: true },
        ],
      },
      validationDigest: "a".repeat(64),
    };
    f.input.composition.sources.settings = async () => resolved;
    f.backend.reads.settings = async () => null;
    let entered!: () => void, release!: () => void;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const receipt = {
      commitId: "",
      revision: `r_${"1".repeat(32)}`,
      durability: "file-and-directory-sync" as const,
    };
    let published = false;
    f.backend.engine.publish = async (ticket) => {
      expect(ticket.deadlineMonotonicMs).toBe(10125.75);
      receipt.commitId = ticket.id;
      entered();
      await paused;
      published = true;
      return { disposition: "committed", receipt };
    };
    const reconcile = vi.fn<PersistenceBackend["engine"]["reconcile"]>(async () =>
      published ? { disposition: "committed", receipt } : { disposition: "not-committed" },
    );
    f.backend.engine.reconcile = reconcile;
    const host = await createPersistenceHost(f.input);
    settingsRequests(f.backend).admit(owner, "b".repeat(64), resolved);
    const request = host.request(
      principal,
      "settings/update",
      { schemaVersion: 1, expectedRevision: null, changes: [{ key: "enabled", value: false }] },
      new AbortController().signal,
    );
    await reached;
    const offer = host.participant.freeze(
      owner,
      reason === "close" ? "shutdown" : reason,
      10125.75,
    );
    let settled = false;
    const drain = host.participant.drain(offer, f.input.composition.dispatchDrain).finally(() => {
      settled = true;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(reconcile).not.toHaveBeenCalled();
      release();
      expect(await request).toMatchObject({ ok: true, value: { receipt } });
      expect(await drain).toMatchObject({ state: "saved", pendingSettings: false, blocker: false });
      expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ id: receipt.commitId }));
    } finally {
      release();
      await request;
      await drain;
      await host.dispose();
    }
  },
);
it.each(["backend", "sources", "events", "dispatchDrain", "imports"])(
  "rejects missing composition %s before exposure",
  async (key) => {
    const f = fixture();
    Reflect.deleteProperty(f.input.composition, key);
    await expect(createPersistenceHost(f.input)).rejects.toThrow(
      "Incomplete persistence composition",
    );
    expect(f.backend.dispose).toHaveBeenCalledTimes(key === "backend" ? 0 : 1);
  },
);
it("closes initialized services on recovery restoration failure", async () => {
  const f = fixture();
  f.backend.evidence.recoveryPage = async () => {
    throw new Error("corrupt");
  };
  await expect(createPersistenceHost(f.input)).rejects.toThrow("corrupt");
  expect(f.off).toHaveBeenCalledOnce();
  expect(f.backend.dispose).toHaveBeenCalledOnce();
});
it("permission precedes source reads, reservation and strict validation", async () => {
  const f = fixture();
  f.input.hasPermission = () => false;
  const host = await createPersistenceHost(f.input);
  expect(
    await host.request(principal, "storage/beginWrite", {} as never, new AbortController().signal),
  ).toMatchObject({ error: { code: "PLUGIN_E_PERMISSION_DENIED" } });
  expect(f.input.composition.sources.settings).not.toHaveBeenCalled();
  expect(f.backend.engine.reserve).not.toHaveBeenCalled();
  f.input.hasPermission = () => true;
  await expect(
    host.request(principal, "storage/beginWrite", {} as never, new AbortController().signal),
  ).rejects.toThrow();
  await host.dispose();
});
it("charges queued serialized chunks before decoding", async () => {
  const f = fixture(),
    releases: Array<() => void> = [];
  f.backend.engine.append = async (_t, _o, b) => {
    await new Promise<void>((resolve) => releases.push(resolve));
    return b.length;
  };
  const host = await createPersistenceHost(f.input),
    bytes = Buffer.alloc(262144),
    signal = new AbortController().signal;
  const params = {
    target: { mode: "create" as const },
    kind: "test.record",
    schemaVersion: 1,
    label: "data",
    mediaType: "application/octet-stream" as const,
    byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const a = await host.request(principal, "storage/beginWrite", params, signal),
    b = await host.request(principal, "storage/beginWrite", params, signal);
  if (!a.ok || !b.ok) throw new Error("admission failed");
  const chunk = { write: a.value.write, offset: 0, data: bytes.toString("base64") };
  const one = host.request(principal, "storage/writeChunk", chunk, signal);
  const two = host.request(
    principal,
    "storage/writeChunk",
    { ...chunk, write: b.value.write },
    signal,
  );
  expect(await host.request(principal, "storage/writeChunk", chunk, signal)).toMatchObject({
    error: { code: "PLUGIN_E_RESOURCE_LIMIT" },
  });
  await vi.waitFor(() => expect(releases).toHaveLength(2));
  releases.forEach((release) => release());
  expect((await one).ok).toBe(true);
  expect((await two).ok).toBe(true);
  await host.dispose();
});
it("repeated disposal waits for the same backend shutdown while lock is held", async () => {
  const f = fixture();
  let release!: () => void;
  f.backend.dispose = vi.fn(async () => {
    f.input.profile.assertHeld();
    await new Promise<void>((r) => (release = r));
  });
  const host = await createPersistenceHost(f.input),
    a = host.dispose(),
    b = host.dispose();
  expect(a).toBe(b);
  await vi.waitFor(() => expect(f.backend.dispose).toHaveBeenCalledOnce());
  let done = false;
  void b.then(() => (done = true));
  await Promise.resolve();
  expect(done).toBe(false);
  release();
  await a;
  expect(f.off).toHaveBeenCalledOnce();
});
it("final drain uses the private grant admission and persists terminal checkpoint metadata", async () => {
  const f = fixture(),
    id = randomUUID(),
    revision = `r_${"1".repeat(32)}`;
  let record: RecordMeta = {
    id,
    revision,
    kind: "test.record",
    schemaVersion: 1,
    label: "data",
    mediaType: "text/plain" as const,
    byteLength: 0,
    sha256: createHash("sha256").update("").digest("hex"),
    createdAt: 0,
    updatedAt: 0,
    checkpoint: "none" as "none" | "open" | "final",
    interrupted: false,
  };
  f.backend.reads.stat = async () => record;
  f.backend.engine.publish = async (ticket) => {
    if (ticket.metadata.kind === "record") record = ticket.metadata.record;
    return {
      disposition: "committed",
      receipt: { revision: record.revision, commitId: ticket.id, durability: "file-sync-only" },
    };
  };
  f.backend.engine.reconcile = f.backend.engine.publish;
  f.backend.engine.reserveFinal = vi.fn(async (t, n) => f.backend.engine.reserve(t, n));
  f.backend.evidence.saveCheckpoint = vi.fn(async () => {});
  f.backend.evidence.retainSealed = async () => ({ pin: randomUUID(), expiresMonotonicMs: 30000 });
  const host = await createPersistenceHost(f.input),
    signal = new AbortController().signal;
  const registered = await host.request(
    principal,
    "storage/registerCheckpoint",
    { id, expectedRevision: revision },
    signal,
  );
  if (!registered.ok) throw new Error("register failed");
  const offer = host.participant.freeze(owner, "shutdown", 10000);
  const report = await host.participant.drain(offer, async (_owner, request) => {
    const begun = await host.request(
      principal,
      "storage/beginWrite",
      {
        target: { mode: "replace", id, expectedRevision: revision },
        kind: record.kind,
        schemaVersion: 1,
        label: "data",
        mediaType: "text/plain",
        byteLength: 0,
        sha256: record.sha256,
        checkpoint: { handle: registered.value.checkpoint, phase: "final" },
        drainToken: request.token,
      },
      signal,
    );
    if (!begun.ok) throw new Error("final admission failed");
    expect(
      (await host.request(principal, "storage/sealWrite", { write: begun.value.write }, signal)).ok,
    ).toBe(true);
    expect(
      (
        await host.request(
          principal,
          "storage/commitWrite",
          { write: begun.value.write, drainToken: request.token },
          signal,
        )
      ).ok,
    ).toBe(true);
    return { ok: true, value: { status: "submitted", writes: [begun.value.write] } };
  });
  expect(report.state).toBe("saved");
  expect(f.backend.engine.reserveFinal).toHaveBeenCalledOnce();
  await host.dispose();
  expect(f.backend.evidence.saveCheckpoint).toHaveBeenCalledWith(
    owner,
    expect.objectContaining({ state: "final" }),
  );
});
it("normalizes cumulative worker append offsets for multi-chunk record writes", async () => {
  const f = fixture();
  f.backend.engine.append = async (_t, offset, b) => offset + b.length;
  const host = await createPersistenceHost(f.input),
    signal = new AbortController().signal;
  const begun = await host.request(
    principal,
    "storage/beginWrite",
    {
      target: { mode: "create" },
      kind: "test",
      schemaVersion: 1,
      label: "data",
      mediaType: "text/plain",
      byteLength: 2,
      sha256: createHash("sha256")
        .update(Buffer.from([1, 2]))
        .digest("hex"),
    },
    signal,
  );
  if (!begun.ok) throw new Error("begin failed");
  expect(
    (
      await host.request(
        principal,
        "storage/writeChunk",
        { write: begun.value.write, offset: 0, data: "AQ==" },
        signal,
      )
    ).ok,
  ).toBe(true);
  expect(
    (
      await host.request(
        principal,
        "storage/writeChunk",
        { write: begun.value.write, offset: 1, data: "Ag==" },
        signal,
      )
    ).ok,
  ).toBe(true);
  await host.dispose();
});
it("disposal joins an already-running original-peer drain before stopping the backend", async () => {
  const f = fixture();
  let release!: () => void;
  const waiting = new Promise<void>((r) => (release = r));
  const id = randomUUID(),
    record = {
      id,
      revision: `r_${"1".repeat(32)}`,
      kind: "test",
      schemaVersion: 1,
      label: "",
      mediaType: "text/plain" as const,
      byteLength: 0,
      sha256: "a".repeat(64),
      createdAt: 0,
      updatedAt: 0,
      checkpoint: "none" as const,
      interrupted: false,
    };
  f.backend.reads.stat = async () => record;
  f.backend.engine.publish = async (t) => ({
    disposition: "committed",
    receipt: { revision: record.revision, commitId: t.id, durability: "file-sync-only" },
  });
  const host = await createPersistenceHost(f.input);
  await host.request(
    principal,
    "storage/registerCheckpoint",
    { id, expectedRevision: record.revision },
    new AbortController().signal,
  );
  const offer = host.participant.freeze(owner, "shutdown", 10000);
  const dispatch = vi.fn(async () => {
    await waiting;
    return { ok: true as const, value: { status: "checkpoint-only" as const, writes: [] } };
  });
  const drain = host.participant.drain(offer, dispatch);
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  const closing = host.dispose();
  await new Promise((r) => setTimeout(r, 10));
  expect(f.backend.dispose).not.toHaveBeenCalled();
  release();
  await drain;
  await closing;
  expect(f.backend.dispose).toHaveBeenCalledOnce();
});
it("retains the original publishing ticket on owner loss even without checkpoint registration", async () => {
  const f = fixture();
  f.backend.engine.publish = async () => ({ disposition: "unknown" });
  f.backend.engine.reconcile = async () => ({ disposition: "unknown" });
  f.backend.evidence.flush = async (b) => ({
    completedMonotonicMs: f.input.now(),
    state: "unknown",
    accepted: f.backend.evidence.tickets(b).map((t) => t.id),
    incomplete: [],
    unknown: f.backend.evidence.tickets(b).map((t) => t.id),
  });
  f.backend.evidence.saveRecovery = vi.fn(async () => {});
  const host = await createPersistenceHost(f.input),
    signal = new AbortController().signal;
  const begun = await host.request(
    principal,
    "storage/beginWrite",
    {
      target: { mode: "create" },
      kind: "test",
      schemaVersion: 1,
      label: "",
      mediaType: "text/plain",
      byteLength: 0,
      sha256: "a".repeat(64),
    },
    signal,
  );
  if (!begun.ok) throw new Error("begin failed");
  await host.request(principal, "storage/sealWrite", { write: begun.value.write }, signal);
  await host.request(principal, "storage/commitWrite", { write: begun.value.write }, signal);
  await host.participant.ownerLost(owner);
  expect(f.backend.evidence.saveRecovery).toHaveBeenCalledWith(
    expect.objectContaining({ ticket: expect.objectContaining({ id: begun.value.write }) }),
  );
  await host.dispose();
});

function checkpointFixture() {
  const f = fixture();
  let record: RecordMeta = {
    id: randomUUID(),
    revision: `r_${"1".repeat(32)}`,
    kind: "test.record",
    schemaVersion: 1,
    label: "data",
    mediaType: "text/plain",
    byteLength: 0,
    sha256: createHash("sha256").update("").digest("hex"),
    createdAt: 0,
    updatedAt: 0,
    checkpoint: "none",
    interrupted: false,
  };
  const rows = new Map<string, StoredRecovery>();
  f.backend.reads.stat = async (_o, id) => ({ ...record, id });
  f.backend.engine.publish = async (t) => {
    if (t.metadata.kind === "record") record = t.metadata.record;
    return {
      disposition: "committed",
      receipt: { revision: record.revision, commitId: t.id, durability: "file-sync-only" },
    };
  };
  f.backend.engine.reconcile = f.backend.engine.publish;
  f.backend.engine.reserveFinal = async (t, n) => f.backend.engine.reserve(t, n);
  f.backend.evidence.saveCheckpoint = async () => {};
  f.backend.evidence.retainSealed = async () => ({ pin: randomUUID(), expiresMonotonicMs: 30000 });
  f.backend.evidence.recoveryPage = async () => ({ items: [...rows.values()], nextCursor: null });
  f.backend.evidence.loadRecovery = async (id) => rows.get(id) ?? null;
  f.backend.evidence.saveRecovery = async (row) => {
    rows.set(row.id, structuredClone(row));
  };
  f.backend.evidence.removeRecovery = async (id) => {
    rows.delete(id);
  };
  f.input.coreActions = { claim: () => true, isClaimed: () => true, complete() {} };
  return { ...f, rows, record: () => record };
}

it("W2S2BI broker end reaches the persistence lifecycle before returning", async () => {
  const f = checkpointFixture();
  const reservations = new Reservations(f.input.now);
  f.input.reservations = reservations;
  const sessionId = randomUUID();
  const reserved = await reservations.reserve({
    owner,
    sessionId,
    providerGeneration: 1,
    channels: [channel()],
    sourceRevision: 1,
    check() {},
    fresh: async () => ({ sessionId, revision: 1, status: "fresh", ageMs: 0, frame: frame() }),
  });
  const reservation = reserved.reservation.reservationId;
  const fence = vi.spyOn(f.backend.engine, "fenceTarget");
  const host = await createPersistenceHost(f.input);
  const persistence = host.participant;
  const unexpected = (): never => {
    throw new Error("Unexpected device operation");
  };
  const resources = { retire: unexpected, retireProvider: unexpected, beginShutdown: unexpected };
  const dispatch = vi.fn(f.input.composition.dispatchDrain);
  const coordinator = new LifecycleCoordinator({
    ports: { device: resources, persistence, ui: unavailableUi150() },
    resources,
    persistence,
    reservations,
    dispatch,
    sessions: { quiesce: unexpected, disconnect: unexpected, resume: unexpected },
    owners: () => [owner],
    alive: () => true,
    now: f.input.now,
    legacyFlush: unexpected,
    shutdown: unexpected,
    report: unexpected,
  });
  try {
    const record = f.record();
    const registered = await host.request(
      principal,
      "storage/registerCheckpoint",
      {
        id: record.id,
        expectedRevision: record.revision,
        reservation,
      },
      new AbortController().signal,
    );
    expect(registered.ok).toBe(true);
    expect(fence).not.toHaveBeenCalled();

    reservations.end(reservation, "released", true);
    // Same stack as end(): the real lifecycle already fenced this registration.
    expect(fence).toHaveBeenCalledExactlyOnceWith(owner, record.id, 10000);
    expect(dispatch).not.toHaveBeenCalled();
    await coordinator.pendingSession(sessionId);
    expect(dispatch).toHaveBeenCalledOnce();
  } finally {
    coordinator.dispose();
    await host.dispose();
  }
});

function pause() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function finalInput(
  record: RecordMeta,
  request: DrainRequest,
): StorageRequestMap["storage/beginWrite"]["params"] {
  return {
    target: { mode: "replace", id: record.id, expectedRevision: record.revision },
    kind: record.kind,
    schemaVersion: 1,
    label: "",
    mediaType: "text/plain",
    byteLength: 0,
    sha256: record.sha256,
    checkpoint: { handle: request.checkpoints[0]!.checkpoint, phase: "final" },
    drainToken: request.token,
  };
}
const coreAction = () => ({
  actionToken: randomUUID(),
  scope: { hostEpoch: owner.hostEpoch, workbenchInstance: randomUUID() },
});

it.each(["checkpoint", "recovery", "discard"] as const)(
  "discard stays durable when checkpoint metadata waits at %s",
  async (boundary) => {
    const f = checkpointFixture(),
      signal = new AbortController().signal;
    const reservationId = randomUUID(),
      sessionId = randomUUID();
    let active = true;
    f.input.reservations.validate = () =>
      active ? { owner, reservationId, sessionId, providerGeneration: 1 } : null;
    const host = await createPersistenceHost(f.input);
    const registered = await host.request(
      principal,
      "storage/registerCheckpoint",
      {
        id: f.record().id,
        expectedRevision: f.record().revision,
        reservation: reservationId,
      },
      signal,
    );
    if (!registered.ok) throw new Error("registration failed");
    active = false;
    const offer = host.participant.endReservation(
      {
        owner,
        reservationId,
        sessionId,
        providerGeneration: 1,
        reason: "released",
        lastSequence: 1,
        endedMonotonicMs: 0,
        drain: { owner, reservationId, lastSequence: 1, expiresMonotonicMs: 10000 },
      },
      10000,
    )!;
    const first = await host.participant.drain(offer, f.input.composition.dispatchDrain);
    expect(first.blocker).toBe(true);
    const entered = pause(),
      release = pause();
    const save = f.backend.evidence.saveRecovery,
      remove = f.backend.evidence.removeRecovery;
    let interruptedWrites = 0;
    f.backend.evidence.saveCheckpoint = async (_owner, document) => {
      if (document.state !== "interrupted") return;
      interruptedWrites++;
      if (boundary === "checkpoint") {
        entered.resolve();
        await release.promise;
      }
    };
    f.backend.evidence.saveRecovery = async (row) => {
      if (boundary === "recovery") {
        entered.resolve();
        await release.promise;
      }
      await save(row);
    };
    f.backend.evidence.removeRecovery = async (id) => {
      if (boundary === "discard") {
        entered.resolve();
        await release.promise;
      }
      await remove(id);
    };
    const abandon = () =>
      host.request(
        principal,
        "storage/abandonCheckpoint",
        {
          checkpoint: registered.value.checkpoint,
        },
        signal,
      );
    let discarded =
      boundary === "discard" ? host.participant.discard(first.recovery!, coreAction()) : undefined;
    if (discarded) await entered.promise;
    const abandoning = abandon();
    if (!discarded) await entered.promise;
    discarded ??= host.participant.discard(first.recovery!, coreAction());
    let completed = false;
    void discarded.then(() => {
      completed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const overtook = completed;
    release.resolve();
    expect((await abandoning).ok).toBe(true);
    expect((await discarded).blocker).toBe(false);
    for (let i = 0; i < 2; i++) {
      expect(await host.participant.drain(offer, f.input.composition.dispatchDrain)).toMatchObject({
        state: "saved",
        blocker: false,
        records: [],
      });
      expect(host.participant.recoverySnapshot().items).toHaveLength(0);
    }
    await host.dispose();
    const remaining = [...f.rows.values()];
    const restarted = await createPersistenceHost(f.input);
    const restored = restarted.participant.recoverySnapshot();
    await restarted.dispose();
    expect(remaining).toHaveLength(0);
    expect(restored.items).toHaveLength(0);
    expect(overtook).toBe(false);
    expect(interruptedWrites).toBe(boundary === "discard" ? 0 : 1);
  },
);

it.each([false, true])(
  "T5fix2 preserves in-flight final admission unless the caller cancels (%s)",
  async (cancel) => {
    const f = checkpointFixture(),
      entered = pause(),
      release = pause(),
      caller = new AbortController();
    let result: StorageRequestMap["storage/beginWrite"]["result"] | undefined;
    f.backend.engine.reserveFinal = vi.fn(async (ticket, size) => {
      await f.backend.engine.reserve(ticket, size);
      entered.resolve();
      await release.promise;
    });
    f.input.composition.dispatchDrain = vi.fn<DrainDispatcher>(async (_owner, request) => {
      result = await host.request(
        principal,
        "storage/beginWrite",
        finalInput(f.record(), request),
        caller.signal,
      );
      if (result.ok) {
        expect(
          (
            await host.request(
              principal,
              "storage/sealWrite",
              { write: result.value.write },
              caller.signal,
            )
          ).ok,
        ).toBe(true);
        expect(
          (
            await host.request(
              principal,
              "storage/commitWrite",
              { write: result.value.write, drainToken: request.token },
              caller.signal,
            )
          ).ok,
        ).toBe(true);
      }
      return { ok: true, value: { status: "submitted", writes: [] } };
    });
    const host = await createPersistenceHost(f.input);
    expect(
      (
        await host.request(
          principal,
          "storage/registerCheckpoint",
          { id: f.record().id, expectedRevision: f.record().revision },
          caller.signal,
        )
      ).ok,
    ).toBe(true);
    const offer = host.participant.freeze(owner, "shutdown", 10000);
    const draining = host.participant.drain(offer, f.input.composition.dispatchDrain);
    await entered.promise;
    const closing = host.dispose();
    if (cancel) caller.abort();
    expect(f.backend.dispose).not.toHaveBeenCalled();
    release.resolve();
    const report = await draining;
    await closing;
    if (cancel) expect(result).toMatchObject({ error: { code: "PLUGIN_E_CANCELLED" } });
    else {
      expect(result?.ok).toBe(true);
      expect(report.blocker).toBe(false);
    }
    expect(f.backend.engine.reserveFinal).toHaveBeenCalledOnce();
    expect(f.input.composition.dispatchDrain).toHaveBeenCalledOnce();
  },
);

it("T5fix2 closing still cancels an ordinary in-flight begin", async () => {
  const f = checkpointFixture(),
    entered = pause(),
    release = pause();
  f.backend.engine.reserve = async () => {
    entered.resolve();
    await release.promise;
  };
  const host = await createPersistenceHost(f.input),
    record = f.record();
  const beginning = host.request(
    principal,
    "storage/beginWrite",
    {
      target: { mode: "create" },
      kind: record.kind,
      schemaVersion: 1,
      label: "",
      mediaType: "text/plain",
      byteLength: 0,
      sha256: record.sha256,
    },
    new AbortController().signal,
  );
  await entered.promise;
  const closing = host.dispose();
  release.resolve();
  expect((await beginning).ok).toBe(false);
  await closing;
});

it("T5fix2 seals request admission before asynchronous pin/backend cleanup", async () => {
  const f = checkpointFixture(),
    entered = pause(),
    release = pause(),
    signal = new AbortController().signal;
  const pin = randomUUID();
  f.backend.reads.open = async () => pin;
  f.backend.reads.close = async (_owner, id) => {
    if (id === pin) {
      entered.resolve();
      await release.promise;
    }
  };
  const host = await createPersistenceHost(f.input),
    record = f.record();
  expect(
    (
      await host.request(
        principal,
        "storage/openRead",
        { id: record.id, expectedRevision: record.revision, schemaVersion: record.schemaVersion },
        signal,
      )
    ).ok,
  ).toBe(true);
  const begin = await host.request(
    principal,
    "storage/beginWrite",
    {
      target: { mode: "create" },
      kind: record.kind,
      schemaVersion: 1,
      label: "",
      mediaType: "text/plain",
      byteLength: 0,
      sha256: record.sha256,
    },
    signal,
  );
  if (!begin.ok) throw new Error("admission failed");
  expect(
    (await host.request(principal, "storage/sealWrite", { write: begin.value.write }, signal)).ok,
  ).toBe(true);
  const closing = host.dispose();
  await entered.promise;
  const late = await host.request(
    principal,
    "storage/writeStatus",
    { write: begin.value.write },
    signal,
  );
  release.resolve();
  await closing;
  expect(late).toMatchObject({ error: { code: "PLUGIN_E_SHUTTING_DOWN" } });
});

it.each([false, true])(
  "T5fix2 preserves an in-flight final short write unless caller cancels (%s)",
  async (cancel) => {
    const f = checkpointFixture(),
      entered = pause(),
      release = pause(),
      caller = new AbortController();
    let chunk: StorageRequestMap["storage/writeChunk"]["result"] | undefined;
    f.backend.engine.append = async (ticket, offset, bytes) => {
      if (ticket.metadata.kind !== "record") return offset + bytes.length;
      if (offset === 0) {
        entered.resolve();
        await release.promise;
      }
      return offset + 1;
    };
    f.input.composition.dispatchDrain = vi.fn<DrainDispatcher>(async (_owner, request) => {
      const begin = await host.request(
        principal,
        "storage/beginWrite",
        {
          ...finalInput(f.record(), request),
          byteLength: 2,
          sha256: createHash("sha256").update("xy").digest("hex"),
        },
        caller.signal,
      );
      if (!begin.ok) throw new Error("final admission failed");
      chunk = await host.request(
        principal,
        "storage/writeChunk",
        { write: begin.value.write, offset: 0, data: Buffer.from("xy").toString("base64") },
        caller.signal,
      );
      if (chunk.ok) {
        expect(
          (
            await host.request(
              principal,
              "storage/sealWrite",
              { write: begin.value.write },
              caller.signal,
            )
          ).ok,
        ).toBe(true);
        expect(
          (
            await host.request(
              principal,
              "storage/commitWrite",
              { write: begin.value.write, drainToken: request.token },
              caller.signal,
            )
          ).ok,
        ).toBe(true);
      }
      return { ok: true, value: { status: "submitted", writes: [] } };
    });
    const host = await createPersistenceHost(f.input);
    expect(
      (
        await host.request(
          principal,
          "storage/registerCheckpoint",
          { id: f.record().id, expectedRevision: f.record().revision },
          caller.signal,
        )
      ).ok,
    ).toBe(true);
    const draining = host.participant.drain(
      host.participant.freeze(owner, "shutdown", 10000),
      f.input.composition.dispatchDrain,
    );
    await entered.promise;
    const closing = host.dispose();
    if (cancel) caller.abort();
    release.resolve();
    const result = await draining;
    await closing;
    if (cancel) expect(chunk).toMatchObject({ error: { code: "PLUGIN_E_CANCELLED" } });
    else {
      expect(chunk).toMatchObject({ ok: true, value: { receivedBytes: 2 } });
      expect(result.blocker).toBe(false);
    }
    expect(f.input.composition.dispatchDrain).toHaveBeenCalledOnce();
  },
);

it.each([0, 11000])(
  "T5fix2 successful retry refreshes aggregate without redispatch or deadline renewal (%s)",
  async (retryAt) => {
    const f = checkpointFixture(),
      signal = new AbortController().signal;
    let now = 0,
      committed = false;
    const epoch = Date.now(),
      clock = vi.spyOn(Date, "now").mockImplementation(() => epoch + now);
    onTestFinished(() => clock.mockRestore());
    f.input.now = () => now;
    const publish = f.backend.engine.publish;
    f.backend.engine.reconcile = async (ticket) =>
      ticket.metadata.kind === "record" && !committed
        ? { disposition: "not-committed" }
        : publish(ticket);
    f.backend.engine.publishRecovery = vi.fn(async (ticket) => {
      committed = true;
      return publish(ticket);
    });
    const barriers = new Set<string>();
    const capture = f.backend.evidence.capture;
    f.backend.evidence.capture = (scope, deadline) => {
      const b = capture(scope, deadline);
      barriers.add(b.id);
      return b;
    };
    f.backend.evidence.flush = vi.fn<PersistenceBackend["evidence"]["flush"]>(async (barrier) => {
      if (!barriers.delete(barrier.id)) throw new Error("consumed barrier");
      return {
        completedMonotonicMs: f.input.now(),
        state: "saved",
        accepted: f.backend.evidence.tickets(barrier).map((t) => t.id),
        incomplete: [],
        unknown: [],
      };
    });
    f.input.composition.dispatchDrain = vi.fn<DrainDispatcher>(async (_owner, request) => {
      const begin = await host.request(
        principal,
        "storage/beginWrite",
        finalInput(f.record(), request),
        signal,
      );
      if (!begin.ok) throw new Error("final admission failed");
      expect(
        (await host.request(principal, "storage/sealWrite", { write: begin.value.write }, signal))
          .ok,
      ).toBe(true);
      return { ok: true, value: { status: "submitted", writes: [] } };
    });
    const host = await createPersistenceHost(f.input);
    expect(
      (
        await host.request(
          principal,
          "storage/registerCheckpoint",
          { id: f.record().id, expectedRevision: f.record().revision },
          signal,
        )
      ).ok,
    ).toBe(true);
    const offer = host.participant.freeze(owner, "shutdown", 10000);
    const before = await host.participant.drain(offer, f.input.composition.dispatchDrain);
    expect(before.state).toBe("retryable");
    const original = structuredClone(f.rows.get(before.recovery!)!);
    now = retryAt;
    expect((await host.participant.retry(before.recovery!, coreAction())).state).toBe("saved");
    const after = await host.participant.drain(offer, f.input.composition.dispatchDrain);
    expect(after).toMatchObject({ state: "saved", blocker: false });
    expect(f.rows.get(before.recovery!)?.ticket).toEqual(original.ticket);
    expect(f.rows.get(before.recovery!)?.expiresAt).toBe(original.expiresAt);
    expect(host.participant.freeze(owner, "shutdown", 50000).deadlineMonotonicMs).toBe(10000);
    expect(f.input.composition.dispatchDrain).toHaveBeenCalledOnce();
    expect(f.backend.engine.publishRecovery).toHaveBeenCalledOnce();
    expect(f.backend.evidence.flush).toHaveBeenCalledTimes(3);
    await host.dispose();
    expect(f.input.composition.dispatchDrain).toHaveBeenCalledOnce();
    expect(barriers.size).toBe(0);
  },
);

it.each([false, true])(
  "T5fix2 discard removes only the exact historical checkpoint (%s)",
  async (delayed) => {
    const f = checkpointFixture(),
      signal = new AbortController().signal;
    const reservationId = randomUUID(),
      sessionId = randomUUID();
    let active = true;
    f.input.reservations.validate = () =>
      active ? { owner, reservationId, sessionId, providerGeneration: 1 } : null;
    const host = await createPersistenceHost(f.input);
    const a = await host.request(
      principal,
      "storage/registerCheckpoint",
      { id: f.record().id, expectedRevision: f.record().revision, reservation: reservationId },
      signal,
    );
    if (!a.ok) throw new Error("registration failed");
    active = false;
    const offer = host.participant.endReservation(
      {
        owner,
        reservationId,
        sessionId,
        providerGeneration: 1,
        reason: "released",
        lastSequence: 1,
        endedMonotonicMs: 0,
        drain: { owner, reservationId, lastSequence: 1, expiresMonotonicMs: 10000 },
      },
      10000,
    )!;
    const report = await host.participant.drain(offer, f.input.composition.dispatchDrain);
    const entered = pause(),
      release = pause(),
      remove = f.backend.evidence.removeRecovery;
    f.backend.evidence.removeRecovery = async (id) => {
      entered.resolve();
      if (delayed) await release.promise;
      await remove(id);
    };
    const discarding = delayed
      ? host.participant.discard(report.recovery!, coreAction())
      : undefined;
    if (delayed) await entered.promise;
    const abandoning = host.request(
      principal,
      "storage/abandonCheckpoint",
      { checkpoint: a.value.checkpoint },
      signal,
    );
    if (delayed) {
      // Metadata joins the in-flight discard instead of racing its durable
      // removal. The non-delayed case still replaces before discarding A.
      let complete = false;
      void abandoning.then(() => {
        complete = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(complete).toBe(false);
      release.resolve();
    }
    expect((await abandoning).ok).toBe(true);
    const b = await host.request(
      principal,
      "storage/registerCheckpoint",
      { id: f.record().id, expectedRevision: f.record().revision },
      signal,
    );
    if (!b.ok) throw new Error("replacement registration failed");
    expect(b.value.checkpoint).not.toBe(a.value.checkpoint);
    release.resolve();
    expect(
      (await (discarding ?? host.participant.discard(report.recovery!, coreAction()))).blocker,
    ).toBe(false);
    expect(
      (
        await host.request(
          principal,
          "storage/abandonCheckpoint",
          { checkpoint: b.value.checkpoint },
          signal,
        )
      ).ok,
    ).toBe(true);
    expect(f.rows.size).toBe(1);
    await host.dispose();
  },
);

it("T5fix2 discarding one checkpoint preserves a different sealed write blocker", async () => {
  const f = checkpointFixture(),
    signal = new AbortController().signal,
    publish = f.backend.engine.publish;
  f.backend.engine.reconcile = async (ticket) =>
    ticket.metadata.kind === "record" ? { disposition: "not-committed" } : publish(ticket);
  const host = await createPersistenceHost(f.input),
    record = f.record();
  expect(
    (
      await host.request(
        principal,
        "storage/registerCheckpoint",
        { id: record.id, expectedRevision: record.revision },
        signal,
      )
    ).ok,
  ).toBe(true);
  const begin = await host.request(
    principal,
    "storage/beginWrite",
    {
      target: { mode: "create" },
      kind: record.kind,
      schemaVersion: 1,
      label: "",
      mediaType: "text/plain",
      byteLength: 0,
      sha256: record.sha256,
    },
    signal,
  );
  if (!begin.ok) throw new Error("ordinary admission failed");
  expect(
    (await host.request(principal, "storage/sealWrite", { write: begin.value.write }, signal)).ok,
  ).toBe(true);
  const offer = host.participant.freeze(owner, "shutdown", 10000);
  const before = await host.participant.drain(offer, f.input.composition.dispatchDrain);
  expect(before.records).toHaveLength(2);
  expect((await host.participant.discard(before.recovery!, coreAction())).blocker).toBe(false);
  const after = await host.participant.drain(offer, f.input.composition.dispatchDrain);
  expect(after.blocker).toBe(true);
  expect(after.records.map((r) => r.id)).toEqual([begin.value.id]);
  expect(host.participant.recoverySnapshot().items).toHaveLength(1);
  await host.dispose();
});

it.each(["other-checkpoint", "unknown-barrier"])(
  "T5fix2 retry preserves unrelated %s evidence",
  async (kind) => {
    const reconciled = vi.fn();
    const f = checkpointFixture(),
      signal = new AbortController().signal;
    f.input.reconciled = reconciled;
    const other = { ...f.record(), id: randomUUID(), checkpoint: "open" as const };
    f.backend.reads.stat = async (_owner, id) => (id === other.id ? other : f.record());
    let committed = false;
    const publish = f.backend.engine.publish;
    f.backend.engine.reconcile = async (t) =>
      t.metadata.kind === "record" && !committed ? { disposition: "not-committed" } : publish(t);
    f.backend.engine.publishRecovery = async (t) => {
      committed = true;
      return publish(t);
    };
    f.backend.evidence.flush = async (barrier) =>
      kind === "unknown-barrier" && committed
        ? {
            completedMonotonicMs: f.input.now(),
            state: "unknown",
            accepted: f.backend.evidence.tickets(barrier).map((t) => t.id),
            incomplete: [],
            unknown: ["unrelated-ticket"],
          }
        : {
            completedMonotonicMs: f.input.now(),
            state: "saved",
            accepted: f.backend.evidence.tickets(barrier).map((t) => t.id),
            incomplete: [],
            unknown: [],
          };
    f.input.composition.dispatchDrain = vi.fn<DrainDispatcher>(async (_owner, request) => {
      const begin = await host.request(
        principal,
        "storage/beginWrite",
        finalInput(f.record(), request),
        signal,
      );
      if (!begin.ok) throw new Error("final begin failed");
      expect(
        (await host.request(principal, "storage/sealWrite", { write: begin.value.write }, signal))
          .ok,
      ).toBe(true);
      return { ok: true, value: { status: "submitted", writes: [] } };
    });
    const host = await createPersistenceHost(f.input);
    for (const record of kind === "other-checkpoint" ? [f.record(), other] : [f.record()])
      expect(
        (
          await host.request(
            principal,
            "storage/registerCheckpoint",
            { id: record.id, expectedRevision: record.revision },
            signal,
          )
        ).ok,
      ).toBe(true);
    const offer = host.participant.freeze(owner, "shutdown", 10000);
    const before = await host.participant.drain(offer, f.input.composition.dispatchDrain);
    expect((await host.participant.retry(before.recovery!, coreAction())).state).toBe("saved");
    const after = await host.participant.drain(offer, f.input.composition.dispatchDrain);
    expect(after.blocker).toBe(true);
    expect(reconciled).toHaveBeenCalledExactlyOnceWith(before.recovery, after);
    expect(after.records.find((r) => r.id === f.record().id)?.final).toBe(true);
    if (kind === "other-checkpoint")
      expect(after.records.find((r) => r.id === other.id)?.final).toBe(false);
    else expect(after.state).toBe("uncertain");
    expect(f.input.composition.dispatchDrain).toHaveBeenCalledOnce();
    await host.dispose();
  },
);

it("T5fix2 discarded sealed identity stays resolved after terminal group retention", async () => {
  const reconciled = vi.fn();
  const f = checkpointFixture(),
    signal = new AbortController().signal;
  let now = 0;
  f.input.now = () => now;
  f.input.reconciled = reconciled;
  const publish = f.backend.engine.publish;
  f.backend.engine.reconcile = async (t) =>
    t.metadata.kind === "record" ? { disposition: "not-committed" } : publish(t);
  const host = await createPersistenceHost(f.input),
    record = f.record();
  const begin = await host.request(
    principal,
    "storage/beginWrite",
    {
      target: { mode: "create" },
      kind: record.kind,
      schemaVersion: 1,
      label: "",
      mediaType: "text/plain",
      byteLength: 0,
      sha256: record.sha256,
    },
    signal,
  );
  if (!begin.ok) throw new Error("admission failed");
  expect(
    (await host.request(principal, "storage/sealWrite", { write: begin.value.write }, signal)).ok,
  ).toBe(true);
  const offer = host.participant.freeze(owner, "shutdown", 10000);
  const before = await host.participant.drain(offer, f.input.composition.dispatchDrain);
  expect((await host.participant.discard(before.recovery!, coreAction())).blocker).toBe(false);
  expect(reconciled).toHaveBeenCalledExactlyOnceWith(
    before.recovery,
    expect.objectContaining({ state: "saved", blocker: false, pendingSettings: false, errors: [] }),
  );
  expect((await host.participant.drain(offer, f.input.composition.dispatchDrain)).blocker).toBe(
    false,
  );
  now = 120001;
  const again = await host.participant.drain(
    host.participant.freeze(owner, "shutdown", now),
    f.input.composition.dispatchDrain,
  );
  expect(again.blocker).toBe(false);
  expect(host.participant.recoverySnapshot().items).toHaveLength(0);
  await host.dispose();
});

it.each([false, true])(
  "T5fix shutdown permits the original final continuation (already draining=%s)",
  async (already) => {
    const f = checkpointFixture(),
      signal = new AbortController().signal;
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((r) => {
      entered = r;
    });
    const paused = new Promise<void>((r) => {
      release = r;
    });
    const results: boolean[] = [];
    f.input.composition.dispatchDrain = async (_owner, request) => {
      entered();
      if (already) await paused;
      const record = f.record();
      const ordinary = await host.request(
        principal,
        "storage/beginWrite",
        {
          target: { mode: "create" },
          kind: record.kind,
          schemaVersion: 1,
          label: "",
          mediaType: "text/plain",
          byteLength: 0,
          sha256: record.sha256,
        },
        signal,
      );
      expect(ordinary.ok).toBe(false);
      const begin = await host.request(
        principal,
        "storage/beginWrite",
        {
          target: { mode: "replace", id: record.id, expectedRevision: record.revision },
          kind: record.kind,
          schemaVersion: 1,
          label: "",
          mediaType: "text/plain",
          byteLength: 0,
          sha256: record.sha256,
          checkpoint: { handle: request.checkpoints[0]!.checkpoint, phase: "final" },
          drainToken: request.token,
        },
        signal,
      );
      results.push(begin.ok);
      if (begin.ok) {
        results.push(
          (await host.request(principal, "storage/sealWrite", { write: begin.value.write }, signal))
            .ok,
        );
        results.push(
          (
            await host.request(
              principal,
              "storage/commitWrite",
              { write: begin.value.write, drainToken: request.token },
              signal,
            )
          ).ok,
        );
      }
      return { ok: true, value: { status: "submitted", writes: [] } };
    };
    const host = await createPersistenceHost(f.input);
    expect(
      (
        await host.request(
          principal,
          "storage/registerCheckpoint",
          {
            id: f.record().id,
            expectedRevision: f.record().revision,
          },
          signal,
        )
      ).ok,
    ).toBe(true);
    let draining: Promise<unknown> | undefined;
    if (already) {
      draining = host.participant.drain(
        host.participant.freeze(owner, "shutdown", 10000),
        f.input.composition.dispatchDrain,
      );
      await started;
    }
    const closing = host.dispose();
    release?.();
    await closing;
    await draining;
    expect(results).toEqual([true, true, true]);
    expect(f.record().checkpoint).toBe("final");
  },
);

it.each(["open", "final", "none"] as const)(
  "T5fix retry distinguishes committed %s checkpoints",
  async (checkpoint) => {
    const f = checkpointFixture(),
      record = { ...f.record(), checkpoint },
      id = randomUUID();
    const ticket: PublicationTicket = {
      id: randomUUID(),
      owner,
      deadlineMonotonicMs: 10000,
      metadata: { kind: "record", record, deleted: false },
      target: { kind: "record", id: record.id, expectedRevision: null },
    };
    f.rows.set(id, {
      id,
      owner,
      ticket,
      sealedPin: randomUUID(),
      expiresAt: Date.now() + 30000,
      report: {
        recovery: id,
        state: "retryable",
        blocker: true,
        pendingSettings: false,
        records: [
          {
            id: record.id,
            committedRevision: null,
            final: false,
            payload: "complete-staging",
            expiresAt: Date.now() + 30000,
          },
        ],
        errors: [],
      },
    });
    const host = await createPersistenceHost(f.input);
    const result = await host.participant.retry(id, {
      actionToken: randomUUID(),
      scope: { hostEpoch: owner.hostEpoch, workbenchInstance: randomUUID() },
    });
    expect(result.state).toBe(checkpoint === "open" ? "checkpoint-only" : "saved");
    expect(result.blocker).toBe(checkpoint === "open");
    expect(result.records[0]?.final).toBe(checkpoint === "final");
    await host.dispose();
  },
);

it("T5fix known discard frees checkpoint slots without reviving old generations", async () => {
  const f = checkpointFixture(),
    host = await createPersistenceHost(f.input),
    signal = new AbortController().signal;
  const oldOwners = [];
  for (let generation = 1; generation <= 2; generation++) {
    const old = { ...owner, generation, processEpoch: randomUUID() };
    oldOwners.push(old);
    expect(
      (
        await host.request(
          { ...principal, owner: old },
          "storage/registerCheckpoint",
          {
            id: randomUUID(),
            expectedRevision: f.record().revision,
          },
          signal,
        )
      ).ok,
    ).toBe(true);
    const report = await host.participant.ownerLost(old);
    expect(
      (
        await host.participant.discard(report.recovery!, {
          actionToken: randomUUID(),
          scope: { hostEpoch: owner.hostEpoch, workbenchInstance: randomUUID() },
        })
      ).blocker,
    ).toBe(false);
  }
  expect(f.rows.size).toBe(0);
  for (const old of oldOwners)
    expect(
      (
        await host.request(
          { ...principal, owner: old },
          "storage/registerCheckpoint",
          { id: randomUUID(), expectedRevision: f.record().revision },
          signal,
        )
      ).ok,
    ).toBe(false);
  expect(
    (
      await host.request(
        { ...principal, owner: { ...owner, generation: 3, processEpoch: randomUUID() } },
        "storage/registerCheckpoint",
        {
          id: randomUUID(),
          expectedRevision: f.record().revision,
        },
        signal,
      )
    ).ok,
  ).toBe(true);
  await host.dispose();
});

it("T5fix owner identity capacity fails closed instead of TTL-evicting revocation", async () => {
  const f = checkpointFixture();
  let now = 0;
  f.input.now = () => now;
  const host = await createPersistenceHost(f.input),
    signal = new AbortController().signal;
  for (let generation = 1; generation <= 64; generation++) {
    const current = { ...owner, generation, processEpoch: randomUUID() };
    expect(
      (
        await host.request(
          { ...principal, owner: current },
          "storage/stat",
          { id: f.record().id },
          signal,
        )
      ).ok,
    ).toBe(true);
    await host.participant.ownerLost(current);
  }
  now = 120001;
  expect(
    await host.request(
      { ...principal, owner: { ...owner, generation: 65 } },
      "storage/stat",
      { id: f.record().id },
      signal,
    ),
  ).toMatchObject({ error: { code: "PLUGIN_E_RESOURCE_LIMIT" } });
  await host.dispose();
});

it.each([
  ["discard", "flush"],
  ["retry", "flush"],
  ["discard", "retain"],
  ["retry", "retain"],
  ["discard", "action"],
  ["retry", "action"],
  ["discard", "queued"],
  ["retry", "queued"],
] as const)(
  "T5fix3 %s survives an old report awaiting %s in live and durable recovery",
  async (operation, boundary) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    onTestFinished(() => clock.mockRestore());
    const f = checkpointFixture(),
      signal = new AbortController().signal;
    const actionFirst = boundary === "action" || boundary === "queued";
    const actionEntered = pause(),
      actionRelease = pause();
    const reservationId = randomUUID(),
      sessionId = randomUUID();
    let active = true,
      committed = false;
    f.input.reservations.validate = () =>
      active ? { owner, reservationId, sessionId, providerGeneration: 1 } : null;
    const publish = f.backend.engine.publish;
    f.backend.engine.reconcile = async (ticket) =>
      ticket.metadata.kind === "record" && !committed
        ? { disposition: "not-committed" }
        : publish(ticket);
    f.backend.engine.publishRecovery = vi.fn(async (ticket) => {
      if (actionFirst) {
        actionEntered.resolve();
        await actionRelease.promise;
      }
      committed = true;
      return publish(ticket);
    });
    f.input.composition.dispatchDrain = vi.fn<DrainDispatcher>(async (_owner, request) => {
      if (operation === "retry") {
        const begin = await host.request(
          principal,
          "storage/beginWrite",
          finalInput(f.record(), request),
          signal,
        );
        if (!begin.ok) throw new Error("final admission failed");
        expect(
          (await host.request(principal, "storage/sealWrite", { write: begin.value.write }, signal))
            .ok,
        ).toBe(true);
      }
      return { ok: true, value: { status: "submitted", writes: [] } };
    });
    const host = await createPersistenceHost(f.input);
    expect(
      (
        await host.request(
          principal,
          "storage/registerCheckpoint",
          {
            id: f.record().id,
            expectedRevision: f.record().revision,
            reservation: reservationId,
          },
          signal,
        )
      ).ok,
    ).toBe(true);
    active = false;
    const target = host.participant.endReservation(
      {
        owner,
        reservationId,
        sessionId,
        providerGeneration: 1,
        reason: "released",
        lastSequence: 1,
        endedMonotonicMs: 0,
        drain: { owner, reservationId, lastSequence: 1, expiresMonotonicMs: 10000 },
      },
      10000,
    )!;
    const first = await host.participant.drain(target, f.input.composition.dispatchDrain);
    expect(first.blocker).toBe(true);
    const original = structuredClone(f.rows.get(first.recovery!)!);
    const entered = pause(),
      release = pause(),
      durable = pause();
    let paused = false;
    const seen = new Set<string>();
    f.backend.evidence.flush = async (barrier) => {
      expect(seen.has(barrier.id)).toBe(false);
      seen.add(barrier.id);
      if (boundary !== "retain" && !paused) {
        paused = true;
        entered.resolve();
        if (boundary !== "queued") await release.promise;
      }
      return {
        completedMonotonicMs: f.input.now(),
        state: "saved",
        accepted: f.backend.evidence.tickets(barrier).map((t) => t.id),
        incomplete: [],
        unknown: [],
      };
    };
    const save = f.backend.evidence.saveRecovery,
      remove = f.backend.evidence.removeRecovery;
    let actionDurable = false,
      retainedWrites = 0;
    f.backend.evidence.saveRecovery = async (row) => {
      if (row.report.state !== "saved") retainedWrites++;
      if (boundary === "retain" && !paused) {
        paused = true;
        entered.resolve();
        await release.promise;
      }
      await save(row);
      if (row.report.state === "saved") {
        actionDurable = true;
        durable.resolve();
      }
    };
    f.backend.evidence.removeRecovery = async (id) => {
      if (actionFirst) {
        actionEntered.resolve();
        await actionRelease.promise;
      }
      await remove(id);
      actionDurable = true;
      durable.resolve();
    };
    // In the action case the report starts after action admission, but before
    // its mutation completes. Admission-only invalidation cannot protect it.
    let acting = actionFirst
      ? host.participant[operation](first.recovery!, coreAction())
      : undefined;
    if (acting) await actionEntered.promise;
    const offer = host.participant.freeze(owner, "shutdown", 10000);
    const draining = host.participant.drain(offer, f.input.composition.dispatchDrain);
    await entered.promise;
    acting ??= host.participant[operation](first.recovery!, coreAction());
    let actionOvertookRetain = false;
    if (boundary !== "retain") {
      // Let this report reach retain while the action still holds the queue.
      if (boundary === "queued") await new Promise<void>((resolve) => setTimeout(resolve, 0));
      actionRelease.resolve();
      await durable.promise;
      // Let the post-durability notification join the paused original report.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    } else {
      // Once retain entered saveRecovery, the action must join that write, not
      // remove/save alongside it and allow its late completion to undo the action.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      actionOvertookRetain = actionDurable || committed;
    }
    release.resolve();
    await draining;
    expect((await acting).blocker).toBe(false);
    const verify = () => {
      const items = host.participant.recoverySnapshot().items;
      if (operation === "discard") {
        expect(items).toHaveLength(0);
        expect(f.rows.size).toBe(0);
      } else {
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          id: first.recovery,
          state: "saved",
          payload: "checkpoint-only",
          committedRevision: f.record().revision,
        });
        expect(items[0]!.actions.map((a) => a.kind)).not.toContain("retry");
        expect(f.rows.size).toBe(1);
        expect(f.rows.get(first.recovery!)?.report).toMatchObject({
          state: "saved",
          blocker: false,
          records: [
            { committedRevision: f.record().revision, final: true, payload: "checkpoint-only" },
          ],
        });
        expect(f.rows.get(first.recovery!)?.ticket).toEqual(original.ticket);
        expect(f.rows.get(first.recovery!)?.expiresAt).toBe(original.expiresAt);
      }
    };
    try {
      expect(await host.participant.drain(offer, f.input.composition.dispatchDrain)).toMatchObject({
        state: "saved",
        blocker: false,
      });
      verify();
      expect(await host.participant.drain(offer, f.input.composition.dispatchDrain)).toMatchObject({
        state: "saved",
        blocker: false,
      });
    } finally {
      await host.dispose();
    }
    verify();
    await host.dispose();
    verify();
    expect(f.input.composition.dispatchDrain).toHaveBeenCalledOnce();
    expect(f.backend.engine.publishRecovery).toHaveBeenCalledTimes(operation === "retry" ? 1 : 0);
    expect(actionOvertookRetain).toBe(false);
    if (boundary !== "retain") expect(retainedWrites).toBe(0);
    expect(offer.deadlineMonotonicMs).toBe(10000);
  },
);

it.each([false, true])(
  "mixed registered finals classify recovery per target (unknown flush: %s)",
  async (unknown) => {
    const wall = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(wall);
    onTestFinished(() => clock.mockRestore());
    const f = checkpointFixture(),
      signal = new AbortController().signal;
    const failed = f.record(),
      saved = { ...failed, id: randomUUID() };
    const records = new Map([failed, saved].map((record) => [record.id, record]));
    const committed = new Map<string, PublicationTicket>();
    const finals: PublicationTicket[] = [];
    let now = 0;
    f.input.now = () => now;
    f.backend.reads.stat = async (_owner, id) => records.get(id)!;
    const commit = (ticket: PublicationTicket) => {
      committed.set(ticket.id, ticket);
      if (ticket.metadata.kind === "record")
        records.set(ticket.metadata.record.id, ticket.metadata.record);
      return {
        disposition: "committed" as const,
        receipt: {
          revision:
            ticket.metadata.kind === "record" ? ticket.metadata.record.revision : failed.revision,
          commitId: ticket.id,
          durability: "file-sync-only" as const,
        },
      };
    };
    f.backend.engine.publish = vi.fn<PersistenceBackend["engine"]["publish"]>(async (ticket) => {
      if (ticket.metadata.kind === "record") {
        finals.push(ticket);
        if (ticket.metadata.record.id === failed.id) return { disposition: "not-committed" };
      }
      return commit(ticket);
    });
    f.backend.engine.reconcile = async (ticket) =>
      committed.has(ticket.id) ? commit(ticket) : { disposition: "not-committed" };
    f.backend.engine.publishRecovery = vi.fn(async (ticket) => commit(ticket));
    f.backend.evidence.flush = async (barrier) => {
      const tickets = f.backend.evidence.tickets(barrier);
      const incomplete = tickets
        .filter((ticket) => !committed.has(ticket.id))
        .map((ticket) => ticket.id);
      return {
        completedMonotonicMs: f.input.now(),
        state: unknown ? "unknown" : incomplete.length ? "failed" : "saved",
        accepted: tickets.map((ticket) => ticket.id),
        incomplete,
        unknown: unknown ? incomplete : [],
      };
    };
    const host = await createPersistenceHost(f.input);
    onTestFinished(() => host.dispose());
    for (const record of records.values()) {
      expect(
        (
          await host.request(
            principal,
            "storage/registerCheckpoint",
            {
              id: record.id,
              expectedRevision: record.revision,
            },
            signal,
          )
        ).ok,
      ).toBe(true);
    }
    const dispatch = vi.fn<DrainDispatcher>(async (_owner, request) => {
      const writes: string[] = [];
      for (const checkpoint of request.checkpoints) {
        const begin = await host.request(
          principal,
          "storage/beginWrite",
          {
            ...finalInput(checkpoint.record, request),
            checkpoint: { handle: checkpoint.checkpoint, phase: "final" },
          },
          signal,
        );
        if (!begin.ok) throw new Error("final admission failed");
        const write = begin.value.write;
        expect((await host.request(principal, "storage/sealWrite", { write }, signal)).ok).toBe(
          true,
        );
        const result = await host.request(
          principal,
          "storage/commitWrite",
          {
            write,
            drainToken: request.token,
          },
          signal,
        );
        expect(result.ok).toBe(checkpoint.record.id === saved.id);
        if (result.ok) writes.push(write);
        else
          expect(
            await host.request(principal, "storage/writeStatus", { write }, signal),
          ).toMatchObject({ ok: true, value: { state: "sealed" } });
      }
      return { ok: true, value: { status: "submitted", writes } };
    });
    const offer = host.participant.freeze(owner, "shutdown", 10000);
    expect(await host.participant.drain(offer, dispatch)).toMatchObject({
      state: unknown ? "uncertain" : "retryable",
      blocker: true,
    });
    expect(
      finals.map((ticket) => ticket.metadata.kind === "record" && ticket.metadata.record.id),
    ).toEqual([failed.id, saved.id]);
    const snapshot = host.recovery.snapshot().items;
    expect(snapshot).toHaveLength(2);
    const failedRow = snapshot.find((row) => row.recordId === failed.id)!;
    const savedRow = snapshot.find((row) => row.recordId === saved.id)!;
    expect(failedRow).toMatchObject({
      state: unknown ? "uncertain" : "retryable",
      payload: "complete-staging",
    });
    expect(savedRow).toMatchObject({
      state: unknown ? "uncertain" : "saved",
      payload: "checkpoint-only",
    });
    expect(
      snapshot
        .filter((row) => row.actions.some((action) => action.kind === "retry"))
        .map((row) => row.recordId),
    ).toEqual(unknown ? [] : [failed.id]);
    expect(f.rows.get(savedRow.id)?.report.blocker).toBe(unknown);
    expect(f.rows.get(savedRow.id)?.ticket).toBeNull();
    const original = structuredClone(f.rows.get(failedRow.id)!);
    expect(original.ticket?.id).toBe(finals[0]!.id);
    expect(original.sealedPin).not.toBeNull();
    const savedEvidence = structuredClone(f.rows.get(savedRow.id));
    now = 1000;
    clock.mockReturnValue(wall + now);
    expect(await host.participant.drain(offer, dispatch)).toMatchObject({ blocker: true });
    expect(f.rows.get(failedRow.id)?.expiresAt).toBe(original.expiresAt);
    if (!unknown) {
      expect(await host.participant.retry(failedRow.id, coreAction())).toMatchObject({
        state: "saved",
        blocker: false,
      });
      expect(await host.participant.drain(offer, dispatch)).toMatchObject({
        state: "saved",
        blocker: false,
      });
      expect(f.backend.engine.publishRecovery).toHaveBeenCalledOnce();
      expect(f.rows.get(failedRow.id)).toMatchObject({
        ticket: original.ticket,
        expiresAt: original.expiresAt,
        report: { state: "saved", blocker: false },
      });
      expect(
        host.recovery
          .snapshot()
          .items.every((row) => row.actions.every((action) => action.kind !== "retry")),
      ).toBe(true);
    }
    expect(f.rows.size).toBe(2);
    expect(f.rows.get(savedRow.id)).toEqual(savedEvidence);
    expect(dispatch).toHaveBeenCalledOnce();
  },
);

/** Actual retained original RPC channel; only backend I/O is the existing test double. */
async function retainedDrainFixture(outcome: "saved" | "sealed" = "saved") {
  const f = checkpointFixture();
  let live = true,
    permitted = true,
    clock = 0;
  f.input.composition.sources.current = () => live;
  f.input.hasPermission = () => live && permitted;
  f.input.now = () => clock;
  f.backend.engine.reserveFinal = vi.fn(f.backend.engine.reserveFinal!);
  const publish = f.backend.engine.publish;
  if (outcome === "sealed")
    f.backend.engine.publish = async (ticket) =>
      ticket.metadata.kind === "record" ? { disposition: "not-committed" } : publish(ticket);
  const host = await createPersistenceHost(f.input);
  const [a, b] = createMemoryChannelPair();
  const peer = new RpcPeer(a),
    child = new RpcPeer(b);
  let routesAdmitted = true;
  const detach = bindPersistenceRoutes170({
    context: { peer, owner, principal: () => principal, requirements: [] },
    host,
    attachment: {
      owner,
      negotiated: vi.fn(),
      activate: vi.fn(),
      abandon: vi.fn(),
      dispose: vi.fn(),
    },
    apiVersion: () => "1.7.0",
    admitted: () => live && routesAdmitted,
  });
  const row = new RetainedPersistenceChannel(
    owner,
    peer,
    () => clock,
    async () => {
      await host.participant.ownerLost(owner);
    },
  );
  row.negotiated("1.7.0");
  const registered = await child.request("storage/registerCheckpoint", {
    id: f.record().id,
    expectedRevision: f.record().revision,
  });
  if (!registered.ok) throw new Error("checkpoint registration failed");
  onTestFinished(async () => {
    detach();
    await host.participant.ownerLost(owner);
    peer.close();
    child.close();
    await host.dispose();
  });
  return {
    ...f,
    host,
    peer,
    child,
    row,
    registered,
    detach,
    withdrawRoutes() {
      routesAdmitted = false;
    },
    revoke() {
      live = false;
    },
    denyPermission() {
      permitted = false;
    },
    time(value: number) {
      clock = value;
    },
  };
}

it.each(["saved", "sealed"] as const)(
  "retained drain completes original final RPCs after ordinary admission is revoked (%s)",
  async (outcome) => {
    const f = await retainedDrainFixture(outcome);
    const reserveFinal = vi.mocked(f.backend.engine.reserveFinal!);
    const results: unknown[] = [];
    const callback = vi.fn(async (request: DrainRequest) => {
      const begin = await f.child.request("storage/beginWrite", {
        ...finalInput(f.record(), request),
        byteLength: 2,
        sha256: createHash("sha256").update("xy").digest("hex"),
      });
      results.push(begin);
      if (!begin.ok)
        return { ok: true as const, value: { status: "checkpoint-only" as const, writes: [] } };
      const write = begin.value.write;
      results.push(
        await f.child.request("storage/writeChunk", {
          write,
          offset: 0,
          data: Buffer.from("xy").toString("base64"),
        }),
      );
      results.push(await f.child.request("storage/sealWrite", { write }));
      results.push(await f.child.request("storage/writeStatus", { write }));
      results.push(
        await f.child.request("storage/commitWrite", { write, drainToken: request.token }),
      );
      if (outcome === "sealed")
        results.push(await f.child.request("storage/writeStatus", { write }));
      return { ok: true as const, value: { status: "submitted" as const, writes: [write] } };
    });
    f.child.handle("storage/drain", callback);
    f.revoke();
    const offer = f.host.participant.freeze(owner, "disable", 10000);
    const report = await f.host.participant.drain(offer, f.row.dispatch);
    expect(callback).toHaveBeenCalledOnce();
    expect(results.slice(0, 4)).toHaveLength(4);
    expect(results.slice(0, 4).every((r) => (r as { ok: boolean }).ok)).toBe(true);
    expect(reserveFinal).toHaveBeenCalledOnce();
    expect(reserveFinal.mock.calls[0]![2]).toMatchObject({
      owner,
      token: offer.token,
      checkpoint: f.registered.value.checkpoint,
      deadlineMonotonicMs: 10000,
    });
    if (outcome === "saved") {
      expect(results[4]).toMatchObject({ ok: true, value: { record: { checkpoint: "final" } } });
      expect(report).toMatchObject({ state: "saved", blocker: false });
    } else {
      expect(results[4]).toMatchObject({ ok: false, error: { code: "PLUGIN_E_STORAGE_IO" } });
      expect(results[5]).toMatchObject({ ok: true, value: { state: "sealed" } });
      expect(report).toMatchObject({
        state: "retryable",
        blocker: true,
        records: [{ payload: "complete-staging" }],
      });
    }
    expect(f.input.composition.sources.current(owner)).toBe(false);
    expect(f.input.hasPermission(principal, "storage.write")).toBe(false);
  },
);

it("shutdown withdrawal permits only the frozen final request while the owner remains live", async () => {
  const f = await retainedDrainFixture();
  f.withdrawRoutes();
  const offer = f.host.participant.freeze(owner, "shutdown", 10000);
  const input = finalInput(f.record(), {
    token: offer.token,
    reason: offer.reason,
    remainingMs: 10000,
    checkpoints: [...offer.checkpoints],
    writes: [],
  });
  await expect(f.child.request("storage/stat", { id: f.record().id })).rejects.toThrow(
    "Original admitted owner required",
  );
  const begin = await f.child.request("storage/beginWrite", input);
  expect(begin.ok).toBe(true);
  expect(f.input.composition.sources.current(owner)).toBe(true);
  if (begin.ok)
    expect((await f.child.request("storage/abortWrite", { write: begin.value.write })).ok).toBe(
      true,
    );
});

it.each(["forged", "expired", "lost", "detached", "permission", "ordinary"] as const)(
  "the actual retained RPC route rejects %s final admission",
  async (stop) => {
    const f = await retainedDrainFixture();
    f.withdrawRoutes();
    if (stop !== "permission") f.revoke();
    else f.denyPermission();
    const offer = f.host.participant.freeze(owner, "disable", 10000);
    const input = finalInput(f.record(), {
      token: offer.token,
      reason: offer.reason,
      remainingMs: 10000,
      checkpoints: [...offer.checkpoints],
      writes: [],
    });
    if (stop === "forged") input.drainToken = randomUUID();
    if (stop === "ordinary") {
      delete input.drainToken;
      delete input.checkpoint;
    }
    if (stop === "expired") f.time(10000);
    if (stop === "lost") await f.host.participant.ownerLost(owner);
    if (stop === "detached") f.detach();
    if (stop === "permission") {
      expect(await f.child.request("storage/beginWrite", input)).toMatchObject({
        ok: false,
        error: { code: "PLUGIN_E_PERMISSION_DENIED" },
      });
    } else {
      await expect(f.child.request("storage/beginWrite", input)).rejects.toThrow(
        "Original admitted owner required",
      );
    }
    expect(f.backend.engine.reserveFinal).not.toHaveBeenCalled();
  },
);

it("retained drain does not restore normal permission or allow forged final requests", async () => {
  const f = await retainedDrainFixture(),
    signal = new AbortController().signal;
  f.revoke();
  const offer = f.host.participant.freeze(owner, "disable", 10000);
  const request: DrainRequest = {
    token: offer.token,
    reason: offer.reason,
    remainingMs: 10000,
    checkpoints: [...offer.checkpoints],
    writes: [],
  };
  const valid = finalInput(f.record(), request);
  const reserve = vi.mocked(f.backend.engine.reserveFinal!);
  for (const changed of [
    { ...valid, drainToken: randomUUID() },
    { ...valid, checkpoint: { handle: randomUUID(), phase: "final" as const } },
    {
      ...valid,
      checkpoint: { handle: f.registered.value.checkpoint, phase: "checkpoint" as const },
    },
    { ...valid, target: { mode: "create" as const } },
    {
      ...valid,
      target: { mode: "replace" as const, id: randomUUID(), expectedRevision: f.record().revision },
    },
  ])
    expect(await f.host.request(principal, "storage/beginWrite", changed, signal)).toMatchObject({
      ok: false,
    });
  for (const field of [
    "sourceKey",
    "pluginId",
    "generation",
    "hostEpoch",
    "processEpoch",
  ] as const) {
    const foreign = {
      ...principal,
      owner: { ...owner, [field]: field === "generation" ? owner.generation + 1 : randomUUID() },
    };
    expect(await f.host.request(foreign, "storage/beginWrite", valid, signal)).toMatchObject({
      ok: false,
    });
  }
  const ordinary = { ...valid };
  delete ordinary.checkpoint;
  delete ordinary.drainToken;
  expect(await f.host.request(principal, "storage/beginWrite", ordinary, signal)).toMatchObject({
    error: { code: "PLUGIN_E_PERMISSION_DENIED" },
  });
  expect(
    await f.host.request(principal, "storage/stat", { id: f.record().id }, signal),
  ).toMatchObject({ error: { code: "PLUGIN_E_PERMISSION_DENIED" } });
  expect(await f.host.request(principal, "settings/read", {} as never, signal)).toMatchObject({
    error: { code: "PLUGIN_E_PERMISSION_DENIED" },
  });
  expect(reserve).not.toHaveBeenCalled();
});

it.each(["permission", "expired", "lost", "aborted"] as const)(
  "retained drain cannot bypass %s before final admission",
  async (stop) => {
    const f = await retainedDrainFixture(),
      caller = new AbortController();
    if (stop !== "permission") f.revoke();
    else f.denyPermission();
    const offer = f.host.participant.freeze(owner, "disable", 10000);
    const input = finalInput(f.record(), {
      token: offer.token,
      reason: offer.reason,
      remainingMs: 10000,
      checkpoints: [...offer.checkpoints],
      writes: [],
    });
    if (stop === "expired") f.time(10000);
    if (stop === "lost") await f.host.participant.ownerLost(owner);
    if (stop === "aborted") caller.abort();
    const reserve = vi.mocked(f.backend.engine.reserveFinal!);
    expect(
      await f.host.request(principal, "storage/beginWrite", input, caller.signal),
    ).toMatchObject({ ok: false });
    expect(reserve).not.toHaveBeenCalled();
  },
);

it.each(["expired", "lost", "aborted"] as const)(
  "retained drain revalidates %s during an admitted short write",
  async (stop) => {
    const f = await retainedDrainFixture(),
      caller = new AbortController();
    const entered = pause(),
      release = pause();
    const append = vi.fn(async (_ticket, offset: number, _bytes: Uint8Array) => {
      entered.resolve();
      await release.promise;
      return offset + 1;
    });
    f.backend.engine.append = append;
    f.revoke();
    const offer = f.host.participant.freeze(owner, "disable", 10000);
    const input = {
      ...finalInput(f.record(), {
        token: offer.token,
        reason: offer.reason,
        remainingMs: 10000,
        checkpoints: [...offer.checkpoints],
        writes: [],
      }),
      byteLength: 2,
      sha256: createHash("sha256").update("xy").digest("hex"),
    };
    const begin = await f.host.request(principal, "storage/beginWrite", input, caller.signal);
    if (!begin.ok) throw new Error("final admission failed");
    const pending = f.host.request(
      principal,
      "storage/writeChunk",
      { write: begin.value.write, offset: 0, data: Buffer.from("xy").toString("base64") },
      caller.signal,
    );
    await entered.promise;
    let lost: Promise<unknown> | undefined;
    if (stop === "expired") f.time(10000);
    if (stop === "lost") lost = f.host.participant.ownerLost(owner);
    if (stop === "aborted") caller.abort();
    release.resolve();
    expect(await pending).toMatchObject({ ok: false });
    expect(append).toHaveBeenCalledOnce();
    expect(
      await f.host.request(
        principal,
        "storage/commitWrite",
        { write: begin.value.write, drainToken: offer.token },
        caller.signal,
      ),
    ).toMatchObject({ ok: false });
    await lost;
  },
);

it("retained drain ticket cannot be continued by a replacement owner or another token", async () => {
  const f = await retainedDrainFixture(),
    signal = new AbortController().signal;
  f.revoke();
  const offer = f.host.participant.freeze(owner, "disable", 10000);
  const input = finalInput(f.record(), {
    token: offer.token,
    reason: offer.reason,
    remainingMs: 10000,
    checkpoints: [...offer.checkpoints],
    writes: [],
  });
  const begin = await f.host.request(principal, "storage/beginWrite", input, signal);
  if (!begin.ok) throw new Error("final admission failed");
  const replacement = { ...principal, owner: { ...owner, processEpoch: randomUUID() } };
  for (const method of ["storage/sealWrite", "storage/writeStatus", "storage/abortWrite"] as const)
    expect(
      await f.host.request(replacement, method, { write: begin.value.write }, signal),
    ).toMatchObject({ ok: false });
  expect(
    await f.host.request(
      principal,
      "storage/commitWrite",
      { write: begin.value.write, drainToken: randomUUID() },
      signal,
    ),
  ).toMatchObject({ ok: false });
  expect(
    await f.host.request(principal, "storage/abortWrite", { write: begin.value.write }, signal),
  ).toMatchObject({ ok: true });
});

it("retained drain does not make a stale ordinary owner live when permissions remain granted", async () => {
  const f = await retainedDrainFixture(),
    signal = new AbortController().signal;
  f.input.hasPermission = () => true;
  f.revoke();
  f.host.participant.freeze(owner, "disable", 10000);
  expect(
    await f.host.request(
      principal,
      "storage/beginWrite",
      {
        target: { mode: "create" },
        kind: "test.record",
        schemaVersion: 1,
        label: "ordinary",
        mediaType: "text/plain",
        byteLength: 0,
        sha256: f.record().sha256,
      },
      signal,
    ),
  ).toMatchObject({ error: { code: "PLUGIN_E_STALE_RESOURCE" } });
  expect(await f.host.request(principal, "settings/read", {} as never, signal)).toMatchObject({
    error: { code: "PLUGIN_E_STALE_RESOURCE" },
  });
  expect(
    await f.host.request(
      principal,
      "storage/registerCheckpoint",
      {
        id: randomUUID(),
        expectedRevision: f.record().revision,
      },
      signal,
    ),
  ).toMatchObject({ error: { code: "PLUGIN_E_STALE_RESOURCE" } });
});

it.each(["retry", "discard"] as const)(
  "rejects substituted recovery descriptors during %s",
  async (operation) => {
    const f = checkpointFixture(),
      signal = new AbortController().signal;
    f.input.composition.dispatchDrain = vi.fn<DrainDispatcher>(async (_owner, request) => {
      const begin = await host.request(
        principal,
        "storage/beginWrite",
        finalInput(f.record(), request),
        signal,
      );
      if (!begin.ok) throw new Error("final admission failed");
      expect(
        (await host.request(principal, "storage/sealWrite", { write: begin.value.write }, signal))
          .ok,
      ).toBe(true);
      return { ok: true, value: { status: "submitted", writes: [] } };
    });
    const host = await createPersistenceHost(f.input);
    expect(
      (
        await host.request(
          principal,
          "storage/registerCheckpoint",
          { id: f.record().id, expectedRevision: f.record().revision },
          signal,
        )
      ).ok,
    ).toBe(true);
    const offer = host.participant.freeze(owner, "shutdown", 10000);
    const before = await host.participant.drain(offer, f.input.composition.dispatchDrain);
    expect(before.state).toBe("retryable");

    const stored = f.rows.get(before.recovery!)!;
    if (!stored.ticket) throw Error("missing ticket");
    f.rows.set(stored.id, {
      ...stored,
      ticket: { ...stored.ticket, deadlineMonotonicMs: stored.ticket.deadlineMonotonicMs + 1 },
    });
    const abort = vi.spyOn(f.backend.engine, "abort"),
      reconcile = vi.spyOn(f.backend.engine, "reconcile");
    await expect(host.participant[operation](before.recovery!, coreAction())).rejects.toMatchObject(
      { result: { error: { code: "PLUGIN_E_STALE_RESOURCE" } } },
    );
    expect(abort).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect((await host.participant.drain(offer, f.input.composition.dispatchDrain)).blocker).toBe(
      true,
    );
    expect(f.rows.has(before.recovery!)).toBe(true);
    await host.dispose();
  },
);

it.each(["node-performance", "hrtime"] as const)(
  "composes external offers and the host in the %s worker domain",
  async (kind) => {
    const { persistenceClock } = await import("./clock.js");
    const f = fixture();
    const now = persistenceClock(kind);
    Object.assign(f.backend, { clockKind: kind, now });
    await expect(createPersistenceHost(f.input)).rejects.toThrow("clock-domain-mismatch");
    const foundation = f.input;
    foundation.now = now;
    expect(foundation.now).toBe(persistenceClock(kind));
    const host = await createPersistenceHost(foundation);
    try {
      expect(lifecycleEvidence(f.backend, now)).toBe(f.backend.evidence);
      const flush = vi.spyOn(f.backend.evidence, "flush");
      const before = now();
      const offer = host.participant.freeze(owner, "shutdown", before + 10000);
      const report = await host.participant.drain(offer, foundation.composition.dispatchDrain);
      const after = now();
      expect(report.blocker).toBe(false);
      // Shutdown flushes both the frozen barrier and the final namespace capture.
      expect(flush).toHaveBeenCalledTimes(2);
      for (const result of flush.mock.results) {
        const { completedMonotonicMs } = await result.value;
        expect(completedMonotonicMs).toBeGreaterThanOrEqual(before);
        expect(completedMonotonicMs).toBeLessThanOrEqual(after);
      }
    } finally {
      await host.dispose();
    }
  },
);

it.each([9, 10])(
  "judges a foreign worker flush at host receipt %i against deadline 10",
  async (received) => {
    const f = fixture();
    let time = 0;
    f.input.now = () => time;
    Object.assign(f.backend, { now: () => 50000 });
    const capture = vi.spyOn(f.backend.evidence, "capture");
    f.backend.evidence.flush = async () => {
      time = received;
      return {
        completedMonotonicMs: 50001,
        state: "saved",
        accepted: [],
        unknown: [],
        incomplete: [],
      };
    };
    const host = await createPersistenceHost(f.input);
    try {
      const offer = host.participant.freeze(owner, "shutdown", 10);
      const report = await host.participant.drain(offer, f.input.composition.dispatchDrain);
      expect(capture).toHaveBeenCalledWith({ kind: "namespace", owner }, 50010);
      expect(report.blocker).toBe(received >= 10);
    } finally {
      await host.dispose();
    }
  },
);

it("bounds proof-only reads in each domain and observes foreign evidence at receipt", async () => {
  const f = fixture();
  let time = 0;
  const now = () => time;
  Object.assign(f.backend, { now: () => 50000 });
  const observe = vi.fn<NonNullable<typeof f.backend.evidence.observe>>(async () => {
    time += 5;
    return {
      completedMonotonicMs: 50001,
      state: "saved",
      accepted: [],
      incomplete: [],
      unknown: [],
    };
  });
  f.backend.evidence.observe = observe;
  const port = lifecycleEvidence(f.backend, now);
  const barrier = port.capture({ kind: "namespace", owner }, 2);
  expect(barrier.deadlineMonotonicMs).toBe(50002);
  await expect(port.observe!(barrier, [], 10)).resolves.toMatchObject({ completedMonotonicMs: 5 });
  expect(observe).toHaveBeenCalledWith(barrier, [], 50010);
  await expect(port.observe!(barrier, [], 10)).rejects.toThrow("expired");
  expect(observe).toHaveBeenLastCalledWith(barrier, [], 50005);
});

it("preserves an in-time producer stamp when the shared fixture clock advances before delivery", async () => {
  const f = fixture();
  let time = 0;
  f.input.now = () => time;
  Object.assign(f.backend, { now: f.input.now });
  f.backend.evidence.flush = async () => {
    time = 11;
    return { completedMonotonicMs: 9, state: "saved", accepted: [], unknown: [], incomplete: [] };
  };
  const host = await createPersistenceHost(f.input);
  try {
    const offer = host.participant.freeze(owner, "shutdown", 10);
    expect((await host.participant.drain(offer, f.input.composition.dispatchDrain)).blocker).toBe(
      false,
    );
  } finally {
    await host.dispose();
  }
});

it("rejects malformed worker stamps at both receipt boundaries", async () => {
  const f = fixture();
  Object.assign(f.backend, { now: () => 5000 });
  f.backend.evidence.observe = f.backend.evidence.flush = async () => ({
    completedMonotonicMs: NaN,
    state: "saved",
    accepted: [],
    unknown: [],
    incomplete: [],
  });
  const port = lifecycleEvidence(f.backend, f.input.now);
  const barrier = port.capture({ kind: "namespace", owner }, 10);
  await expect(port.flush(barrier)).rejects.toThrow("invalid-completion-stamp");
  await expect(port.observe!(barrier, [], 10)).rejects.toThrow("invalid-completion-stamp");
});
