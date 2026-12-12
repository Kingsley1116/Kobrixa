import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { RecordMeta, Receipt, RecordRevision } from "@kobrixa/plugin-protocol";
import type { PublicationTicket, ImportTag } from "./engine-port.js";
import type { NodePersistenceFs } from "./filesystem.js";
import { writeAll, type StorePath, type StoreFd } from "./filesystem.js";
import { persistenceErrorSchema } from "../../../../../../packages/plugin-protocol/src/persistence-validation.js";
import path from "node:path";
const scopedPaths = new WeakMap<NodePersistenceFs, WeakMap<StorePath, string>>();
export function createStorePath(fs: NodePersistenceFs, parts: readonly string[]): StorePath {
  if (parts.some((p) => !p || p === "." || p === ".." || /[\\/:\0]/.test(p)))
    throw new Error("unsafe-path");
  let paths = scopedPaths.get(fs);
  if (!paths) {
    paths = new WeakMap();
    scopedPaths.set(fs, paths);
  }
  const token = Object.freeze({}) as StorePath;
  paths.set(token, path.join(fs.root, ...parts));
  return token;
}
export function storePathName(fs: NodePersistenceFs, p: StorePath): string {
  const name = scopedPaths.get(fs)?.get(p);
  if (!name) throw new Error("unsafe-path");
  return name;
}
const h = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const r = z.string().regex(/^r_[0-9a-f]{32}$/),
  hash = z.string().regex(/^[0-9a-f]{64}$/);
const n = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  v = n.min(1).max(2147483647);
const key = z
  .string()
  .min(1)
  .refine((s) => Buffer.byteLength(s) <= 128 && !s.includes("\0"));
const record = z.strictObject({
  id: h,
  revision: r,
  kind: z.string().regex(/^[a-z][a-z0-9.-]{0,63}$/),
  schemaVersion: v,
  label: z.string().refine(
    (s) =>
      // eslint-disable-next-line no-control-regex -- Persisted labels must reject the full C0 control range and DEL.
      [...s].length <= 160 && Buffer.byteLength(s) <= 640 && !/[\u0000-\u001f\u007f]/.test(s),
  ),
  mediaType: z.enum(["application/json", "text/plain", "text/csv", "application/octet-stream"]),
  byteLength: n.max(8388608),
  sha256: hash,
  createdAt: n,
  updatedAt: n,
  checkpoint: z.enum(["none", "open", "final"]),
  interrupted: z.boolean(),
});
const metadata = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("settings"), schemaVersion: v, validationDigest: hash }),
  z.strictObject({ kind: z.literal("record"), record, deleted: z.boolean() }),
  z.strictObject({ kind: z.enum(["import", "recovery"]), key }),
]);
const target = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("settings"), expectedRevision: r.nullable() }),
  z.strictObject({ kind: z.literal("record"), id: h, expectedRevision: r.nullable() }),
  z.strictObject({ kind: z.enum(["import", "recovery"]), key }),
]);
export const importTagSchema = z
  .strictObject({ importId: key, itemKey: key, sourceSha256: hash })
  .refine((t) => Buffer.byteLength(JSON.stringify(t)) <= 256);
export const persistenceOwnerSchema = z.strictObject({
  sourceKey: z.string().min(1).max(160),
  pluginId: z.string().min(1),
  generation: n,
  hostEpoch: h,
  processEpoch: h,
});
export const publicationTicketSchema = z.strictObject({
  id: h,
  owner: persistenceOwnerSchema,
  deadlineMonotonicMs: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
  metadata,
  target,
});
export const legacyPreferencesEvidenceRefSchema = z.strictObject({ nonce: h, digest: hash });
export function sameImportValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => sameImportValue(value, b[index]))
    );
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys)
    if (
      !Object.prototype.hasOwnProperty.call(b, key) ||
      !sameImportValue(Reflect.get(a, key), Reflect.get(b, key))
    )
      return false;
  return true;
}
export function sameImportAttempt(
  original: PublicationTicket,
  attempt: PublicationTicket,
): boolean {
  return (
    sameImportValue(original.metadata, attempt.metadata) &&
    sameImportValue(original.target, attempt.target) &&
    original.owner.sourceKey === attempt.owner.sourceKey &&
    original.owner.pluginId === attempt.owner.pluginId
  );
}
const originalBase64 = z
  .string()
  .max(87384)
  .refine((value) => {
    const bytes = Buffer.from(value, "base64");
    return bytes.length <= 65536 && bytes.toString("base64") === value;
  });
export const devicePreferencesEvidenceSchema = z
  .strictObject({
    formatVersion: z.literal(1),
    defaultedKeys: z
      .array(
        z
          .string()
          .regex(/^[a-zA-Z][a-zA-Z0-9]*$/)
          .max(64),
      )
      .max(9)
      .refine((keys) => keys.every((key, i) => i === 0 || keys[i - 1]! < key)),
    device: z.union([
      z.strictObject({ state: z.literal("absent") }),
      z.strictObject({ state: z.literal("present"), base64: originalBase64, sha256: hash }),
    ]),
    renderer: z.strictObject({ nonce: h, digest: hash, base64: originalBase64 }),
  })
  .refine((e) => {
    if (
      e.device.state === "present" &&
      createHash("sha256").update(Buffer.from(e.device.base64, "base64")).digest("hex") !==
        e.device.sha256
    )
      return false;
    if (
      createHash("sha256").update(Buffer.from(e.renderer.base64, "base64")).digest("hex") !==
      e.renderer.digest
    )
      return false;
    try {
      return (
        JSON.parse(Buffer.from(e.renderer.base64, "base64").toString("utf8")).nonce ===
        e.renderer.nonce
      );
    } catch {
      return false;
    }
  });
/** Canonical property order is shared by the worker and durable plan verifier. */
export function devicePreferencesEvidenceBytes(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(devicePreferencesEvidenceSchema.parse(value)));
}
export const importPlanSchema = z
  .strictObject({
    formatVersion: z.literal(1),
    id: key,
    descriptorId: key,
    mappingVersion: v,
    targetSourceKey: z.string().min(1).max(160),
    preferencesEvidence: legacyPreferencesEvidenceRefSchema.nullable(),
    devicePreferencesEvidence: devicePreferencesEvidenceSchema.exactOptional(),
    items: z
      .array(
        z.strictObject({
          key,
          sourceFormat: v,
          sourceSha256: hash,
          mappedSha256: hash,
          byteLength: n.max(8388608),
          ticket: publicationTicketSchema,
          tag: importTagSchema,
        }),
      )
      .max(512),
  })
  .superRefine((plan, ctx) => {
    const combined = plan.devicePreferencesEvidence;
    if (
      combined &&
      (plan.descriptorId !== "kobrixa.device-preferences" ||
        plan.targetSourceKey !== "builtin:kobrixa.device-ev3" ||
        plan.mappingVersion !== 1 ||
        plan.items.length !== 1 ||
        plan.items[0]?.key !== "preferences" ||
        plan.items[0]?.sourceFormat !== 1 ||
        plan.items[0]?.ticket.target.kind !== "settings" ||
        plan.items[0]?.ticket.target.expectedRevision !== null ||
        !sameImportValue(plan.preferencesEvidence, {
          nonce: combined.renderer.nonce,
          digest: combined.renderer.digest,
        }) ||
        plan.items[0]?.sourceSha256 !==
          createHash("sha256").update(devicePreferencesEvidenceBytes(combined)).digest("hex"))
    )
      ctx.addIssue({ code: "custom", message: "combined-evidence-binding" });
    if (plan.descriptorId === "kobrixa.device-preferences" && !combined)
      ctx.addIssue({ code: "custom", message: "missing-combined-evidence" });
    const expectedId =
      "import/" +
      createHash("sha256")
        .update(JSON.stringify([plan.descriptorId, plan.targetSourceKey]), "utf8")
        .digest("hex");
    const ids = plan.items.flatMap((item) =>
      item.ticket.target.kind === "record" ? [item.ticket.target.id] : ["settings"],
    );
    if (
      plan.id !== expectedId ||
      new Set(ids).size !== ids.length ||
      new Set(plan.items.map((i) => i.key)).size !== plan.items.length ||
      new Set(plan.items.map((i) => i.ticket.id)).size !== plan.items.length ||
      Buffer.byteLength(JSON.stringify(plan)) > 2097152 ||
      plan.items.some(
        (i) =>
          i.tag.importId !== plan.id ||
          i.tag.itemKey !== i.key ||
          i.sourceSha256 !== i.tag.sourceSha256 ||
          i.ticket.owner.sourceKey !== plan.targetSourceKey ||
          i.ticket.metadata.kind !== i.ticket.target.kind ||
          (i.ticket.metadata.kind !== "settings" && i.ticket.metadata.kind !== "record") ||
          (i.ticket.metadata.kind === "record" &&
            (i.ticket.metadata.deleted ||
              i.ticket.target.kind !== "record" ||
              i.ticket.metadata.record.id !== i.ticket.target.id ||
              i.ticket.metadata.record.byteLength !== i.byteLength ||
              i.ticket.metadata.record.sha256 !== i.mappedSha256)),
      )
    )
      ctx.addIssue({ code: "custom", message: "input-changed" });
  });
const receipt = z.strictObject({
  revision: r,
  commitId: h,
  durability: z.enum(["file-and-directory-sync", "file-sync-only"]),
});
export const importItemEvidenceSchema = z
  .strictObject({
    key,
    state: z.enum(["pending", "committed", "skipped", "unknown"]),
    receipt: receipt.nullable(),
    skipReason: z
      .string()
      .refine((s) => Buffer.byteLength(s) <= 256)
      .nullable(),
    publicationTicket: publicationTicketSchema.nullable(),
  })
  .refine((e) => {
    if (e.state === "committed")
      return (
        e.receipt !== null &&
        e.publicationTicket !== null &&
        e.skipReason === null &&
        e.receipt.commitId === e.publicationTicket.id &&
        (e.publicationTicket.metadata.kind !== "record" ||
          e.receipt.revision === e.publicationTicket.metadata.record.revision)
      );
    if (e.state === "skipped") return !!e.skipReason && e.receipt === null;
    return (
      e.receipt === null &&
      e.skipReason === null &&
      (e.state !== "unknown" || e.publicationTicket !== null)
    );
  });
export const importDocumentSchema = z
  .strictObject({
    formatVersion: z.literal(1),
    plan: importPlanSchema,
    items: z.array(importItemEvidenceSchema).max(512),
    complete: z.boolean(),
  })
  .refine(
    (d) =>
      Buffer.byteLength(JSON.stringify(d)) <= 2097152 &&
      d.items.length === d.plan.items.length &&
      new Set(d.items.map((e) => e.key)).size === d.items.length &&
      d.items.every(
        (e, i) =>
          e.key === d.plan.items[i]?.key &&
          (e.publicationTicket === null ||
            sameImportAttempt(d.plan.items[i]!.ticket, e.publicationTicket)),
      ) &&
      (!d.plan.devicePreferencesEvidence || d.items.every((e) => e.state !== "skipped")) &&
      (!d.complete || d.items.every((e) => e.state === "committed" || e.state === "skipped")),
  );
export const storedRecoverySchema = z.strictObject({
  id: h,
  owner: persistenceOwnerSchema,
  report: z.strictObject({
    state: z.enum(["saved", "retryable", "checkpoint-only", "uncertain"]),
    blocker: z.boolean(),
    recovery: h.exactOptional(),
    retryAction: h.exactOptional(),
    pendingSettings: z.boolean(),
    records: z
      .array(
        z.strictObject({
          id: h,
          committedRevision: r.nullable(),
          final: z.boolean(),
          payload: z.enum(["complete-staging", "checkpoint-only", "none"]),
          expiresAt: n.exactOptional(),
        }),
      )
      .max(2),
    errors: z.array(persistenceErrorSchema).max(16),
  }),
  ticket: publicationTicketSchema.nullable(),
  sealedPin: h.nullable(),
  expiresAt: n.nullable(),
});
export const recoveryEnvelopeSchema = z.strictObject({
  formatVersion: z.literal(1),
  value: storedRecoverySchema,
});

export const recoveryReportByteLimit = 8192;
const recoveryReport = storedRecoverySchema.shape.report;
const historicalTime = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const historicalRecoveryEnvelope = recoveryEnvelopeSchema.extend({
  value: storedRecoverySchema.extend({
    // For sums >= 1, a result below 0.5 requires exact cancellation
    // against a sample >= 0.5 (spacing 2^-53). For sums in (0,1)
    // that sample is < 1: only progress + 30000 can win, and the
    // integer wall cancels 30000. Progress rounded up by at most 2^-39;
    // the later sample is >= progress, with spacing at least 2^-91
    // when the positive remainder is below half a deadline grid step.
    expiresAt: historicalTime.refine(
      (time) =>
        time > 0 &&
        !Number.isInteger(time) &&
        (Number.isInteger(time * 2 ** 53) || (time < 2 ** -39 && Number.isInteger(time * 2 ** 91))),
    ),
    report: recoveryReport.extend({
      records: z
        .array(
          recoveryReport.shape.records.element.extend({
            expiresAt: historicalTime.exactOptional(),
          }),
        )
        .max(2),
    }),
  }),
});

// Only disk readers use this branch. Zod returns independent copies for both parses.
export function decodeRecoveryEnvelope(raw: unknown, bytes: Uint8Array) {
  const strict = recoveryEnvelopeSchema.safeParse(raw);
  if (strict.success) return strict.data;
  const legacy = historicalRecoveryEnvelope.safeParse(raw);
  if (!legacy.success) throw strict.error;

  const value = legacy.data.value;
  const { ticket, report, expiresAt } = value;
  // Undo the old min operations before measuring the admitted report.
  const ceiling = Math.ceil(expiresAt);
  const input = recoveryEnvelopeSchema.safeParse({
    ...legacy.data,
    value: {
      ...value,
      expiresAt: ceiling,
      report: {
        ...report,
        records: report.records.map((r) =>
          r.payload === "complete-staging" && r.expiresAt === expiresAt
            ? { ...r, expiresAt: ceiling }
            : r,
        ),
      },
    },
  });
  if (!input.success) throw strict.error;
  const admittedRow = input.data.value;
  const { recovery = value.id, retryAction, ...beforeStamp } = admittedRow.report;
  const records = admittedRow.report.records.map((r) =>
    r.payload === "complete-staging"
      ? { ...r, expiresAt: Math.min(r.expiresAt ?? Infinity, expiresAt) }
      : r,
  );
  let original: string;
  try {
    original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw strict.error;
  }
  function reproduces(admitted: typeof beforeStamp, producingTicket: typeof ticket) {
    return (
      Buffer.byteLength(JSON.stringify(admitted)) <= recoveryReportByteLimit &&
      JSON.stringify({
        formatVersion: 1,
        value: {
          ...admittedRow,
          expiresAt,
          report: { ...admitted, recovery, ...(retryAction ? { retryAction } : {}), records },
          ticket: producingTicket,
        },
      }) === original
    );
  }

  // host-port supplies the recovery identity before retain measures its argument.
  // retain appends the retry action; an existing retry action keeps its position.
  const hostReport = { ...beforeStamp, recovery };
  if (!reproduces(hostReport, ticket)) {
    // Captured inputs supplied IDs before admission and used a different ticket key order.
    const capturedTicket = ticket && {
      id: ticket.id,
      owner: ticket.owner,
      deadlineMonotonicMs: ticket.deadlineMonotonicMs,
      target: ticket.target,
      metadata:
        ticket.metadata.kind === "record"
          ? {
              kind: ticket.metadata.kind,
              deleted: ticket.metadata.deleted,
              record: ticket.metadata.record,
            }
          : ticket.metadata,
    };
    if (!reproduces(admittedRow.report, capturedTicket)) throw strict.error;
  }
  value.expiresAt = Math.floor(expiresAt);
  for (const item of report.records)
    if (item.payload === "complete-staging" && item.expiresAt === expiresAt)
      item.expiresAt = value.expiresAt;
  return recoveryEnvelopeSchema.parse(legacy.data);
}
export const persistenceScopeSchema = z.union([
  z.strictObject({ kind: z.literal("namespace"), owner: persistenceOwnerSchema }),
  z.strictObject({ kind: z.literal("target"), owner: persistenceOwnerSchema, recordId: h }),
]);
export const persistenceBarrierSchema = z.strictObject({
  id: h,
  scope: persistenceScopeSchema,
  through: n,
  deadlineMonotonicMs: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
});
const diskHeadSchema = z.strictObject({
  formatVersion: z.literal(1),
  metadata,
  target,
  object: z
    .string()
    .regex(/^r_[0-9a-f]{32}\.(?:bin|json)$/)
    .nullable(),
  byteLength: n.max(8388608),
  sha256: hash,
  receipt: z.strictObject({
    revision: r,
    commitId: h,
    durability: z.enum(["file-and-directory-sync", "file-sync-only"]),
  }),
  importTag: importTagSchema.optional(),
});
export type DiskHead = {
  formatVersion: 1;
  metadata: PublicationTicket["metadata"];
  target: PublicationTicket["target"];
  object: string | null;
  byteLength: number;
  sha256: string;
  receipt: Receipt<RecordRevision>;
  importTag?: ImportTag;
};
// Only a well-formed newer version is an upgrade problem. Missing, malformed,
// or invalid version fields are damaged envelopes, never an empty/new store.
export function assertDiskFormat(value: unknown): void {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("formatVersion" in value)
  )
    throw new Error("corrupt");
  const version = value.formatVersion;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1)
    throw new Error("corrupt");
  if (version > 1) throw new Error("unsupported-format");
}
export function parseHead(bytes: Uint8Array): DiskHead {
  if (bytes.length > 8192) throw new Error("corrupt");
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("corrupt");
  }
  assertDiskFormat(raw);
  const parsed = diskHeadSchema.safeParse(raw);
  if (!parsed.success) throw new Error("corrupt");
  const head = parsed.data as DiskHead;
  if (
    (head.metadata.kind === "record" &&
      head.metadata.deleted &&
      (head.object !== null || head.byteLength !== 0)) ||
    head.metadata.kind !== head.target.kind ||
    (head.metadata.kind === "record" &&
      (head.target.kind !== "record" ||
        head.metadata.record.id !== head.target.id ||
        head.metadata.record.revision !== head.receipt.revision ||
        (!head.metadata.deleted &&
          (head.metadata.record.sha256 !== head.sha256 ||
            head.metadata.record.byteLength !== head.byteLength)))) ||
    (head.object !== null && !head.object.startsWith(head.receipt.revision + "."))
  )
    throw new Error("corrupt");
  return head;
}
export type Location = {
  directory: StorePath;
  head: StorePath;
  previous: StorePath;
  objects: StorePath;
  parts: string[];
  name: string;
};
const verifyScratch = new WeakMap<NodePersistenceFs, Uint8Array>();
export class Namespace {
  readonly hash: string;
  private constructor(
    readonly fs: NodePersistenceFs,
    readonly sourceKey: string,
    private readonly onCloseFailure?: ((fd: StoreFd) => void) | null,
    private readonly checkRead?: () => void,
  ) {
    this.hash = createHash("sha256").update(sourceKey).digest("hex");
  }
  observation(check: () => void) {
    return new Namespace(this.fs, this.sourceKey, null, check);
  }
  path(...parts: string[]): StorePath {
    this.checkRead?.();
    return this.fs.ownedPath(this.fs.path("namespaces", this.hash, ...parts), this.onCloseFailure);
  }
  static async open(
    fs: NodePersistenceFs,
    sourceKey: string,
    onCloseFailure?: (fd: StoreFd) => void,
  ): Promise<Namespace> {
    if (!sourceKey || sourceKey.length > 160 || sourceKey.includes("\0"))
      throw new Error("identity-mismatch");
    const ns = new Namespace(fs, sourceKey, onCloseFailure),
      identity = ns.path("identity.json");
    const exists = await fs.exists(ns.path());
    if (!exists) {
      await fs.mkdir(ns.path());
      await ns.writeNew(identity, { formatVersion: 1, sourceKey });
      await fs.syncDirectory(ns.path());
    } else if (!(await fs.exists(identity))) throw new Error("identity-mismatch");
    const data = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(await fs.bytes(identity, 4096)),
    ) as { formatVersion?: unknown; sourceKey?: unknown };
    assertDiskFormat(data);
    if (
      data.sourceKey !== sourceKey ||
      Object.keys(data).sort().join(",") !== "formatVersion,sourceKey"
    )
      throw new Error("identity-mismatch");
    for (const name of ["settings", "records", "staging", "imports", "recovery", "quarantine"])
      await fs.mkdir(ns.path(name));
    return ns;
  }
  async writeNew(p: StorePath, value: unknown): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(value));
    const fd = await this.fs.openOwned(p, "create-exclusive");
    try {
      await writeAll(this.fs, fd, 0, bytes);
      await this.fs.sync(fd);
    } finally {
      await this.fs.closeOwned(fd);
    }
  }
  async location(t: PublicationTicket["target"], create = false): Promise<Location> {
    let parts: string[], name: string;
    if (t.kind === "settings") {
      parts = ["settings"];
      name = "head.json";
    } else if (t.kind === "record") {
      h.parse(t.id);
      parts = ["records", t.id];
      name = "head.json";
    } else {
      key.parse(t.key);
      parts = [t.kind === "import" ? "imports" : "recovery"];
      name = createHash("sha256").update(t.key).digest("hex") + ".json";
    }
    if (create) {
      await this.fs.mkdir(this.path(...parts));
      await this.fs.mkdir(this.path(...parts, "objects"));
    }
    return {
      directory: this.path(...parts),
      head: this.path(...parts, name),
      previous: this.path(...parts, name === "head.json" ? "head.previous" : name + ".previous"),
      objects: this.path(...parts, "objects"),
      parts,
      name,
    };
  }
  object(location: Location, head: DiskHead): StorePath {
    if (!head.object) throw new Error("not-found");
    return this.path(...location.parts, "objects", head.object);
  }
  async head(location: Location): Promise<DiskHead | null> {
    return (await this.fs.exists(location.head))
      ? parseHead(await this.fs.bytes(location.head, 8192))
      : null;
  }
  async verify(location: Location, head: DiskHead): Promise<void> {
    if (head.object === null) {
      if (head.metadata.kind !== "record" || !head.metadata.deleted) throw new Error("corrupt");
      return;
    }
    await this.verifyObject(this.object(location, head), head);
  }
  async verifyObject(path: StorePath, head: DiskHead): Promise<void> {
    const fd = await this.fs.openOwned(path, "read");
    try {
      await this.verifyFd(fd, head);
    } finally {
      await this.fs.closeOwned(fd);
    }
  }
  async verifyFd(fd: StoreFd, head: DiskHead) {
    if ((await this.fs.fileStat(fd)).size !== BigInt(head.byteLength)) throw new Error("corrupt");
    const digest = createHash("sha256");
    // Concurrent hashes never share a live buffer. Keep at most one idle chunk per filesystem.
    const scratch = verifyScratch.get(this.fs) ?? new Uint8Array(262144);
    verifyScratch.delete(this.fs);
    try {
      let offset = 0;
      while (offset < head.byteLength) {
        this.checkRead?.();
        const bytes = await this.fs.readInto(
          fd,
          offset,
          scratch.subarray(0, Math.min(scratch.length, head.byteLength - offset)),
        );
        if (!bytes.length) throw new Error("corrupt");
        this.checkRead?.();
        digest.update(bytes);
        offset += bytes.length;
      }
      if (
        digest.digest("hex") !== head.sha256 ||
        (await this.fs.fileStat(fd)).size !== BigInt(head.byteLength)
      )
        throw new Error("corrupt");
    } finally {
      verifyScratch.set(this.fs, scratch);
    }
  }
  async locations(): Promise<Location[]> {
    const result: Location[] = [await this.location({ kind: "settings", expectedRevision: null })];
    for (const entry of await this.fs.entries(this.path("records"), 4096)) {
      if (!entry.directory || !h.safeParse(entry.name).success) throw new Error("corrupt");
      result.push(await this.location({ kind: "record", id: entry.name, expectedRevision: null }));
    }
    for (const kind of ["import", "recovery"] as const) {
      for (const entry of await this.fs.entries(
        this.path(kind === "import" ? "imports" : "recovery"),
        4096,
      )) {
        if (!entry.directory && entry.name.endsWith(".json")) {
          const head = parseHead(
            await this.fs.bytes(
              this.path(kind === "import" ? "imports" : "recovery", entry.name),
              8192,
            ),
          );
          if (head.target.kind !== kind || !("key" in head.target)) throw new Error("corrupt");
          const loc = await this.location(head.target);
          if (loc.name !== entry.name) throw new Error("identity-mismatch");
          result.push(loc);
        }
      }
    }
    return result;
  }
  async inventory(): Promise<Array<{ path: StorePath; relative: string; bytes: number }>> {
    const result: Array<{ path: StorePath; relative: string; bytes: number }> = [];
    let count = 0;
    const walk = async (parts: string[], depth: number): Promise<void> => {
      if (depth > 6) throw new Error("scan-limit");
      for (const entry of await this.fs.entries(this.path(...parts), 4096 - count)) {
        if (++count > 4096) throw new Error("scan-limit");
        const next = [...parts, entry.name];
        if (entry.directory) await walk(next, depth + 1);
        else
          result.push({ path: this.path(...next), relative: next.join("/"), bytes: entry.bytes });
      }
    };
    await walk([], 0);
    return result;
  }
  async quarantine(p: StorePath): Promise<void> {
    await this.fs.atomicReplace(p, this.path("quarantine", randomUUID() + ".evidence"));
    await this.fs.syncDirectory(this.path("quarantine"));
  }
}
export const liveRecord = (head: DiskHead | null): RecordMeta | null =>
  head?.metadata.kind === "record" && !head.metadata.deleted ? head.metadata.record : null;
