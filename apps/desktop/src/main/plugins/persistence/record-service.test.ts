import { storageRequestSchemas } from "@kobrixa/plugin-protocol";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { RecordMeta, RecordWrite, ResourceOwner } from "@kobrixa/plugin-protocol";
import { ReserveNotAdmittedError } from "./engine-port.js";
import { createPersistenceLifecycle } from "./lifecycle.js";
import { createRecordService } from "./record-service.js";
import { PersistenceFault, type RecordDependencies } from "./record-port.js";
const owner: ResourceOwner = {
  sourceKey: "builtin:test.records",
  pluginId: "test.records",
  generation: 1,
  hostEpoch: "00000000-0000-4000-8000-000000000001",
  processEpoch: "00000000-0000-4000-8000-000000000002",
};
const p = { kind: "plugin" as const, owner, authorityContext: null };
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const input = (bytes: Uint8Array): RecordWrite => ({
  target: { mode: "create" },
  kind: "test.data",
  schemaVersion: 1,
  label: "Data",
  mediaType: "application/octet-stream",
  byteLength: bytes.length,
  sha256: hash(bytes),
});
const signal = () => new AbortController().signal;
function fixture() {
  let now = 0;
  const records = new Map<string, RecordMeta>();
  const payloads = new Map<string, Uint8Array>();
  const staging = new Map<string, Uint8Array>();
  const pins = new Map<string, Uint8Array>();
  const reserve = vi.fn<RecordDependencies["engine"]["reserve"]>(async (ticket, length) => {
    staging.set(ticket.id, new Uint8Array(length));
  });
  const append = vi.fn<RecordDependencies["engine"]["append"]>(async (ticket, offset, bytes) => {
    staging.get(ticket.id)!.set(bytes, offset);
    return bytes.length;
  });
  const publish = vi.fn<RecordDependencies["engine"]["publish"]>(async (ticket) => {
    if (ticket.metadata.kind !== "record") throw new Error("record required");
    const record = ticket.metadata.record;
    const receipt = {
      revision: record.revision,
      commitId: ticket.id,
      durability: "file-sync-only" as const,
    };
    if (ticket.metadata.deleted) records.delete(record.id);
    else {
      records.set(record.id, record);
      payloads.set(record.revision, staging.get(ticket.id)!);
    }
    return { disposition: "committed", receipt };
  });
  const deps: RecordDependencies = {
    now: () => now,
    wall: () => 100000 + now,
    live: () => true,
    permission: () => true,
    engine: {
      reserve,
      append,
      seal: async (ticket, length, digest) => {
        expect(staging.get(ticket.id)!.length).toBe(length);
        if (hash(staging.get(ticket.id)!) !== digest)
          throw new PersistenceFault("PLUGIN_E_STORAGE_CONFLICT", "checksum-mismatch");
      },
      publish,
      reconcile: publish,
      abort: async () => "aborted",
      fence: () => [],
      fenceTarget: () => [],
    },
    read: {
      settings: async () => null,
      stat: async (_owner, id) => {
        const r = records.get(id);
        if (!r) throw new Error("missing");
        return structuredClone(r);
      },
      list: async (_owner, query) => {
        const offset = query.cursor ? Number(query.cursor) : 0;
        const all = [...records.values()].filter((r) => !query.kind || r.kind === query.kind);
        return {
          entries: all.slice(offset, offset + query.limit),
          ...(offset + query.limit < all.length
            ? { nextCursor: String(offset + query.limit) }
            : {}),
        };
      },
      open: async (_owner, _id, revision) => {
        pins.set(revision, payloads.get(revision)!);
        return revision;
      },
      read: async (_owner, pin, offset, max) => pins.get(pin)!.slice(offset, offset + max),
      close: async (_owner, pin) => {
        pins.delete(pin);
      },
    },
    evidence: evidenceDouble({
      quota: async () => ({
        ok: true,
        value: {
          recordCount: records.size,
          reservedCreates: staging.size,
          committedBytes: 0,
          reservedBytes: 0,
          pinnedBytes: 0,
          temporaryBytes: 0,
          sourceLimitBytes: 536870912,
          sourceLimitRecords: 256,
          hostAvailableBytes: 1073741824,
          writeSlotsAvailable: 2,
          exportSlotsAvailable: 1,
        },
      }),
    }),
    checkpoint: {
      authorize: () => "none",
      committed: () => {},
      open: () => false,
      register: async () => ({
        ok: false,
        error: { code: "PLUGIN_E_DISABLED", message: "Not attached" },
      }),
      abandon: async () => ({
        ok: false,
        error: { code: "PLUGIN_E_DISABLED", message: "Not attached" },
      }),
    },
  };
  const service = createRecordService(deps);
  async function begin(bytes: Uint8Array) {
    const r = await service.request(p, "storage/beginWrite", input(bytes), signal());
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.value;
  }
  async function complete(bytes: Uint8Array) {
    const b = await begin(bytes);
    if (bytes.length)
      await service.request(
        p,
        "storage/writeChunk",
        { write: b.write, offset: 0, data: Buffer.from(bytes).toString("base64") },
        signal(),
      );
    await service.request(p, "storage/sealWrite", { write: b.write }, signal());
    const c = await service.request(p, "storage/commitWrite", { write: b.write }, signal());
    if (!c.ok) throw new Error(JSON.stringify(c));
    return { ...b, ...c.value };
  }
  return {
    service,
    deps,
    begin,
    complete,
    reserve,
    append,
    publish,
    records,
    pins,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
async function finalWriteFixture() {
  const f = fixture();
  const bytes = new Uint8Array();
  const original = await f.complete(bytes);
  f.advance(120001);
  const unexpected = () => {
    throw new Error("Unexpected drain or recovery operation during ordinary admission");
  };
  const reserveIdentity = vi.fn();
  const life = createPersistenceLifecycle({
    ...f.deps,
    reads: f.deps.read,
    record: f.deps.read.stat,
    reservations: { validate: () => null, onEnded: unexpected },
    persist: async () => {},
    fence: unexpected,
    fenceTarget: unexpected,
    pendingWrites: () => [],
    pendingPublication: () => false,
    pendingSettings: () => false,
    settle: unexpected,
    recover: unexpected,
    payload: unexpected,
    checkpointOpen: () => false,
    recovery: {
      reserveIdentity,
      retry: unexpected,
      discard: unexpected,
      recoverySnapshot: unexpected,
    },
  });
  f.deps.checkpoint = life;
  const target = { id: original.id, expectedRevision: original.record.revision };
  const registration = await f.service.request(p, "storage/registerCheckpoint", target, signal());
  if (!registration.ok) throw new Error(JSON.stringify(registration));
  const final = {
    ...input(bytes),
    target: { ...target, mode: "replace" as const },
    checkpoint: { handle: registration.value.checkpoint, phase: "final" as const },
  };
  const beginFinal = () => f.service.request(p, "storage/beginWrite", final, signal());
  async function abortFinal() {
    const result = await beginFinal();
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(
      await f.service.request(p, "storage/abortWrite", { write: result.value.write }, signal()),
    ).toEqual({ ok: true, value: { disposition: "aborted" } });
    return result.value.write;
  }
  return { ...f, life, reserveIdentity, beginFinal, abortFinal };
}

it("W2S2B admits 1025 ordinary clean aborts on one open checkpoint", async () => {
  const f = await finalWriteFixture();
  for (let i = 0; i < 1025; i++) {
    await f.abortFinal();
    f.advance(120001);
  }
  expect(f.reserve).toHaveBeenCalledTimes(1026); // Includes the initial create.
  expect(f.reserveIdentity.mock.calls.map((call) => call[2])).toEqual(["checkpoint"]);
  expect(f.life.open(owner)).toBe(true);
  expect(f.service.admittedWrites(owner)).toHaveLength(1);
});

it("W2S2B admits the next final when the oldest of 64 terminal handles expires", async () => {
  const f = await finalWriteFixture();
  const first = await f.abortFinal();
  for (let i = 1; i < 64; i++) {
    f.advance(1);
    await f.abortFinal();
  }
  expect(await f.beginFinal()).toMatchObject({
    ok: false,
    error: { code: "PLUGIN_E_RESOURCE_LIMIT" },
  });
  f.advance(120000 - 63);
  await f.abortFinal();
  const writes = f.service.admittedWrites(owner);
  expect(writes).toHaveLength(64);
  expect(writes.some((w) => w.ticket.id === first)).toBe(false);
  expect(f.reserveIdentity.mock.calls.map((call) => call[2])).toEqual(["checkpoint"]);
});

it("W2S2B releases the public handle after ambiguous reserve and unknown cleanup", async () => {
  const f = await finalWriteFixture();
  f.reserve.mockRejectedValueOnce(new Error("lost reserve reply"));
  const abort = vi.spyOn(f.deps.engine, "abort").mockResolvedValueOnce("unknown");
  expect(await f.beginFinal()).toMatchObject({ ok: false, error: { code: "PLUGIN_E_STORAGE_IO" } });
  expect(abort.mock.calls[0]?.[0]).toBe(f.reserve.mock.calls[1]?.[0]);
  expect(f.service.admittedWrites(owner)).toHaveLength(0);
  await f.abortFinal();
  expect(abort.mock.calls[1]?.[0].id).not.toBe(abort.mock.calls[0]?.[0].id);
  expect(f.life.open(owner)).toBe(true);
  expect(f.reserveIdentity.mock.calls.map((call) => call[2])).toEqual(["checkpoint"]);
});

it("admits after two proven gate-slot-limit rejections when ledger capacity returns", async () => {
  const f = fixture(),
    bytes = Buffer.from("new");
  const full = new ReserveNotAdmittedError(new Error("gate-slot-limit"));
  f.reserve.mockRejectedValueOnce(full).mockRejectedValueOnce(full);
  const abort = vi.spyOn(f.deps.engine, "abort").mockRejectedValue(new Error("stale"));
  for (let i = 0; i < 2; i++)
    expect(await f.service.request(p, "storage/beginWrite", input(bytes), signal())).toMatchObject({
      ok: false,
      error: {
        code: "PLUGIN_E_RESOURCE_LIMIT",
        detail: { reason: "quota", resource: "storage-write" },
      },
    });
  await expect(f.begin(bytes)).resolves.toHaveProperty("write");
  expect(abort).not.toHaveBeenCalled();
});
it("B2-12.1-2/3: reserves all bytes first; duplicate last chunk does not append or renew", async () => {
  const f = fixture(),
    bytes = Buffer.from("hello");
  const b = await f.begin(bytes);
  expect(f.reserve.mock.calls[0]![1]).toBe(5);
  const c = { write: b.write, offset: 0, data: bytes.toString("base64") };
  const first = await f.service.request(p, "storage/writeChunk", c, signal());
  f.advance(1000);
  expect(await f.service.request(p, "storage/writeChunk", c, signal())).toEqual(first);
  expect(f.append).toHaveBeenCalledOnce();
  expect(
    await f.service.request(
      p,
      "storage/writeChunk",
      { ...c, data: Buffer.from("HELLO").toString("base64") },
      signal(),
    ),
  ).toMatchObject({ error: { detail: { reason: "offset-mismatch" } } });
});
it("B2-12.1-2: source 2 and host 16 staged writes; a third has no reserve side effect", async () => {
  const f = fixture();
  await f.begin(new Uint8Array());
  await f.begin(new Uint8Array());
  expect(
    await f.service.request(p, "storage/beginWrite", input(new Uint8Array()), signal()),
  ).toMatchObject({ error: { code: "PLUGIN_E_RESOURCE_LIMIT" } });
  expect(f.reserve).toHaveBeenCalledTimes(2);
  for (let n = 1; n < 8; n++) {
    const other = { ...p, owner: { ...owner, sourceKey: `builtin:test.source${n}` } };
    for (let w = 0; w < 2; w++)
      expect(
        await f.service.request(other, "storage/beginWrite", input(new Uint8Array()), signal()),
      ).toMatchObject({ ok: true });
  }
  expect(
    await f.service.request(
      { ...p, owner: { ...owner, sourceKey: "builtin:test.ninth" } },
      "storage/beginWrite",
      input(new Uint8Array()),
      signal(),
    ),
  ).toMatchObject({ ok: false });
});
it("B2-RF1: double commit returns one receipt; unknown reconciles without a second publish", async () => {
  const f = fixture();
  const c = await f.complete(new Uint8Array());
  expect(await f.service.request(p, "storage/commitWrite", { write: c.write }, signal())).toEqual({
    ok: true,
    value: { record: c.record, receipt: c.receipt },
  });
  expect(f.publish).toHaveBeenCalledOnce();
  const b = await f.begin(new Uint8Array());
  await f.service.request(p, "storage/sealWrite", { write: b.write }, signal());
  f.deps.engine.publish = vi.fn(async () => ({ disposition: "unknown" as const }));
  expect(
    await f.service.request(p, "storage/commitWrite", { write: b.write }, signal()),
  ).toMatchObject({ error: { detail: { disposition: "unknown" } } });
  await f.service.request(p, "storage/writeStatus", { write: b.write }, signal());
  expect(f.deps.engine.publish).toHaveBeenCalledOnce();
  expect(f.publish).toHaveBeenCalledTimes(2);
});
it("B2-10: incomplete/open-checkpoint/unknown work cannot flush", async () => {
  const f = fixture();
  await f.begin(Buffer.from("x"));
  expect(await f.service.request(p, "storage/flush", {}, signal())).toMatchObject({
    error: { detail: { reason: "flush-incomplete" } },
  });
  const g = fixture();
  g.deps.checkpoint.open = () => true;
  expect(await g.service.request(p, "storage/flush", {}, signal())).toMatchObject({ ok: false });
});
it("B2-12.1-3: read pins survive delete, exact EOF and same-owner close are idempotent", async () => {
  const f = fixture();
  const c = await f.complete(Buffer.from("abc"));
  const opened = await f.service.request(
    p,
    "storage/openRead",
    { id: c.id, expectedRevision: c.record.revision, schemaVersion: 1 },
    signal(),
  );
  if (!opened.ok) throw new Error("read failed");
  await f.service.request(
    p,
    "storage/delete",
    { id: c.id, expectedRevision: c.record.revision },
    signal(),
  );
  expect(
    await f.service.request(
      p,
      "storage/readChunk",
      { read: opened.value.read, offset: 0, maxBytes: 3 },
      signal(),
    ),
  ).toMatchObject({ ok: true, value: { data: "YWJj", eof: true } });
  expect(
    await f.service.request(
      p,
      "storage/readChunk",
      { read: opened.value.read, offset: 3, maxBytes: 3 },
      signal(),
    ),
  ).toMatchObject({ ok: true, value: { data: "", eof: true } });
  await f.service.request(p, "storage/closeRead", { read: opened.value.read }, signal());
  expect(
    await f.service.request(p, "storage/closeRead", { read: opened.value.read }, signal()),
  ).toEqual({ ok: true, value: {} });
  expect(
    await f.service.request(
      { ...p, owner: { ...owner, generation: 2 } },
      "storage/closeRead",
      { read: opened.value.read },
      signal(),
    ),
  ).toMatchObject({ error: { code: "PLUGIN_E_STALE_RESOURCE" } });
});
it("B2-12.1-3: idle expiry at exactly 30 seconds prevents append and preserves expired status", async () => {
  const f = fixture();
  const b = await f.begin(Buffer.from("x"));
  f.advance(30000);
  expect(
    await f.service.request(
      p,
      "storage/writeChunk",
      { write: b.write, offset: 0, data: "eA==" },
      signal(),
    ),
  ).toMatchObject({ ok: false });
  expect(f.append).not.toHaveBeenCalled();
  expect(
    await f.service.request(p, "storage/writeStatus", { write: b.write }, signal()),
  ).toMatchObject({ ok: true, value: { state: "expired" } });
});
it("B2-12.1-3: all list pages are immutable, bounded and owner/filter/limit bound", async () => {
  const f = fixture(),
    committed = await f.complete(new Uint8Array());
  for (let index = 1; index < 129; index++)
    f.records.set(String(index), {
      ...committed.record,
      id: String(index),
      createdAt: 1000 - index,
    });
  const first = await f.service.request(p, "storage/list", { limit: 64 }, signal());
  if (!first.ok || !first.value.nextCursor) throw new Error("cursor missing");
  f.records.clear();
  const second = await f.service.request(
    p,
    "storage/list",
    { limit: 64, cursor: first.value.nextCursor },
    signal(),
  );
  if (!second.ok || !second.value.nextCursor) throw new Error("second cursor missing");
  const third = await f.service.request(
    p,
    "storage/list",
    { limit: 64, cursor: second.value.nextCursor },
    signal(),
  );
  expect(first.value.entries).toHaveLength(64);
  expect(second.value.entries).toHaveLength(64);
  expect(third).toMatchObject({ ok: true, value: { entries: [{ id: "128" }] } });
  expect(Buffer.byteLength(JSON.stringify(second))).toBeLessThanOrEqual(262144);
  expect(
    await f.service.request(
      p,
      "storage/list",
      { limit: 64, cursor: first.value.nextCursor },
      signal(),
    ),
  ).toEqual(second);
  for (const params of [
    { limit: 63, cursor: first.value.nextCursor },
    { limit: 64, kind: "other", cursor: first.value.nextCursor },
  ])
    expect(await f.service.request(p, "storage/list", params, signal())).toMatchObject({
      error: { code: "PLUGIN_E_STALE_RESOURCE" },
    });
  expect(
    await f.service.request(
      { ...p, owner: { ...owner, generation: 2 } },
      "storage/list",
      { limit: 64, cursor: first.value.nextCursor },
      signal(),
    ),
  ).toMatchObject({ ok: false });
});
it("B2-12.1-3: four read pins and four independent list snapshots; closing frees a pin", async () => {
  const f = fixture(),
    committed = await f.complete(new Uint8Array());
  f.records.set("second", { ...committed.record, id: "second" });
  const handles: string[] = [];
  for (let index = 0; index < 4; index++) {
    const opened = await f.service.request(
      p,
      "storage/openRead",
      { id: committed.id, expectedRevision: committed.record.revision, schemaVersion: 1 },
      signal(),
    );
    if (!opened.ok) throw new Error("pin missing");
    handles.push(opened.value.read);
    expect(await f.service.request(p, "storage/list", { limit: 1 }, signal())).toMatchObject({
      ok: true,
    });
  }
  expect(
    await f.service.request(
      p,
      "storage/openRead",
      { id: committed.id, expectedRevision: committed.record.revision, schemaVersion: 1 },
      signal(),
    ),
  ).toMatchObject({ error: { code: "PLUGIN_E_RESOURCE_LIMIT" } });
  expect(await f.service.request(p, "storage/list", { limit: 1 }, signal())).toMatchObject({
    error: { code: "PLUGIN_E_RESOURCE_LIMIT" },
  });
  await f.service.request(p, "storage/closeRead", { read: handles[0]! }, signal());
  expect(
    await f.service.request(
      p,
      "storage/openRead",
      { id: committed.id, expectedRevision: committed.record.revision, schemaVersion: 1 },
      signal(),
    ),
  ).toMatchObject({ ok: true });
  f.advance(30000);
  expect(await f.service.request(p, "storage/list", { limit: 1 }, signal())).toMatchObject({
    ok: true,
  });
});
it("B2-RF1: an uncertain delete retains its ticket, blocks flush and only reconciles", async () => {
  const f = fixture(),
    committed = await f.complete(new Uint8Array());
  const publish = f.deps.engine.publish;
  f.deps.engine.publish = vi.fn(async () => ({ disposition: "unknown" as const }));
  f.deps.engine.reconcile = vi.fn((ticket) => publish(ticket));
  const params = { id: committed.id, expectedRevision: committed.record.revision };
  expect(await f.service.request(p, "storage/delete", params, signal())).toMatchObject({
    error: { detail: { disposition: "unknown" } },
  });
  expect(await f.service.request(p, "storage/flush", {}, signal())).toMatchObject({ ok: false });
  const resolved = await f.service.request(p, "storage/delete", params, signal());
  expect(resolved).toMatchObject({ ok: true });
  expect(await f.service.request(p, "storage/delete", params, signal())).toEqual(resolved);
  expect(f.deps.engine.publish).toHaveBeenCalledOnce();
  expect(f.deps.engine.reconcile).toHaveBeenCalledOnce();
});
it("B2-12.1-3: I/O during seal is not checksum mismatch; original bytes can seal again", async () => {
  const f = fixture(),
    begin = await f.begin(new Uint8Array());
  const seal = f.deps.engine.seal;
  f.deps.engine.seal = vi
    .fn()
    .mockRejectedValueOnce(new Error("/private/path"))
    .mockImplementation(seal);
  const failed = await f.service.request(p, "storage/sealWrite", { write: begin.write }, signal());
  expect(failed).toMatchObject({
    error: { code: "PLUGIN_E_STORAGE_IO", detail: { reason: "io" } },
  });
  expect(JSON.stringify(failed)).not.toContain("/private/path");
  expect(
    await f.service.request(p, "storage/sealWrite", { write: begin.write }, signal()),
  ).toMatchObject({ ok: true });
});
it("B2-12.1-3: progress never extends a write past its original 120-second cap", async () => {
  const f = fixture(),
    begin = await f.begin(Buffer.from("abcde"));
  for (let index = 0; index < 4; index++) {
    f.advance(25000);
    expect(
      await f.service.request(
        p,
        "storage/writeChunk",
        {
          write: begin.write,
          offset: index,
          data: Buffer.from("abcde"[index]!).toString("base64"),
        },
        signal(),
      ),
    ).toMatchObject({ ok: true });
  }
  f.advance(20000);
  expect(
    await f.service.request(
      p,
      "storage/writeChunk",
      { write: begin.write, offset: 4, data: "ZQ==" },
      signal(),
    ),
  ).toMatchObject({ ok: false });
  expect(f.append).toHaveBeenCalledTimes(4);
});

import type { StoredRecovery } from "./engine-port.js";
import type { PersistenceEvidencePort } from "./engine-port.js";
function evidenceDouble(overrides: Partial<PersistenceEvidencePort> = {}): PersistenceEvidencePort {
  let sequence = 0;
  const recovery = new Map<string, StoredRecovery>();
  return {
    capture: (scope, deadlineMonotonicMs) => ({
      id: crypto.randomUUID(),
      scope,
      through: sequence++,
      deadlineMonotonicMs,
    }),
    flush: async () => ({
      completedMonotonicMs: 0,
      state: "saved",
      accepted: [],
      incomplete: [],
      unknown: [],
    }),
    tickets: () => [],
    settingsDigest: async () => null,
    quota: async () => {
      throw new Error("Quota not exercised by this unit.");
    },
    auxiliary: async () => null,
    auxiliaryKeys: async () => ({ keys: [], nextCursor: null }),
    recoveryPage: async () => ({ items: [...recovery.values()], nextCursor: null }),
    loadRecovery: async (id) => recovery.get(id) ?? null,
    saveRecovery: async (value) => {
      recovery.set(value.id, structuredClone(value));
    },
    removeRecovery: async (id) => {
      recovery.delete(id);
    },
    ...overrides,
  };
}

it("B2-RF1: cancellation after dispatch retains the ticket and target until reconciliation", async () => {
  const f = fixture(),
    initial = await f.complete(new Uint8Array());
  const controller = new AbortController();
  const params: RecordWrite = {
    ...input(new Uint8Array()),
    target: {
      mode: "replace",
      id: initial.id,
      expectedRevision: initial.record.revision,
    },
  };
  const begun = await f.service.request(p, "storage/beginWrite", params, signal());
  if (!begun.ok) throw new Error("begin failed");
  const write = begun.value.write;
  await f.service.request(p, "storage/sealWrite", { write }, signal());
  const originalPublish = f.deps.engine.publish;
  f.deps.engine.publish = vi.fn(async () => {
    controller.abort();
    throw new Error("/private/publish-ack-lost");
  });
  f.deps.engine.reconcile = vi.fn((ticket) => originalPublish(ticket));
  const uncertain = await f.service.request(p, "storage/commitWrite", { write }, controller.signal);
  expect(uncertain).toMatchObject({ error: { detail: { disposition: "unknown" } } });
  expect(JSON.stringify(uncertain)).not.toContain("/private");
  expect(await f.service.request(p, "storage/beginWrite", params, signal())).toMatchObject({
    error: { detail: { reason: "write-in-progress" } },
  });
  expect(await f.service.request(p, "storage/flush", {}, signal())).toMatchObject({ ok: false });
  const resolved = await f.service.request(p, "storage/commitWrite", { write }, controller.signal);
  expect(resolved).toMatchObject({ ok: true, value: { receipt: { commitId: write } } });
  expect(await f.service.request(p, "storage/commitWrite", { write }, signal())).toEqual(resolved);
  expect(f.deps.engine.publish).toHaveBeenCalledOnce();
  expect(f.deps.engine.reconcile).toHaveBeenCalledOnce();
  expect(vi.mocked(f.deps.engine.reconcile).mock.calls[0]![0]).toBe(
    vi.mocked(f.deps.engine.publish).mock.calls[0]![0],
  );
});

it("rejects plugin-to-host storage/drain before checkpoint callbacks", async () => {
  const f = fixture();
  await expect(
    f.service.request(
      p,
      "storage/drain",
      {
        token: owner.hostEpoch,
        reason: "disable",
        remainingMs: 10000,
        checkpoints: [],
        writes: [],
      },
      signal(),
    ),
  ).rejects.toThrow("Host-only method direction.");
});

it("T5 projections preserve original admission timestamps and await pending work", async () => {
  const f = fixture(),
    bytes = new Uint8Array([1]);
  const begun = await f.service.request(p, "storage/beginWrite", input(bytes), signal());
  if (!begun.ok) throw new Error("begin failed");
  const first = f.service.admittedWrites(owner)[0]!;
  expect(first.created).toBe(0);
  expect(first.progress).toBe(0);
  let release!: () => void;
  f.deps.engine.append = async () => {
    await new Promise<void>((r) => (release = r));
    return 1;
  };
  const writing = f.service.request(
    p,
    "storage/writeChunk",
    { write: begun.value.write, offset: 0, data: "AQ==" },
    signal(),
  );
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  const projected = f.service.admittedWrites(owner)[0]!;
  let settled = false;
  void projected.pending.then(() => (settled = true));
  await Promise.resolve();
  expect(settled).toBe(false);
  release();
  await writing;
  expect(f.service.admittedWrites(owner)[0]!.ticket.id).toBe(first.ticket.id);
  expect(f.service.admittedWrites({ ...owner, generation: 2 })).toEqual([]);
  await f.service.close();
});
it("T5 releases proactive sealed pins after a known commit without retaining read slots", async () => {
  const f = fixture(),
    bytes = new Uint8Array();
  f.deps.retainForRecovery = true;
  f.deps.evidence.retainSealed = async () => ({ pin: "sealed-pin", expiresMonotonicMs: 30000 });
  f.deps.read.close = vi.fn(async () => {});
  const begun = await f.service.request(p, "storage/beginWrite", input(bytes), signal());
  if (!begun.ok) throw new Error("begin failed");
  expect(
    (await f.service.request(p, "storage/sealWrite", { write: begun.value.write }, signal())).ok,
  ).toBe(true);
  expect(f.service.admittedWrites(owner)[0]!.retained?.pin).toBe("sealed-pin");
  expect(
    (await f.service.request(p, "storage/commitWrite", { write: begun.value.write }, signal())).ok,
  ).toBe(true);
  await f.service.close();
  expect(f.deps.read.close).toHaveBeenCalledWith(owner, "sealed-pin");
  expect(f.service.admittedWrites(owner)[0]!.retained).toBeUndefined();
});
it("T5 projects a pending reserve promise before beginWrite acknowledges admission", async () => {
  const f = fixture();
  let release!: () => void;
  f.deps.engine.reserve = async () => {
    await new Promise<void>((r) => (release = r));
  };
  const pending = f.service.request(p, "storage/beginWrite", input(new Uint8Array()), signal());
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  let settled = false;
  void f.service.admittedWrites(owner)[0]!.pending.then(() => (settled = true));
  await Promise.resolve();
  expect(settled).toBe(false);
  release();
  expect((await pending).ok).toBe(true);
});

it("fractional monotonic clocks produce schema-valid write/read results without rounding admission", async () => {
  const f = fixture();
  let now = 0.25;
  f.deps.now = () => (now += 0.125);
  f.deps.wall = () => 100000 + Math.floor(now);
  const begun = await f.service.request(p, "storage/beginWrite", input(Buffer.from("x")), signal());
  storageRequestSchemas["storage/beginWrite"].result.parse(begun);
  if (!begun.ok) throw new Error("begin failed");
  const admitted = f.service.admittedWrites(owner)[0]!;
  expect(admitted.created % 1).not.toBe(0);
  expect(admitted.ticket.deadlineMonotonicMs).toBe(admitted.created + 120000);
  expect(begun.value.expiresAt).toBe(Math.floor(f.deps.wall() + admitted.created + 30000 - now));
  const chunk = { write: begun.value.write, offset: 0, data: "eA==" };
  const written = await f.service.request(p, "storage/writeChunk", chunk, signal());
  storageRequestSchemas["storage/writeChunk"].result.parse(written);
  const progressed = f.service.admittedWrites(owner)[0]!;
  expect(progressed.progress).toBeGreaterThan(admitted.progress);
  expect(await f.service.request(p, "storage/writeChunk", chunk, signal())).toEqual(written);
  expect(f.service.admittedWrites(owner)[0]!.progress).toBe(progressed.progress);
  const sealed = await f.service.request(
    p,
    "storage/sealWrite",
    { write: begun.value.write },
    signal(),
  );
  storageRequestSchemas["storage/sealWrite"].result.parse(sealed);
  const status = await f.service.request(
    p,
    "storage/writeStatus",
    { write: begun.value.write },
    signal(),
  );
  storageRequestSchemas["storage/writeStatus"].result.parse(status);
  await f.service.request(p, "storage/commitWrite", { write: begun.value.write }, signal());
  const committed = f.records.get(begun.value.id)!;
  const opened = await f.service.request(
    p,
    "storage/openRead",
    {
      id: committed.id,
      expectedRevision: committed.revision,
      schemaVersion: 1,
    },
    signal(),
  );
  storageRequestSchemas["storage/openRead"].result.parse(opened);
  expect(opened.ok).toBe(true);
  await f.service.close();
});

it("fractional idle deadlines admit until the exact original boundary and clamp old status to zero", async () => {
  const f = fixture();
  let now = 0.375;
  f.deps.now = () => now;
  f.deps.wall = () => 0;
  const begun = await f.begin(Buffer.from("x"));
  now = 30000.25;
  expect(
    await f.service.request(p, "storage/writeStatus", { write: begun.write }, signal()),
  ).toMatchObject({ ok: true, value: { state: "receiving", expiresAt: 0 } });
  now = 30000.375;
  expect(
    await f.service.request(
      p,
      "storage/writeChunk",
      { write: begun.write, offset: 0, data: "eA==" },
      signal(),
    ),
  ).toMatchObject({ ok: false });
  expect(f.append).not.toHaveBeenCalled();
  const expired = await f.service.request(
    p,
    "storage/writeStatus",
    { write: begun.write },
    signal(),
  );
  storageRequestSchemas["storage/writeStatus"].result.parse(expired);
  expect(expired).toMatchObject({ ok: true, value: { state: "expired", expiresAt: 0 } });
});

it("keeps an uncertain pre-publication delete fenced and only reconciles its original ticket", async () => {
  const f = fixture(),
    committed = await f.complete(new Uint8Array());
  const params = { id: committed.id, expectedRevision: committed.record.revision };
  vi.clearAllMocks();
  const reserve = f.deps.engine.reserve;
  f.deps.engine.reserve = vi.fn(async (ticket, bytes) => {
    await reserve(ticket, bytes);
    throw new Error("lost admission reply");
  });
  f.deps.engine.abort = vi.fn(async () => "unknown" as const);
  f.deps.engine.reconcile = vi.fn(async () => ({ disposition: "not-committed" as const }));
  const publish = vi.spyOn(f.deps.engine, "publish");
  expect(await f.service.request(p, "storage/delete", params, signal())).toMatchObject({
    ok: false,
    error: { detail: { disposition: "unknown" } },
  });
  expect(await f.service.request(p, "storage/flush", {}, signal())).toMatchObject({ ok: false });
  expect(await f.service.request(p, "storage/delete", params, signal())).toMatchObject({
    ok: false,
    error: { detail: { disposition: "unknown" } },
  });
  expect(f.deps.engine.reserve).toHaveBeenCalledOnce();
  expect(f.deps.engine.reconcile).toHaveBeenCalledOnce();
  expect(publish).not.toHaveBeenCalled();
  f.deps.engine.abort = vi.fn(async () => "aborted" as const);
  expect(await f.service.request(p, "storage/delete", params, signal())).toMatchObject({
    ok: false,
  });
  expect(f.deps.engine.reserve).toHaveBeenCalledOnce();
  f.deps.engine.reserve = reserve;
  expect(await f.service.request(p, "storage/delete", params, signal())).toMatchObject({
    ok: true,
    value: { deleted: true },
  });
});

it("a concurrent delete never reconciles or aborts an original deletion still sealing", async () => {
  const f = fixture(),
    committed = await f.complete(new Uint8Array());
  const params = { id: committed.id, expectedRevision: committed.record.revision };
  vi.clearAllMocks();
  const seal = f.deps.engine.seal;
  let release!: () => void;
  f.deps.engine.seal = vi.fn(async (ticket, length, hash) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    await seal(ticket, length, hash);
  });
  f.deps.engine.reconcile = vi.fn(f.deps.engine.reconcile);
  const original = f.service.request(p, "storage/delete", params, signal());
  await vi.waitFor(() => expect(f.deps.engine.seal).toHaveBeenCalledOnce());
  expect(await f.service.request(p, "storage/delete", params, signal())).toMatchObject({
    ok: false,
    error: { code: "PLUGIN_E_STORAGE_CONFLICT" },
  });
  expect(f.deps.engine.reconcile).not.toHaveBeenCalled();
  release();
  expect(await original).toMatchObject({ ok: true, value: { deleted: true } });
});

const publicIdMethods = [
  "storage/stat",
  "storage/openRead",
  "storage/beginWrite",
  "storage/delete",
] as const;
type PublicIdMethod = (typeof publicIdMethods)[number];
function requestRecordId(
  f: ReturnType<typeof fixture>,
  method: PublicIdMethod,
  id: string,
  revision: string,
) {
  switch (method) {
    case "storage/stat":
      return f.service.request(p, method, { id }, signal());
    case "storage/openRead":
      return f.service.request(
        p,
        method,
        { id, expectedRevision: revision, schemaVersion: 1 },
        signal(),
      );
    case "storage/delete":
      return f.service.request(p, method, { id, expectedRevision: revision }, signal());
    case "storage/beginWrite":
      return f.service.request(
        p,
        method,
        {
          ...input(Buffer.from("replacement")),
          target: { mode: "replace", id, expectedRevision: revision },
        },
        signal(),
      );
  }
}
it.each(publicIdMethods)(
  "public ID boundary: %s treats foreign and missing IDs identically without admitting work",
  async (method) => {
    const f = fixture(),
      foreign = fixture();
    const owned = await f.complete(Buffer.from("owned"));
    const other = await foreign.complete(Buffer.from("foreign"));
    const stat = f.deps.read.stat;
    f.deps.read.stat = vi.fn(async (actualOwner, id) => {
      expect(actualOwner).toEqual(owner);
      // The worker's namespace-scoped stat preserves this typed internal failure.
      if (!f.records.has(id)) throw new PersistenceFault("PLUGIN_E_STORAGE_IO", "not-found");
      return stat(actualOwner, id);
    });
    f.deps.read.open = vi.fn(f.deps.read.open);
    const before = await f.deps.evidence.quota(owner);
    f.reserve.mockClear();
    f.publish.mockClear();
    const missing = "00000000-0000-4000-8000-000000000099";
    for (let attempt = 0; attempt < 5; attempt++) {
      const unknown = await requestRecordId(f, method, missing, other.record.revision);
      const denied = await requestRecordId(f, method, other.record.id, other.record.revision);
      expect(denied).toEqual(unknown);
      expect(denied).toMatchObject({
        ok: false,
        error: {
          code: "PLUGIN_E_STALE_RESOURCE",
          detail: {
            kind: "resource",
            reason: "stale",
            resource:
              method === "storage/stat" || method === "storage/openRead"
                ? "storage-read"
                : "storage-write",
          },
        },
      });
    }
    expect(f.deps.read.stat).toHaveBeenCalledTimes(10);
    expect(f.deps.read.open).not.toHaveBeenCalled();
    expect(f.reserve).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
    expect(await f.deps.evidence.quota(owner)).toEqual(before);
    expect(f.records.get(owned.record.id)).toEqual(owned.record);
    expect(foreign.records.get(other.record.id)).toEqual(other.record);
    // An own record remains usable after repeated failures; admission/read slots did not leak.
    expect(await requestRecordId(f, method, owned.record.id, owned.record.revision)).toMatchObject({
      ok: true,
    });
    await f.service.close();
  },
);
it("public ID boundary: deletion after stat gives stale and releases every opening slot", async () => {
  const f = fixture(),
    record = (await f.complete(Buffer.from("owned"))).record;
  const open = f.deps.read.open;
  f.deps.read.open = vi.fn(async () => {
    throw new PersistenceFault("PLUGIN_E_STORAGE_IO", "not-found");
  });
  for (let attempt = 0; attempt < 5; attempt++)
    expect(await requestRecordId(f, "storage/openRead", record.id, record.revision)).toMatchObject({
      ok: false,
      error: {
        code: "PLUGIN_E_STALE_RESOURCE",
        detail: { kind: "resource", reason: "stale", resource: "storage-read" },
      },
    });
  expect(f.pins.size).toBe(0);
  f.deps.read.open = open;
  expect(await requestRecordId(f, "storage/openRead", record.id, record.revision)).toMatchObject({
    ok: true,
  });
  await f.service.close();
  expect(f.pins.size).toBe(0);
});
const unchangedIdFaults = [
  new PersistenceFault("PLUGIN_E_STORAGE_IO", "io"),
  new PersistenceFault("PLUGIN_E_STORAGE_IO", "permission"),
  new PersistenceFault("PLUGIN_E_STORAGE_IO", "corrupt"),
  new PersistenceFault("PLUGIN_E_STORAGE_VERSION", "schema-mismatch"),
  new Error("not-found"),
];
it.each(unchangedIdFaults)(
  "public ID boundary: preserves other typed errors and does not match raw error text (%#)",
  async (error) => {
    const f = fixture();
    f.deps.read.stat = async () => {
      throw error;
    };
    const expected =
      error instanceof PersistenceFault
        ? error.result
        : new PersistenceFault("PLUGIN_E_STORAGE_IO", "io").result;
    for (const method of publicIdMethods)
      expect(
        await requestRecordId(
          f,
          method,
          "00000000-0000-4000-8000-000000000099",
          "r_" + "0".repeat(32),
        ),
      ).toEqual(expected);
    expect(f.reserve).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  },
);
it("public ID boundary: own revision conflicts and real open I/O errors remain unchanged", async () => {
  const f = fixture(),
    record = (await f.complete(Buffer.from("owned"))).record;
  for (const method of ["storage/openRead", "storage/beginWrite", "storage/delete"] as const)
    expect(await requestRecordId(f, method, record.id, "r_" + "0".repeat(32))).toMatchObject({
      ok: false,
      error: {
        code: "PLUGIN_E_STORAGE_CONFLICT",
        detail: { reason: "revision-mismatch" },
      },
    });
  const fault = new PersistenceFault("PLUGIN_E_STORAGE_IO", "io");
  f.deps.read.open = async () => {
    throw fault;
  };
  expect(await requestRecordId(f, "storage/openRead", record.id, record.revision)).toEqual(
    fault.result,
  );
});

it.each(["not-committed", "unknown", "lost", "committed"] as const)(
  "N09: rejected publication reconciles the original ticket as %s without republishing",
  async (outcome) => {
    const f = fixture(),
      begin = await f.begin(new Uint8Array());
    await f.service.request(p, "storage/sealWrite", { write: begin.write }, signal());
    const rejection = new Error("stale");
    f.deps.engine.publish = vi.fn(async () => {
      throw rejection;
    });
    f.deps.engine.reconcile = vi.fn(async (ticket) => {
      if (outcome === "lost") throw new Error("worker-unavailable");
      if (outcome === "committed") return f.publish(ticket);
      return { disposition: outcome };
    });
    const reply = await f.service.request(
      p,
      "storage/commitWrite",
      { write: begin.write },
      signal(),
    );
    if (outcome === "not-committed") {
      expect(reply).toMatchObject({
        ok: false,
        error: {
          code: "PLUGIN_E_STALE_RESOURCE",
          detail: { kind: "resource", reason: "stale" },
        },
      });
      expect(f.service.admittedWrites(owner)[0]?.state).toBe("sealed");
      expect(f.records.size).toBe(0);
    } else if (outcome === "committed") expect(reply).toMatchObject({ ok: true });
    else
      expect(reply).toMatchObject({
        ok: false,
        error: {
          code: "PLUGIN_E_STORAGE_IO",
          detail: { reason: "publish-uncertain", disposition: "unknown" },
        },
      });
    expect(f.deps.engine.publish).toHaveBeenCalledOnce();
    expect(f.deps.engine.reconcile).toHaveBeenCalledExactlyOnceWith(f.reserve.mock.calls[0]![0]);
    await f.service.close();
  },
);
