import { z } from "zod";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  decodeRecoveryEnvelope,
  recoveryEnvelopeSchema,
  storedRecoverySchema,
  Namespace,
} from "./namespace.js";
import { createPersistenceRecovery } from "./recovery-port.js";
import {
  owner,
  retained,
  openProfile,
  historical,
  registeredPublishingCreate,
  installLegacy,
  installRegistrationPredecessor,
  replaceLegacyBytes,
  digest,
  modes,
  cuts,
  recoveryId,
  cutWriter,
} from "./support/recovery-publication-profile.js";
import {
  checkpointRecoveryId,
  type PersistenceEvidencePort,
  type StoredRecovery,
} from "./engine-port.js";
import type { AtomicStore } from "./atomic-store.js";
const roots: string[] = [],
  stores: AtomicStore[] = [];
async function directory() {
  const root = await mkdtemp(path.join(tmpdir(), "re2-"));
  roots.push(root);
  return root;
}
async function open(root: string, epoch = owner.hostEpoch) {
  const p = await openProfile(root, epoch);
  stores.push(p.store);
  return p;
}
async function close(store: AtomicStore) {
  await store.dispose();
  stores.splice(stores.indexOf(store), 1);
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) await store.dispose();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
async function document(store: AtomicStore, id: string) {
  const ns = await Namespace.open(store.fs, owner.sourceKey),
    loc = await ns.location({ kind: "recovery", key: id }),
    head = await ns.head(loc);
  expect(head).toBeTruthy();
  const bytes = Buffer.from(
    (await store.auxiliary({ ...owner, hostEpoch: store.fs.profile.hostEpoch }, "recovery", id))!,
  );
  expect(head).toMatchObject({ byteLength: bytes.length, sha256: digest(bytes) });
  const raw = JSON.parse(bytes.toString());
  expect(bytes.equals(Buffer.from(JSON.stringify(raw)))).toBe(true);
  return { head, bytes, raw };
}
it("projects the strict envelope within both ceilings for adjacent clock samples", async () => {
  const { store, clock } = await open(await directory()),
    { row, ticket, pin } = await retained(store);
  const wall = vi.spyOn(Date, "now");
  for (const [epoch, now, cap, want] of [
    [100000, 0, 130000, 130000],
    [100000, 0.125, 130000, 129999],
    [100000, 0.5, 130000, 129999],
    [100000.875, 0.5, 130000, 129999],
    [100000, 0.875, 125000, 125000],
    [70000, 0.5, 130000, 99999],
    [200000, 0.125, 130000, 130000],
    [1700000000000, 1.0000000000000002, Infinity, 1700000029998],
    [100000, Number.MIN_VALUE, 130000, 129999],
    [100000, 29999.999999999996, 130000, 100000],
  ] as const) {
    wall.mockReturnValue(epoch);
    clock.now = now;
    const input = {
      ...row,
      expiresAt: Number.isFinite(cap) ? cap : null,
      report: {
        ...row.report,
        records: [
          { ...row.report.records[0]!, expiresAt: Number.MAX_SAFE_INTEGER },
          { ...row.report.records[0]!, expiresAt: 100 },
        ],
      },
    };
    await store.saveRecovery(input);
    const { raw } = await document(store, row.id);
    expect(storedRecoverySchema.parse(raw.value)).toMatchObject({
      expiresAt: want,
      ticket,
      report: { records: [{ expiresAt: want }, { expiresAt: 100 }] },
    });
    expect(Object.keys(raw)).toEqual(["formatVersion", "value"]);
    expect(raw.formatVersion).toBe(1);
    expect(await store.loadRecovery(row.id)).toEqual(raw.value);
    expect(await store.retainSealed(ticket)).toEqual(pin);
  }
  const fractional = await open(await directory());
  fractional.clock.now = 0.25;
  const second = await retained(fractional.store);
  expect(second.pin.expiresMonotonicMs).toBe(30000.25);
  for (const [now, remaining] of [
    [1.125, 29999],
    [1.25, 29999],
    [1.5, 29998],
  ] as const) {
    wall.mockReturnValue(100000);
    fractional.clock.now = now;
    await fractional.store.saveRecovery(second.row);
    expect((await document(fractional.store, second.row.id)).raw.value.expiresAt).toBe(
      100000 + remaining,
    );
  }
  // Isolate the projection samples from writeDocument's own publication clock.
  const observations: string[] = [];
  const writer = store["writeDocument"].bind(store);
  const sampling = vi.spyOn(store.fs, "now").mockImplementation(() => {
    observations.push("mono");
    return clock.now;
  });
  wall.mockImplementation(() => {
    observations.push("wall");
    return 100000;
  });
  store["writeDocument"] = (...args) => {
    expect(observations).toEqual(["wall", "mono"]);
    sampling.mockRestore();
    wall.mockReturnValue(100000);
    return writer(...args);
  };
  clock.now = 0.125;
  await store.saveRecovery(row);
  store["writeDocument"] = writer;
  const before = (await document(store, row.id)).head;
  for (const now of [30000, 30000.000000000004]) {
    clock.now = now;
    await expect(store.saveRecovery(row)).rejects.toThrow("incomplete");
    expect((await document(store, row.id)).head).toEqual(before);
  }
  clock.now = 29999;
  const admission = vi.fn(async (value: StoredRecovery) => {
    clock.now = 30000;
    await store.saveRecovery(value);
  });
  const result = await host(store, admission).retain(owner, row.report, {
    ticket,
    sealedPin: row.sealedPin,
  });
  expect(admission).toHaveBeenCalledOnce();
  expect(result.state).toBe("uncertain");
  expect((await document(store, row.id)).head).toEqual(before);
});
function host(store: AtomicStore, save: PersistenceEvidencePort["saveRecovery"]) {
  // Only the evidence port is used during retain/restore.
  return createPersistenceRecovery({
    now: () => 0,
    wall: () => 100000,
    backend: {
      evidence: {
        loadRecovery: store.loadRecovery.bind(store),
        recoveryPage: store.recoveryPage.bind(store),
        saveRecovery: save,
      },
    },
  } as Parameters<typeof createPersistenceRecovery>[0]);
}
function pad(report: StoredRecovery["report"], length: number, unicode: boolean) {
  report.errors = Array.from({ length: 16 }, () => ({
    code: "PLUGIN_E_STORAGE_IO",
    message: unicode ? '雪"' : "x",
  }));
  let remaining = length - size(report);
  for (const error of report.errors) {
    const add = Math.min(remaining, 500);
    error.message += "x".repeat(add);
    remaining -= add;
  }
  expect(size(report)).toBe(length);
}
it.each(["retryable", "uncertain"] as const)(
  "charges %s UTF-8 bytes at 8191/8192/8193 on create and replacement",
  async (state) => {
    const { store, clock } = await open(await directory()),
      { row } = await retained(store);
    vi.spyOn(Date, "now").mockReturnValue(100000);
    clock.now = 0.5;
    for (const replace of [false, true])
      for (const length of [8191, 8192, 8193]) {
        const id = randomUUID(),
          report = structuredClone(row.report);
        report.recovery = id;
        report.state = state;
        if (state === "uncertain") {
          delete report.retryAction;
          report.records[0]!.payload = "none";
          delete report.records[0]!.expiresAt;
        }
        pad(report, length, state === "uncertain");
        const old = {
          ...row,
          id,
          report: { ...report, errors: [], records: [] },
          ticket: null,
          sealedPin: null,
          expiresAt: null,
        };
        if (replace) await store.saveRecovery(old);
        const prior = replace ? (await document(store, id)).head : null;
        let attempted = false;
        const reserve = vi.spyOn(store, "reserve"),
          recovery = host(store, async (value) => {
            attempted = true;
            expect(size(value.report)).toBe(length);
            await store.saveRecovery(value);
          });
        const result = recovery.retain(owner, report, {
          ticket: row.ticket,
          sealedPin: row.sealedPin,
        });
        if (length === 8193) {
          await expect(result).rejects.toThrow();
          expect(attempted).toBe(false);
          await expect(store.saveRecovery({ ...row, id, report })).rejects.toThrow("size-limit");
          await expect(
            store.saveRecovery({
              ...row,
              id,
              report,
              ticket: null,
              sealedPin: null,
              expiresAt: null,
            }),
          ).rejects.toThrow("size-limit");
          expect(reserve).not.toHaveBeenCalled();
          expect(replace ? (await document(store, id)).head : await store.loadRecovery(id)).toEqual(
            prior,
          );
        } else {
          await result;
          expect(attempted).toBe(true);
          const { raw, bytes } = await document(store, id);
          expect(reserve.mock.calls.map((c) => c[1])).toEqual([bytes.length]);
          expect(size(raw.value.report)).toBe(length);
          expect(raw.value.expiresAt).toBe(129999);
          expect(await store.loadRecovery(id)).toEqual(storedRecoverySchema.parse(raw.value));
          expect((await store.recoveryPage()).items).toContainEqual(raw.value);
        }
        reserve.mockRestore();
      }
  },
);
it("refuses report growth before admission and preserves a null unpinned predecessor", async () => {
  const { store } = await open(await directory()),
    { row } = await retained(store);
  const prior = { ...row, sealedPin: null, ticket: null, expiresAt: null };
  await store.saveRecovery(prior);
  expect(await store.loadRecovery(row.id)).toEqual(prior);
  const head = (await document(store, row.id)).head;
  const ns = await Namespace.open(store.fs, owner.sourceKey),
    stage = ns.path("staging");
  const staging = await store.fs.entries(stage, 4096),
    quota = store.quota.snapshot(owner.sourceKey);
  delete row.report.records[0]!.expiresAt;
  const reserve = vi.spyOn(store, "reserve"),
    admit = vi.spyOn(store as unknown as { admitted: () => void }, "admitted");
  await expect(store.saveRecovery(row)).rejects.toThrow("size-limit");
  const oversized = { ...prior, owner: { ...owner, pluginId: "x" } };
  oversized.owner.pluginId += "x".repeat(2097153 - size({ formatVersion: 1, value: oversized }));
  expect(size({ formatVersion: 1, value: oversized })).toBe(2097153);
  await expect(store.saveRecovery(oversized)).rejects.toThrow("size-limit");
  expect(admit).not.toHaveBeenCalled();
  expect(store.quota.snapshot(owner.sourceKey)).toEqual(quota);
  expect(await store.fs.entries(stage, 4096)).toEqual(staging);
  expect(reserve).not.toHaveBeenCalled();
  expect((await document(store, row.id)).head).toEqual(head);
});
it.each(["equal", "smaller", "uncertain", "boundary"] as const)(
  "restores exact old %s bytes read-only and retires them on an ordinary mutation",
  async (family) => {
    const root = await directory(),
      first = await open(root);
    const { row, head, bytes, headPath, objectPath } = await installLegacy(first.store, family);
    // Reconstruct a strict input, then replay the exact two old min operations.
    const raw = JSON.parse(bytes.toString());
    const input = { ...structuredClone(row), expiresAt: family === "uncertain" ? null : 130000 };
    const item = input.report.records[0]!;
    if (item.expiresAt === row.expiresAt) item.expiresAt = 130000;
    storedRecoverySchema.parse(input);
    const oldCap = Math.min(input.expiresAt ?? Infinity, 100000 + 30000 - 0.5);
    const replay = {
      ...input,
      expiresAt: oldCap,
      report: {
        ...input.report,
        records: input.report.records.map((r) =>
          r.payload === "complete-staging"
            ? { ...r, expiresAt: Math.min(r.expiresAt ?? Infinity, oldCap) }
            : r,
        ),
      },
    };
    expect(Buffer.from(JSON.stringify({ formatVersion: 1, value: replay }))).toEqual(bytes);
    const sibling = {
      ...row,
      id: randomUUID(),
      ticket: null,
      sealedPin: null,
      expiresAt: null,
      report: { ...row.report, records: [] },
    };
    await first.store.saveRecovery(sibling);
    if (row.ticket?.metadata.kind !== "record") throw Error("expected historical record");
    const checkpoint = randomUUID();
    const checkpointDocument = {
      formatVersion: 1,
      checkpoint,
      record: row.ticket.metadata.record,
      binding: null,
      state: "open",
    };
    await first.store["writeDocument"](owner, "recovery", checkpoint, checkpointDocument);
    const checkpointHead = (await document(first.store, checkpoint)).head;
    await expect(first.store.saveRecovery(row)).rejects.toThrow();
    await close(first.store);
    for (let pass = 0; pass < 4; pass++) {
      const epoch = randomUUID(),
        { store } = await open(root, epoch);
      expect(await store.loadRecovery(sibling.id)).toEqual(sibling);
      expect(await document(store, checkpoint)).toMatchObject({
        head: checkpointHead,
        raw: checkpointDocument,
      });
      const restored = await store.loadRecovery(row.id);
      if (pass === 0) {
        const normalized = decodeRecoveryEnvelope(raw, bytes);
        expect(Buffer.from(JSON.stringify(raw))).toEqual(bytes);
        expect(normalized.value.expiresAt).toBe(129999);
        expect(normalized.value.ticket?.deadlineMonotonicMs).toBe(120000.125);
        if (family === "boundary") {
          expect(size(row.report)).toBe(8194);
          expect(size(normalized.value.report)).toBe(8192);
        }
      }
      if (pass < 2) {
        expect(restored).toMatchObject({
          id: row.id,
          expiresAt: 129999,
          ticket: null,
          sealedPin: null,
          report: { state: "checkpoint-only", blocker: true, records: [{ payload: "none" }] },
        });
        const recovery = host(store, store.saveRecovery.bind(store));
        await recovery.restore();
        expect(
          recovery
            .snapshot()
            .items.find((i) => i.id === row.id)
            ?.actions.map((a) => a.kind),
        ).toEqual(["discard"]);
        expect(await readFile(headPath)).toEqual(head);
        expect(await readFile(objectPath)).toEqual(bytes);
        if (pass === 1) {
          if (family === "uncertain") await store.removeRecovery(row.id);
          else await store.saveRecovery({ ...restored!, owner: { ...owner, hostEpoch: epoch } });
        }
      } else if (family === "uncertain") expect(restored).toBeNull();
      else
        expect(storedRecoverySchema.parse((await document(store, row.id)).raw.value)).toEqual(
          restored,
        );
      await close(store);
    }
  },
);
const helper = fileURLToPath(new URL("./support/recovery-publication-profile.ts", import.meta.url));
const loader = new URL(
  "../../../../../../tests/desktop/persistence-source-loader.mjs",
  import.meta.url,
).href;
async function killAtCut(
  root: string,
  cut: string,
  mode: string,
): Promise<Awaited<ReturnType<typeof cutWriter>>> {
  const child = spawn(
    process.execPath,
    [
      "--experimental-transform-types",
      "--import",
      loader,
      helper,
      "--publication-cut-child",
      root,
      cut,
      mode,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let witness: string | undefined;
  let marker: string | undefined;
  let extraLine: string | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let killedAtMarker = false;
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const lines = createInterface({ input: child.stdout });
  let watchdogExpired = false;
  const timer = setTimeout(() => {
    watchdogExpired = true;
    // A marker just before the deadline still gets its full grace period.
    if (marker === undefined || extraLine !== undefined) child.kill("SIGKILL");
  }, 25000);
  lines.on("line", (line) => {
    if (witness === undefined) {
      witness = line;
      return;
    }
    if (marker !== undefined) {
      extraLine ??= line;
      if (watchdogExpired) child.kill("SIGKILL");
      return;
    }
    marker = line;
    graceTimer = setTimeout(() => {
      if (
        extraLine === undefined &&
        child.exitCode === null &&
        child.signalCode === null &&
        !child.killed
      )
        killedAtMarker = child.kill("SIGKILL");
    }, 200);
  });
  try {
    const [[code, signal]] = await Promise.all([once(child, "exit"), once(child, "close")]);
    const diagnostic = `expected parked ${cut}, received ${marker ?? "(no marker)"}; code=${code}, signal=${signal}, stderr=${stderr}`;
    expect(marker, diagnostic).toBe(`parked ${cut}`);
    expect(extraLine, diagnostic).toBeUndefined();
    expect(killedAtMarker, diagnostic).toBe(true);
    expect([code, signal], diagnostic).toEqual([null, "SIGKILL"]);
    return JSON.parse(witness!);
  } finally {
    clearTimeout(timer);
    clearTimeout(graceTimer);
    lines.close();
  }
}
const cells = modes.flatMap((mode) =>
  cuts.flatMap((cut) => [false, true].map((realDeath) => ({ mode, cut, realDeath }))),
);
it.each(cells)(
  "publication cuts with $mode predecessor at $cut, real death $realDeath",
  async ({ mode, cut, realDeath }) => {
    const root = await directory();
    const witness = realDeath
      ? await killAtCut(root, cut, mode)
      : await cutWriter(root, cut, mode, false);
    const { store } = await open(root, randomUUID());
    const row = await store.loadRecovery(recoveryId);
    const ns = await Namespace.open(store.fs, owner.sourceKey);
    const head = await ns.head(await ns.location({ kind: "recovery", key: recoveryId }));
    if (cut !== "after-publish" && cut !== "returned") expect(head).toEqual(witness.previous);
    if (cut === "after-publish" || cut === "returned") {
      expect(head?.sha256).toBe(witness.expectedHash);
      expect(head?.receipt.commitId).not.toBe(witness.previous?.receipt.commitId);
      const { raw } = await document(store, recoveryId);
      expect(storedRecoverySchema.parse(raw.value).expiresAt).toBe(129999);
      expect(row).toMatchObject({
        sealedPin: null,
        ticket: null,
        report: { state: "checkpoint-only", blocker: true },
      });
    } else if (mode === "empty" || mode === "removed") {
      expect(row).toBeNull();
      if (mode === "removed")
        expect((await document(store, recoveryId)).raw).toEqual({
          formatVersion: 1,
          removed: true,
          id: recoveryId,
        });
    } else if (mode === "legacy") {
      expect(row?.expiresAt).toBe(129999);
      expect((await document(store, recoveryId)).bytes).toEqual(historical("equal").bytes);
    } else expect(row).toMatchObject({ expiresAt: null, report: { state: "saved" } });
    await close(store);
  },
);
it("preserves committed and uncertain record outcomes across epoch changes", async () => {
  for (const matches of [true, false]) {
    const root = await directory(),
      first = await open(root);
    const { row } = await installLegacy(first.store, "equal"),
      ticket = structuredClone(row.ticket)!;
    if (ticket.metadata.kind !== "record") throw Error("fixture");
    if (!matches) ticket.metadata.record.revision = "r_" + "1".repeat(32);
    const bytes = Buffer.from([1]);
    await first.store.reserve(ticket, 1);
    await first.store.append(ticket, 0, bytes);
    await first.store.seal(ticket, 1, digest(bytes));
    expect((await first.store.publish(ticket)).disposition).toBe("committed");
    await close(first.store);
    const { store } = await open(root, randomUUID());
    expect(await store.loadRecovery(row.id)).toMatchObject({
      sealedPin: null,
      report: { state: matches ? "saved" : "uncertain", blocker: !matches },
      ticket: matches ? null : row.ticket,
    });
  }
});
type Envelope = { formatVersion: number; value: z.output<typeof storedRecoverySchema> };
function adjacentCases() {
  const cases: Array<[string, (raw: Envelope) => void]> = [
    [
      "integer row",
      (d) => {
        d.value.expiresAt = 130000;
      },
    ],
    [
      "null row",
      (d) => {
        d.value.expiresAt = null;
      },
    ],
    [
      "different fraction",
      (d) => {
        d.value.report.records[0]!.expiresAt = 129999.125;
      },
    ],
    [
      "larger complete",
      (d) => {
        d.value.report.records[0]!.expiresAt = 130000;
      },
    ],
    [
      "absent complete",
      (d) => {
        delete d.value.report.records[0]!.expiresAt;
      },
    ],
    [
      "fraction on nonstaging",
      (d) => {
        d.value.report.records[0]!.payload = "none";
      },
    ],
    [
      "missing pin",
      (d) => {
        d.value.sealedPin = null;
      },
    ],
    [
      "missing ticket",
      (d) => {
        d.value.ticket = null;
      },
    ],
    [
      "owner",
      (d) => {
        d.value.ticket!.owner.generation++;
      },
    ],
    [
      "epoch",
      (d) => {
        d.value.ticket!.owner.hostEpoch = randomUUID();
      },
    ],
    [
      "source",
      (d) => {
        d.value.owner.sourceKey = d.value.ticket!.owner.sourceKey = "other";
      },
    ],
    [
      "head key",
      (d) => {
        d.value.report.recovery = d.value.id = randomUUID();
      },
    ],
    [
      "recovery id",
      (d) => {
        d.value.report.recovery = randomUUID();
      },
    ],
    [
      "record id",
      (d) => {
        d.value.report.records[0]!.id = randomUUID();
      },
    ],
    [
      "target",
      (d) => {
        Object.assign(d.value.ticket!.target, { id: randomUUID() });
      },
    ],
    [
      "deleted",
      (d) => {
        Object.assign(d.value.ticket!.metadata, { deleted: true });
      },
    ],
    [
      "state",
      (d) => {
        d.value.report.state = "saved";
      },
    ],
    [
      "blocker",
      (d) => {
        d.value.report.blocker = false;
      },
    ],
    [
      "action",
      (d) => {
        delete d.value.report.retryAction;
      },
    ],
    [
      "version",
      (d) => {
        d.formatVersion = 2;
      },
    ],
    [
      "extra key",
      (d) => {
        Object.assign(d, { extra: true });
      },
    ],
    [
      "negative",
      (d) => {
        d.value.expiresAt = -0.5;
      },
    ],
    [
      "unsafe",
      (d) => {
        d.value.expiresAt = 2 ** 53;
      },
    ],
    [
      "length",
      (d) => {
        if (d.value.ticket?.metadata.kind === "record")
          d.value.ticket.metadata.record.byteLength = -1;
      },
    ],
    [
      "timestamp",
      (d) => {
        if (d.value.ticket?.metadata.kind === "record")
          d.value.ticket.metadata.record.updatedAt = 0.5;
      },
    ],
  ];
  const recordFields = {
    id: randomUUID(),
    revision: "r_" + "0".repeat(32),
    kind: "INVALID",
    schemaVersion: 0,
    label: "Lab\u2028",
    mediaType: "text/html",
    byteLength: 0,
    sha256: "bad",
    createdAt: -1,
    updatedAt: 1.5,
    checkpoint: "open",
    interrupted: true,
  };
  for (const [field, invalid] of Object.entries(recordFields))
    cases.push([
      "record." + field,
      (d) => {
        const metadata = d.value.ticket!.metadata;
        if (metadata.kind !== "record") throw Error("fixture");
        Object.assign(metadata.record, { [field]: invalid });
      },
    ]);
  cases.push(
    [
      "ticket id",
      (d) => {
        d.value.ticket!.id = randomUUID();
      },
    ],
    [
      "ticket deadline",
      (d) => {
        d.value.ticket!.deadlineMonotonicMs = 119999.5;
      },
    ],
    [
      "metadata kind",
      (d) => {
        Object.assign(d.value.ticket!.metadata, { kind: "settings" });
      },
    ],
    [
      "target kind",
      (d) => {
        Object.assign(d.value.ticket!.target, { kind: "settings" });
      },
    ],
    [
      "target revision",
      (d) => {
        Object.assign(d.value.ticket!.target, { expectedRevision: "r_bad" });
      },
    ],
    [
      "owner plugin",
      (d) => {
        d.value.ticket!.owner.pluginId += "x";
      },
    ],
    [
      "owner process",
      (d) => {
        d.value.ticket!.owner.processEpoch = randomUUID();
      },
    ],
    [
      "owner source",
      (d) => {
        d.value.ticket!.owner.sourceKey += "x";
      },
    ],
    [
      "pending settings",
      (d) => {
        d.value.report.pendingSettings = true;
      },
    ],
    [
      "final",
      (d) => {
        d.value.report.records[0]!.final = true;
      },
    ],
  );
  cases.push([
    "record.label control character",
    (d) => {
      if (d.value.ticket?.metadata.kind !== "record") throw Error("fixture");
      d.value.ticket.metadata.record.label = "Lab\u0001";
    },
  ]);
  type Mutation = {
    name: string;
    family: "equal" | "boundary" | "uncertain";
    mutate: (bytes: Buffer) => Buffer;
    scanBlocked?: boolean;
  };
  const result: Mutation[] = cases.map(([name, mutate]) => ({
    name,
    family: "equal",
    scanBlocked: name === "version",
    mutate: (bytes) => {
      const raw: Envelope = JSON.parse(bytes.toString());
      mutate(raw);
      return Buffer.from(JSON.stringify(raw));
    },
  }));
  for (const [name, from, to] of [
    ["whitespace", "{", "{ "],
    ["duplicate", '"formatVersion":1', '"formatVersion":1,"formatVersion":1'],
    ["reorder", '"state":"retryable","blocker":true', '"blocker":true,"state":"retryable"'],
    ["decimal", "129999.5", "129999.50"],
    ["exponent", "129999.5", "1.299995e5"],
    ["escaped label", '"Lab"', '"\\u004cab"'],
  ])
    result.push({
      name: name!,
      family: "equal",
      mutate: (bytes) => Buffer.from(bytes.toString().replace(from!, to!)),
    });
  // Only the row has an expiry. Change its token without normalizing the
  // spelling (JSON.parse also accepts exponents which overflow binary64).
  for (const token of [
    "5e-324",
    String(2 ** -92),
    String(3 * 2 ** -92),
    String(2 ** -41 + 2 ** -93),
    String(2 ** -37 + 2 ** -89),
    String(2 ** -39 + 2 ** -91),
    "-0.5",
    "1e999",
    "-1e999",
    "1e300",
  ]) {
    result.push({
      name: "clock cap " + token,
      family: "uncertain",
      mutate: (bytes) =>
        Buffer.from(bytes.toString().replace('"expiresAt":129999.5', '"expiresAt":' + token)),
    });
  }
  for (const hex of ["ff", "80", "c0af", "e228a1", "eda080", "f4908080", "f09f92"]) {
    result.push({
      name: "utf8 " + hex,
      family: "equal",
      scanBlocked: true,
      mutate: (bytes) => {
        const i = bytes.indexOf("Lab");
        return Buffer.concat([
          bytes.subarray(0, i),
          Buffer.from(hex, "hex"),
          bytes.subarray(i + 3),
        ]);
      },
    });
  }
  for (let i = 0; i < 16; i++)
    result.push({
      name: "8193 at error " + i,
      family: "boundary",
      mutate: (bytes) => {
        const raw: Envelope = JSON.parse(bytes.toString());
        raw.value.report.errors[i]!.message += "x";
        return Buffer.from(JSON.stringify(raw));
      },
    });
  result.push({
    name: "24972 byte report",
    family: "boundary",
    mutate: (bytes) => {
      const raw: Envelope = JSON.parse(bytes.toString());
      for (const error of raw.value.report.errors) error.message = "x".repeat(1500);
      expect(size(raw.value.report)).toBe(24972);
      return Buffer.from(JSON.stringify(raw));
    },
  });
  return result;
}

// These mutations still reproduce admitted bytes. Only the store enforces disk location.
const replayableMutations = new Set([
  "missing pin",
  "missing ticket",
  "owner",
  "epoch",
  "source",
  "head key",
  "recovery id",
  "record id",
  "target",
  "deleted",
  "state",
  "blocker",
  "action",
  "record.id",
  "record.revision",
  "record.label",
  "record.byteLength",
  "record.checkpoint",
  "record.interrupted",
  "ticket id",
  "ticket deadline",
  "owner plugin",
  "owner process",
  "owner source",
  "pending settings",
  "final",
]);
it.each(adjacentCases())(
  "checks live and restart reads for $name",
  async ({ name, family, mutate, scanBlocked }) => {
    const root = await directory(),
      { store } = await open(root);
    const sample = await installLegacy(store, family);
    const sibling = {
      ...sample.row,
      id: randomUUID(),
      expiresAt: null,
      sealedPin: null,
      ticket: null,
      report: { ...sample.row.report, records: [] },
    };
    await store.saveRecovery(sibling);
    const bytes = mutate(sample.bytes);
    expect(bytes.equals(sample.bytes)).toBe(false);
    await replaceLegacyBytes(sample, bytes);
    // Same strict envelope and replacement-character decoding as the 7228dde reader.
    const strict = z
      .strictObject({ formatVersion: z.literal(1), value: storedRecoverySchema })
      .safeParse(JSON.parse(bytes.toString("utf8")));
    if (strict.success) throw Error("negative fixture passed baseline schema");
    if (replayableMutations.has(name)) {
      const raw: Envelope = JSON.parse(bytes.toString());
      const normalized = structuredClone(raw);
      normalized.value.expiresAt = normalized.value.report.records[0]!.expiresAt = 129999;
      expect(decodeRecoveryEnvelope(raw, bytes)).toEqual(recoveryEnvelopeSchema.parse(normalized));
      const wrongLocation = name === "source" || name === "head key";
      for (const current of [store, null]) {
        const reader = current ?? (await open(root, randomUUID())).store;
        if (wrongLocation) await expect(reader.loadRecovery(sibling.id)).rejects.toThrow("corrupt");
        else await expect(reader.loadRecovery(sibling.id)).resolves.toEqual(sibling);
        await close(reader);
      }
      return;
    }
    const message = name === "version" ? "unsupported-format" : strict.error.message;
    await expect(store.loadRecovery(sibling.id)).rejects.toMatchObject({ message });
    await close(store);
    if (scanBlocked) await expect(open(root, randomUUID())).rejects.toThrow("recovery-blocked");
    else {
      const restarted = await open(root, randomUUID());
      await expect(restarted.store.loadRecovery(sibling.id)).rejects.toMatchObject({ message });
    }
  },
);
it.each(["NaN", "Infinity", "-Infinity"])(
  "preserves live JSON failure and restart scan failure for literal %s",
  async (token) => {
    const root = await directory(),
      { store } = await open(root);
    const sample = await installLegacy(store, "uncertain");
    // Open the namespace through the running store before installing damaged bytes.
    await store.auxiliary(sample.row.owner, "recovery", sample.row.id);
    const bytes = Buffer.from(
      sample.bytes.toString().replace('"expiresAt":129999.5', '"expiresAt":' + token),
    );
    expect(() => JSON.parse(bytes.toString())).toThrow(SyntaxError);
    await replaceLegacyBytes(sample, bytes);
    await expect(store.loadRecovery(sample.row.id)).rejects.toThrow(SyntaxError);
    await close(store);
    await expect(open(root, randomUUID())).rejects.toThrow("recovery-blocked");
  },
);

it.each(["uncertain", "boundary"] as const)(
  "can save the restored %s row and reopen the strict replacement",
  async (family) => {
    const root = await directory(),
      first = await open(root),
      sample = await installLegacy(first.store, family);
    if (family === "boundary") {
      const row = sample.row;
      row.report.errors[0]!.message = row.report.errors[0]!.message.slice(1);
      expect(size(row.report)).toBe(8193); // integer preimage occupies 8191 bytes
      await replaceLegacyBytes(
        sample,
        Buffer.from(JSON.stringify({ formatVersion: 1, value: row })),
      );
    }
    await close(first.store);
    const epoch = randomUUID(),
      second = await open(root, epoch);
    const row = await second.store.loadRecovery(sample.row.id);
    expect(row).toMatchObject({ expiresAt: 129999, sealedPin: null });
    const replacement = { ...row!, owner: { ...owner, hostEpoch: epoch } };
    await second.store.saveRecovery(replacement);
    const saved = await document(second.store, replacement.id);
    expect(storedRecoverySchema.parse(saved.raw.value)).toEqual(replacement);
    await close(second.store);
    const last = await open(root, randomUUID());
    expect(await last.store.loadRecovery(replacement.id)).toEqual(replacement);
    expect((await document(last.store, replacement.id)).bytes).toEqual(saved.bytes);
  },
);
function watchObservation(fs: AtomicStore["fs"]) {
  const effects = (
    [
      "write",
      "atomicReplace",
      "mkdir",
      "removeEmpty",
      "unlink",
      "sync",
      "syncDirectory",
      "directorySync",
    ] as const
  ).map((k) => vi.spyOn(fs, k));
  const opens = vi.spyOn(fs, "open");
  return () => {
    for (const effect of effects) expect(effect).not.toHaveBeenCalled();
    expect(opens.mock.calls.every(([, mode]) => mode === "read" || mode === "directory-list")).toBe(
      true,
    );
  };
}
it("rejects a correctly hashed BOM-prefixed recovery envelope during proof observation without writing", async () => {
  const { store, fs } = await open(await directory());
  const { row } = await retained(store, recoveryId);
  const sample = await installLegacy(store, "equal");
  const strict = recoveryEnvelopeSchema.parse({ formatVersion: 1, value: row });
  const bytes = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(JSON.stringify(strict)),
  ]);
  await replaceLegacyBytes(sample, bytes);
  const assertReadOnly = watchObservation(fs);
  await expect(
    store.observeBarrier(
      {
        id: randomUUID(),
        scope: { kind: "namespace", owner },
        through: 1,
        deadlineMonotonicMs: 100,
      },
      [],
      100,
    ),
  ).rejects.toThrow(SyntaxError);
  assertReadOnly();
});
it("observes a valid final proof beside a legacy blocker without writing", async () => {
  const { store, fs } = await open(await directory());
  const sample = await installLegacy(store, "equal");
  const ticket = { ...historical("equal").row.ticket!, id: randomUUID() };
  if (ticket.metadata.kind !== "record" || ticket.target.kind !== "record") throw Error("fixture");
  const record = ticket.metadata.record;
  ticket.target.id = record.id = randomUUID();
  record.checkpoint = "final";
  const payload = Buffer.from([1]);
  await store.reserve(ticket, payload.length);
  await store.append(ticket, 0, payload);
  await store.seal(ticket, payload.length, digest(payload));
  expect((await store.publish(ticket)).disposition).toBe("committed");
  const checkpoint = randomUUID();
  await store["writeDocument"](owner, "recovery", checkpoint, {
    formatVersion: 1,
    checkpoint,
    record,
    binding: null,
    state: "final",
  });
  await store.saveRecovery({
    id: checkpointRecoveryId(checkpoint),
    owner,
    ticket: null,
    sealedPin: null,
    expiresAt: null,
    report: {
      state: "saved",
      blocker: false,
      pendingSettings: false,
      errors: [],
      records: [
        {
          id: record.id,
          final: true,
          committedRevision: record.revision,
          payload: "checkpoint-only",
        },
      ],
    },
  });
  const assertReadOnly = watchObservation(fs);
  const barrier = {
    id: randomUUID(),
    scope: { kind: "target" as const, owner, recordId: record.id },
    through: 1,
    deadlineMonotonicMs: 100,
  };
  expect(await store.observeBarrier(barrier, [ticket], 100)).toMatchObject({
    state: "saved",
    accepted: [ticket.id],
    incomplete: [],
    unknown: [],
  });
  assertReadOnly();
  expect(await readFile(sample.objectPath)).toEqual(sample.bytes);
  expect(await readFile(sample.headPath)).toEqual(sample.head);
});
it("strictly parses both registered histories with integer expiry", () => {
  const sample = historical("registeredAfter");
  expect(sample.bytes).toHaveLength(1486);
  for (const row of [sample.row, registeredPublishingCreate()]) {
    expect(row.id).not.toBe(row.ticket!.id);
    const doc = { formatVersion: 1, value: { ...row } };
    expect(recoveryEnvelopeSchema.safeParse(doc).success).toBe(false);
    doc.value.expiresAt = Math.floor(row.expiresAt!);
    for (const item of row.report.records)
      if (item.expiresAt !== undefined) item.expiresAt = Math.floor(item.expiresAt);
    expect(recoveryEnvelopeSchema.parse(doc)).toEqual(doc);
  }
});
it("restores the RE4R publishing create with a visible committed revision", async () => {
  const root = await directory();
  const { store } = await open(root);
  const sample = await installLegacy(store, "registeredAfter");
  const row = registeredPublishingCreate();
  const bytes = Buffer.from(JSON.stringify({ formatVersion: 1, value: row }));
  await replaceLegacyBytes(sample, bytes);
  const head = await readFile(sample.headPath);
  const ticket = row.ticket!;
  if (ticket.metadata.kind !== "record") throw Error("fixture");
  await store.reserve(ticket, 0);
  await store.seal(ticket, 0, ticket.metadata.record.sha256);
  expect((await store.publish(ticket)).disposition).toBe("committed");
  const sibling = {
    ...row,
    id: randomUUID(),
    ticket: null,
    sealedPin: null,
    expiresAt: null,
    report: { ...row.report, records: [] },
  };
  await store.saveRecovery(sibling);
  expect(await store.loadRecovery(sibling.id)).toEqual(sibling);
  expect(await store.loadRecovery(row.id)).toMatchObject({ expiresAt: 129999, report: row.report });
  await close(store);
  const epoch = randomUUID();
  const fresh = (await open(root, epoch)).store;
  expect(await fresh.loadRecovery(sibling.id)).toEqual(sibling);
  const restored = await fresh.loadRecovery(row.id);
  expect(restored).toMatchObject({
    id: row.id,
    expiresAt: 129999,
    ticket: null,
    sealedPin: null,
    report: { state: "saved", records: row.report.records },
  });
  expect(await readFile(sample.headPath)).toEqual(head);
  expect(await readFile(sample.objectPath)).toEqual(bytes);
  const replacement = { ...restored!, owner: { ...row.owner, hostEpoch: epoch } };
  await fresh.saveRecovery(replacement);
  const saved = await fresh.auxiliary(replacement.owner, "recovery", row.id);
  expect(recoveryEnvelopeSchema.parse(JSON.parse(Buffer.from(saved!).toString())).value).toEqual(
    replacement,
  );
});
it("reads the host registration-after-admission object live and across fresh epochs", async () => {
  const root = await directory();
  let { store } = await open(root);
  const sample = await installLegacy(store, "registeredAfter");
  expect(sample.bytes.length).toBe(1486);
  const sibling = {
    ...sample.row,
    id: randomUUID(),
    sealedPin: null,
    ticket: null,
    expiresAt: null,
    report: { ...sample.row.report, records: [] },
  };
  await store.saveRecovery(sibling);
  await installRegistrationPredecessor(store);
  await expect(store.loadRecovery(sibling.id)).resolves.toEqual(sibling);
  for (let pass = 0; pass < 3; pass++) {
    const row = await store.loadRecovery(sample.row.id);
    expect(row).toMatchObject({ id: sample.row.id, sealedPin: null, expiresAt: 129999 });
    expect(await readFile(sample.objectPath)).toEqual(sample.bytes);
    expect(await readFile(sample.headPath)).toEqual(sample.head);
    if (pass > 0)
      expect(row).toMatchObject({
        ticket: null,
        report: { state: "checkpoint-only", blocker: true },
      });
    if (pass === 2) {
      await store.saveRecovery({
        ...row!,
        owner: { ...row!.owner, hostEpoch: store.fs.profile.hostEpoch },
      });
    }
    await close(store);
    ({ store } = await open(root, randomUUID()));
  }
  const restored = await store.loadRecovery(sample.row.id);
  expect(restored).toMatchObject({ id: sample.row.id, expiresAt: 129999 });
  const bytes = await store.auxiliary(
    { ...sample.row.owner, hostEpoch: store.fs.profile.hostEpoch },
    "recovery",
    sample.row.id,
  );
  expect(
    storedRecoverySchema.parse(JSON.parse(Buffer.from(bytes!).toString()).value),
  ).toMatchObject({
    expiresAt: 129999,
  });
});

it.each(["retryable", "uncertain", "checkpoint-only", "saved"] as const)(
  "checks every serialized host ticket and action combination for %s",
  (state) => {
    // Timing and request mode have no separate fields on disk. Enumerate
    // their distinct observable projections using the real host key order.
    const sample = historical("registeredAfter");
    for (const replace of [false, true])
      for (const deleted of [false, true])
        for (const checkpoint of ["none", "open", "final"] as const)
          for (const identity of ["ticket", "registration", "unrelated", "coincident"] as const)
            for (const action of [false, true]) {
              const raw: Envelope = JSON.parse(sample.bytes.toString());
              const row = raw.value;
              const ticket = row.ticket!;
              if (ticket.metadata.kind !== "record" || ticket.target.kind !== "record")
                throw Error("fixture");
              if (!replace) {
                ticket.target.expectedRevision = null;
                row.report.records[0]!.committedRevision = null;
              }
              ticket.metadata.deleted = deleted;
              ticket.metadata.record.checkpoint = checkpoint;
              // A non-8 variant distinguishes fallback from a possible hash collision.
              ticket.id = ticket.id.slice(0, 19) + "a" + ticket.id.slice(20);
              if (identity === "ticket") row.id = ticket.id;
              if (identity === "unrelated") row.id = row.id.slice(0, 19) + "9" + row.id.slice(20);
              if (identity === "coincident") ticket.id = row.id;
              row.report.recovery = row.id;
              row.report.state = state;
              if (!action) delete row.report.retryAction;
              const bytes = Buffer.from(JSON.stringify(raw));
              const decode = () => decodeRecoveryEnvelope(raw, bytes);
              const label = JSON.stringify({
                replace,
                deleted,
                checkpoint,
                identity,
                state,
                action,
              });
              const expected = structuredClone(raw);
              expected.value.expiresAt = expected.value.report.records[0]!.expiresAt = 129999;
              expect(decode(), label).toEqual(recoveryEnvelopeSchema.parse(expected));
            }
  },
);

it.each([2 ** -91, 3 * 2 ** -91, 2 ** -39, 0.125, 129999.875])(
  "replays representable fractional cap %s",
  (cap) => {
    const raw: Envelope = JSON.parse(historical("uncertain").bytes.toString());
    raw.value.expiresAt = cap;
    expect(decodeRecoveryEnvelope(raw, Buffer.from(JSON.stringify(raw))).value.expiresAt).toBe(
      Math.floor(cap),
    );
  },
);

it("replays the lifecycle report, host identity and record-service ticket order", async () => {
  const root = await directory(),
    initial = await open(root),
    sample = await installLegacy(initial.store, "equal");
  const row = { ...sample.row },
    ticket = row.ticket!;
  if (ticket.metadata.kind !== "record") throw Error("fixture");
  const { kind, record, deleted } = ticket.metadata;
  row.ticket = {
    id: ticket.id,
    owner: ticket.owner,
    deadlineMonotonicMs: ticket.deadlineMonotonicMs,
    metadata: { kind, record, deleted },
    target: ticket.target,
  };
  const { state, blocker, pendingSettings, records, errors, recovery, retryAction } = row.report;
  row.report = {
    state,
    blocker,
    pendingSettings,
    records,
    errors,
    recovery: recovery!,
    retryAction: retryAction!,
  };
  const bytes = Buffer.from(JSON.stringify({ formatVersion: 1, value: row }));
  await replaceLegacyBytes(sample, bytes);
  await close(initial.store);
  const reopened = await open(root, randomUUID());
  expect(await reopened.store.loadRecovery(row.id)).toMatchObject({
    expiresAt: 129999,
    sealedPin: null,
  });
  expect(await readFile(sample.objectPath)).toEqual(bytes);
});
it("preserves live replacement-character decoding for an already strict integer row", async () => {
  const root = await directory(),
    { store } = await open(root);
  const sample = await installLegacy(store, "equal"),
    row = { ...sample.row };
  row.expiresAt = row.report.records[0]!.expiresAt = 129999;
  const sibling = { ...row, id: randomUUID(), ticket: null, sealedPin: null };
  await store.saveRecovery(sibling);
  const bytes = Buffer.from(JSON.stringify({ formatVersion: 1, value: row }));
  bytes[bytes.indexOf('"Lab"') + 1] = 255;
  await replaceLegacyBytes(sample, bytes);
  expect(await store.loadRecovery(sibling.id)).toEqual(sibling);
  await close(store);
  await expect(open(root, randomUUID())).rejects.toThrow("recovery-blocked");
});
it("still lists the sibling beside the intact historical row", async () => {
  const { store } = await open(await directory());
  const { row } = await installLegacy(store, "equal");
  const sibling = {
    ...row,
    id: randomUUID(),
    expiresAt: null,
    sealedPin: null,
    ticket: null,
    report: { ...row.report, records: [] },
  };
  await store.saveRecovery(sibling);
  expect(await store.loadRecovery(sibling.id)).toEqual(sibling);
});
it("keeps integrity failures blocked while admitting the intact historical document", async () => {
  for (const damage of ["hash", "json", "utf8", "receipt", "length", "intact"]) {
    const root = await directory(),
      initial = await open(root),
      sample = await installLegacy(initial.store, "equal");
    await close(initial.store);
    const head = JSON.parse(sample.head.toString()),
      bytes = Buffer.from(sample.bytes);
    if (damage === "hash") head.sha256 = "a".repeat(64);
    if (damage === "length") head.byteLength--;
    if (damage === "receipt") head.receipt.revision = "r_" + "2".repeat(32);
    if (damage === "json" || damage === "utf8") {
      bytes[damage === "json" ? 0 : bytes.indexOf("Lab")] = damage === "json" ? 0 : 255;
      head.sha256 = digest(bytes);
      await writeFile(sample.objectPath, bytes);
    }
    await writeFile(sample.headPath, JSON.stringify(head));
    if (damage === "intact")
      expect(
        await (await open(root, randomUUID())).store.loadRecovery(sample.row.id),
      ).toMatchObject({ expiresAt: 129999 });
    else await expect(open(root, randomUUID())).rejects.toThrow();
  }
});
