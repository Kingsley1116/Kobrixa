import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import {
  PREFERENCE_CUTS,
  preferencePhases,
  armPreferenceCut,
  assertPreferenceTransition,
  assertCaptureIpc,
  assertPreferenceSequence,
  assertPreferenceStorage,
  nonceDocument,
} from "./import-preferences.ts";
import { preferenceCapture, ORIGINAL_PREFERENCE } from "./import-preferences-renderer.ts";
import {
  snapshotDigest,
  snapshotBytes,
} from "../../apps/desktop/src/main/plugins/persistence/import-sources.ts";
function documents() {
  const owner = {
    sourceKey: "builtin:test.preferences",
    pluginId: "test.preferences",
    hostEpoch: randomUUID(),
    processEpoch: randomUUID(),
    generation: 1,
  };
  const nonce = randomUUID(),
    scope = { hostEpoch: owner.hostEpoch, workbenchInstance: randomUUID() };
  const ticket = () => ({
    id: randomUUID(),
    owner,
    deadlineMonotonicMs: 10000,
    target: { kind: "import", key: "nonce/" + nonce },
    metadata: { kind: "import", key: "nonce/" + nonce },
  });
  const originalTicket = ticket();
  const issued = {
    formatVersion: 1,
    kind: "nonce",
    descriptorId: "test.synthetic-preferences",
    sourceKey: owner.sourceKey,
    nonce,
    scope,
    allowlist: ["test.preference"],
    state: "issued",
    raw: null,
    digest: null,
    originalTicket,
    ticket: originalTicket,
  };
  const snapshot = {
    nonce,
    scope,
    entries: [{ key: "test.preference", raw: ORIGINAL_PREFERENCE }],
  };
  const raw = {
    ...issued,
    raw: snapshot,
    digest: snapshotDigest(snapshot, issued.allowlist),
    ticket: ticket(),
  };
  const consumed = { ...raw, state: "consumed", ticket: ticket() };
  return { owner, issued, raw, consumed };
}
function backendFixture() {
  const buffers = new Map(),
    calls = [];
  let durable = null;
  const outcome = {
    disposition: "committed",
    receipt: {
      commitId: randomUUID(),
      revision: "r_" + randomUUID().replaceAll("-", ""),
      durability: "file-and-directory-sync",
    },
  };
  const backend = {
    engine: {
      async append(ticket, offset, bytes) {
        const old = buffers.get(ticket.id) ?? Buffer.alloc(0);
        assert.equal(offset, old.length);
        buffers.set(ticket.id, Buffer.concat([old, bytes]));
        return offset + bytes.length;
      },
      async publish(ticket) {
        calls.push(ticket.id);
        durable = JSON.parse(buffers.get(ticket.id).toString());
        return { ...structuredClone(outcome), completedMonotonicMs: 20 };
      },
    },
    imports: {
      async reconcile() {
        return structuredClone(outcome);
      },
    },
    evidence: {
      async auxiliary() {
        return durable ? Buffer.from(JSON.stringify(durable)) : null;
      },
    },
  };
  return {
    backend,
    calls,
    outcome,
    durable: () => durable,
    async write(d) {
      const bytes = Buffer.from(JSON.stringify(d));
      const middle = Math.floor(bytes.length / 2);
      await backend.engine.append(d.ticket, 0, bytes.subarray(0, middle));
      await backend.engine.append(d.ticket, middle, bytes.subarray(middle));
      return backend.engine.publish(d.ticket);
    },
  };
}
function checkPublicationMutations(observation, transition, verify) {
  const invalidStamp = /Invalid preference completion stamp/;
  const mutations = [
    [
      (e) => {
        delete e.outcome.completedMonotonicMs;
      },
      invalidStamp,
    ],
    ...[-1, NaN, Infinity, null].map((value) => [
      (e) => {
        e.outcome.completedMonotonicMs = value;
      },
      invalidStamp,
    ]),
    [
      (e) => {
        e.reconciled.completedMonotonicMs = 20;
      },
      /Stamped disk preference reconciliation/,
    ],
    [
      (e) => {
        e.reconciled.receipt = { ...e.reconciled.receipt, commitId: randomUUID() };
      },
      /Preference reconciliation differs from disk receipt/,
    ],
    [
      (e) => {
        delete e.published;
      },
      /Missing raw preference publish reply/,
    ],
    [
      (e) => {
        e.published.completedMonotonicMs++;
      },
      /Preference publish differs from outcome/,
    ],
    [
      (e) => {
        e.outcome.extra = true;
      },
      /Unexpected stamped preference outcome/,
    ],
  ];
  for (const [mutate, error] of mutations) {
    const bad = structuredClone(observation);
    const e = transition(bad);
    // Alter one evidence field independently even when the producer returned the same object.
    e.published = structuredClone(e.published);
    mutate(e);
    assert.throws(() => verify(bad), error);
  }
}
for (const cut of PREFERENCE_CUTS)
  test(`actual forwarding ${cut}: challenge excluded, exact durable transition`, async () => {
    const d = documents(),
      f = backendFixture();
    let observed;
    const stop = armPreferenceCut({
      backend: f.backend,
      cut,
      pause: async (e) => {
        observed = e;
        throw Error("external kill wait");
      },
    });
    await f.write(d.issued);
    assert.equal(observed, undefined);
    if (cut.endsWith("consumption")) await f.write(d.raw);
    const target = cut.endsWith("raw") ? d.raw : d.consumed;
    await assert.rejects(() => f.write(target), /external kill wait/);
    assertPreferenceTransition(observed);
    assert.equal(f.calls.includes(target.ticket.id), cut.startsWith("after"));
    assert.deepEqual(
      f.durable(),
      cut.startsWith("after") ? target : cut.endsWith("raw") ? d.issued : d.raw,
    );
    for (const mutate of [
      (e) => (e.document.raw.entries[0].raw = "changed"),
      (e) => (e.document.originalTicket.id = randomUUID()),
      (e) => (e.readback = null),
      (e) => (e.outcome = { disposition: "unknown" }),
    ]) {
      const bad = structuredClone(observed);
      mutate(bad);
      assert.throws(() => assertPreferenceTransition(bad));
    }
    if (cut.startsWith("after"))
      checkPublicationMutations(observed, (e) => e, assertPreferenceTransition);
    stop();
  });
for (const stamped of [false, true])
  test(`after unknown publish accepts exact ${stamped ? "live" : "disk"} fallback`, async () => {
    const d = documents(),
      f = backendFixture();
    await f.write(d.issued);
    const publish = f.backend.engine.publish;
    f.backend.engine.publish = async (ticket) => {
      await publish(ticket);
      return { disposition: "unknown" };
    };
    let reconciles = 0;
    f.backend.imports.reconcile = async () =>
      ++reconciles === 1 && stamped
        ? { ...f.outcome, completedMonotonicMs: 30 }
        : structuredClone(f.outcome);
    let observed;
    armPreferenceCut({
      backend: f.backend,
      cut: "after-raw",
      pause: async (e) => {
        observed = e;
        throw Error("captured fallback");
      },
    });
    await assert.rejects(() => f.write(d.raw), /captured fallback/);
    assert.equal(reconciles, 2);
    assert.deepEqual(observed.published, { disposition: "unknown" });
    assert.deepEqual(
      observed.outcome,
      stamped ? { ...f.outcome, completedMonotonicMs: 30 } : f.outcome,
    );
    assert.throws(
      () =>
        assertPreferenceTransition({ ...observed, published: { ...observed.published, extra: 1 } }),
      /Unexpected raw preference publish reply/,
    );
    assert.throws(
      () => assertPreferenceTransition({ ...observed, outcome: { ...observed.outcome, extra: 1 } }),
      stamped ? /Unexpected stamped preference outcome/ : /Unexpected disk preference outcome/,
    );
    for (const value of [-1, NaN, Infinity, null, "1"])
      assert.throws(
        () =>
          assertPreferenceTransition({
            ...observed,
            outcome: { ...observed.outcome, completedMonotonicMs: value },
          }),
        /Invalid preference completion stamp/,
      );
  });
test("after publication unknown cannot become a claimed commit", async () => {
  const d = documents(),
    f = backendFixture();
  await f.write(d.issued);
  f.backend.engine.publish = async () => ({ disposition: "unknown" });
  f.backend.imports.reconcile = async () => ({ disposition: "unknown" });
  armPreferenceCut({
    backend: f.backend,
    cut: "after-raw",
    pause: async () => {
      throw Error("must not pause");
    },
  });
  await assert.rejects(() => f.write(d.raw), /committed/);
});
test("append buffering rejects gaps and bounded auxiliary overflow", async () => {
  const d = documents(),
    f = backendFixture();
  armPreferenceCut({
    backend: f.backend,
    cut: "before-raw",
    pause: async () => {
      throw Error("pause");
    },
  });
  await assert.rejects(() => f.backend.engine.append(d.raw.ticket, 1, Buffer.from("x")));
  await assert.rejects(() => f.backend.engine.append(d.raw.ticket, 0, Buffer.alloc(2097153)));
});
test("before-raw has pending+fresh capture before three headless reopens", () => {
  assert.deepEqual(preferencePhases("before-raw"), [
    "kill",
    "pending",
    "capture",
    "reopen1",
    "reopen2",
    "reopen3",
    "deleted",
  ]);
  assert.equal(preferencePhases("after-raw").length, 5);
  assert.throws(() => preferencePhases("all"));
  assert.throws(() => assertPreferenceSequence([]));
});
function captureFixture(overrides = {}) {
  const { raw } = documents();
  let reads = 0,
    submits = [];
  let rawValue = ORIGINAL_PREFERENCE;
  const api = {
    async challenge() {
      return {
        nonce: raw.nonce,
        scope: raw.scope,
        descriptorId: raw.descriptorId,
        keys: raw.allowlist,
      };
    },
    async submit(s) {
      submits.push(structuredClone(s));
      return { state: "accepted" };
    },
    ...overrides,
  };
  const storage = {
    getItem() {
      reads++;
      return rawValue;
    },
    setItem(k, v) {
      assert.equal(k, "test.preference");
      rawValue = v;
    },
  };
  return {
    raw,
    api,
    storage,
    submits,
    reads: () => reads,
    set: (v) => {
      rawValue = v;
    },
  };
}
test("renderer validates allowlist before reading storage", async () => {
  const f = captureFixture({
    async challenge() {
      return { keys: ["other"], descriptorId: "test.synthetic-preferences" };
    },
  });
  await assert.rejects(() => preferenceCapture(f.api, f.storage).capture(), /allowlist/);
  assert.equal(f.reads(), 0);
});
test("storage exceptions never submit fabricated empty bytes", async () => {
  const f = captureFixture();
  f.storage.getItem = () => {
    throw Error("storage unavailable");
  };
  await assert.rejects(() => preferenceCapture(f.api, f.storage).capture(), /storage unavailable/);
  assert.equal(f.submits.length, 0);
});
test("coalesced capture retains original snapshot after pending retry", async () => {
  const f = captureFixture();
  let release;
  f.api.submit = async (s) => {
    f.submits.push(structuredClone(s));
    if (f.submits.length === 1) await new Promise((r) => (release = r));
    return { state: "pending" };
  };
  const c = preferenceCapture(f.api, f.storage),
    a = c.capture(),
    b = c.capture();
  assert.equal(a, b);
  await new Promise((r) => setImmediate(r));
  release();
  await a;
  f.set("changed after capture");
  await c.capture();
  assert.equal(f.submits.length, 2);
  assert.deepEqual(f.submits[0], f.submits[1]);
});
test("fresh document rejects actual old snapshot before issuing new challenge", async () => {
  const f = captureFixture(),
    old = documents().raw.raw,
    calls = [];
  const issue = f.api.challenge;
  f.api.challenge = async () => {
    calls.push("challenge");
    return issue();
  };
  f.api.submit = async (s) => {
    calls.push(s.nonce === old.nonce ? "old" : "new");
    if (s.nonce === old.nonce) throw Error("stale");
    return { state: "accepted" };
  };
  await preferenceCapture(f.api, f.storage).capture(old);
  assert.deepEqual(calls, ["old", "challenge", "new"]);
  f.api.submit = async () => ({ state: "accepted" });
  await assert.rejects(
    () => preferenceCapture(f.api, f.storage).capture(old),
    /unexpectedly accepted/,
  );
});
test("retired renderer suppresses late challenge and preserves existing seed", async () => {
  const f = captureFixture();
  let release;
  f.api.challenge = () => new Promise((r) => (release = r));
  const c = preferenceCapture(f.api, f.storage),
    p = c.capture();
  c.dispose();
  release({});
  await assert.rejects(() => p, /retired/);
  assert.equal(f.submits.length, 0);
  const other = captureFixture();
  other.set("changed");
  assert.throws(() => preferenceCapture(other.api, other.storage).seed(), /changed/);
});
function ipc(d, stale = false) {
  const rows = [],
    scope = d.scope,
    common = { scope, senderId: 10, frame: "11:12" };
  if (stale) {
    const old = documents().raw.raw;
    rows.push(
      {
        ...common,
        requestId: "old",
        channel: "persistence:legacy-preferences-submit",
        args: [old],
        stage: "request",
        at: 1,
      },
      {
        ...common,
        requestId: "old",
        channel: "persistence:legacy-preferences-submit",
        stage: "error",
        error: "Error: stale",
        at: 2,
      },
    );
  }
  rows.push(
    {
      ...common,
      requestId: "issue",
      channel: "persistence:legacy-preferences-challenge",
      args: [d.descriptorId],
      stage: "request",
      at: 3,
    },
    {
      ...common,
      requestId: "issue",
      channel: "persistence:legacy-preferences-challenge",
      stage: "reply",
      at: 4,
      result: { descriptorId: d.descriptorId, keys: d.allowlist, nonce: d.nonce, scope: d.scope },
    },
    {
      ...common,
      requestId: "submit",
      channel: "persistence:legacy-preferences-submit",
      args: [d.raw],
      stage: "request",
      at: 5,
    },
  );
  return rows;
}
test("IPC proof requires correlated real challenge and stale rejection, not renderer Boolean", () => {
  const d = documents().raw,
    rows = ipc(d, true);
  assertCaptureIpc(rows, d, true);
  for (const mutate of [
    (r) => r.splice(1, 1),
    (r) => (r.at(-1).args[0].entries[0].raw = "fake"),
    (r) => (r.at(-1).scope.workbenchInstance = randomUUID()),
    (r) => (r.at(-2).requestId = "foreign"),
  ]) {
    const bad = structuredClone(rows);
    mutate(bad);
    assert.throws(() => assertCaptureIpc(bad, d, true));
  }
});
function storageProof() {
  const d = documents().consumed,
    bytes = snapshotBytes(d.raw, d.allowlist),
    owner = d.ticket.owner;
  const record = {
    id: randomUUID(),
    revision: "r_" + randomUUID().replaceAll("-", ""),
    kind: "test.preferences",
    schemaVersion: 1,
    label: "fixture",
    mediaType: "application/json",
    byteLength: bytes.length,
    sha256: d.digest,
  };
  const wire = [];
  let sequence = 0;
  function rpc(method, params, value, chunk) {
    const id = randomUUID();
    wire.push({
      owner,
      direction: "plugin",
      sequence: ++sequence,
      message: { id, method, params },
    });
    wire.push({
      owner,
      direction: "host",
      sequence: ++sequence,
      requestId: id,
      method,
      params,
      message: { id, result: { ok: true, value } },
      ...(chunk ? { chunk } : {}),
    });
  }
  rpc("storage/list", { kind: "test.preferences", limit: 64 }, { entries: [record] });
  rpc(
    "storage/openRead",
    { id: record.id, expectedRevision: record.revision, schemaVersion: 1 },
    { record, read: "pin" },
  );
  for (let offset = 0; offset < bytes.length;) {
    const n = Math.min(17, bytes.length - offset),
      eof = offset + n === bytes.length;
    rpc(
      "storage/readChunk",
      { read: "pin", offset, maxBytes: 17 },
      { offset, nextOffset: offset + n, eof },
      {
        recordId: record.id,
        offset,
        bytes: n,
        sha256: createHash("sha256")
          .update(bytes.subarray(offset, offset + n))
          .digest("hex"),
        eof,
        ...(eof ? { recordSha256: d.digest } : {}),
      },
    );
    offset += n;
  }
  rpc("storage/closeRead", { read: "pin" }, {});
  return {
    d,
    o: {
      pid: 100,
      hostEpoch: owner.hostEpoch,
      processes: [{ kind: "boot", pid: 101, owner }],
      wire,
    },
    journal: {
      plan: { items: [{ ticket: { target: { id: record.id } } }] },
      items: [
        { publicationTicket: { metadata: { record } }, receipt: { revision: record.revision } },
      ],
    },
  };
}
test("preference public proof validates actual short chunks against exact snapshot bytes", () => {
  const f = storageProof();
  assertPreferenceStorage(f.o, f.d, f.journal);
  for (const mutate of [
    (o) => (o.wire.find((r) => r.chunk).chunk.sha256 = "0".repeat(64)),
    (o) => o.wire.find((r) => r.chunk).params.offset++,
    (o) => (o.wire.find((r) => r.method === "storage/list").message.result.ok = false),
    (o) => (o.wire.find((r) => r.method === "storage/openRead").params.expectedRevision = "wrong"),
    (o) => (o.wire.find((r) => r.chunk).owner.hostEpoch = randomUUID()),
  ]) {
    const bad = structuredClone(f.o);
    mutate(bad);
    assert.throws(() => assertPreferenceStorage(bad, f.d, f.journal));
  }
});
test("existing production document validator retains 64KiB and exact digest contract", () => {
  const d = documents().raw;
  nonceDocument(d);
  d.raw.entries[0].raw = "x".repeat(65536);
  assert.throws(() => nonceDocument(d));
});
test("explicit selectors and full foundation guard retain partial status", async () => {
  const { selectImportTrials } = await import("./plugin-persistence-run.mjs");
  const { verifyFoundationReports, verifyRunReceipt } =
    await import("./plugin-persistence-harness.mjs");
  assert.deepEqual(selectImportTrials("preferences-four"), [...PREFERENCE_CUTS]);
  for (const cut of PREFERENCE_CUTS) assert.deepEqual(selectImportTrials(cut), [cut]);
  assert.equal(selectImportTrials("publication-six").length, 6);
  assert.equal(selectImportTrials("semantic-eight").length, 8);
  const receipt = { case: "import-restart", evidence: { importPreferences: {} } };
  assert.throws(() => verifyRunReceipt(receipt));
  assert.throws(() => verifyFoundationReports([receipt], ["import-restart"]), /partial/);
});

function fileEvidence(hostEpoch, phase = "reopen1") {
  const owner = {
    sourceKey: "builtin:test.synthetic",
    pluginId: "test.synthetic",
    hostEpoch,
    processEpoch: randomUUID(),
    generation: 1,
  };
  const block = Buffer.alloc(262144, 65),
    chunkHash = createHash("sha256").update(block).digest("hex");
  const hash = createHash("sha256");
  for (let i = 0; i < 32; i++) hash.update(block);
  const sha256 = hash.digest("hex");
  const originals = Array.from({ length: 50 }, (_, i) => ({
    name: `${i}.json`,
    bytes: 8388608,
    sha256,
    chunks: Array.from({ length: 32 }, (_, j) => ({
      offset: j * 262144,
      bytes: 262144,
      sha256: chunkHash,
    })),
  }));
  const records = Array.from({ length: phase === "deleted" ? 49 : 50 }, (_, i) => ({
    id: `file-${i}`,
    revision: "r_file",
    byteLength: 8388608,
    sha256,
  }));
  const wire = [];
  let sequence = 0;
  function rpc(method, params, value, chunk) {
    const id = randomUUID();
    wire.push({
      owner,
      direction: "plugin",
      sequence: ++sequence,
      message: { id, method, params },
    });
    wire.push({
      owner,
      direction: "host",
      sequence: ++sequence,
      requestId: id,
      method,
      params,
      message: { id, result: { ok: true, value } },
      ...(chunk ? { chunk } : {}),
    });
  }
  rpc("storage/list", { kind: "test.synthetic", limit: 64 }, { entries: records });
  for (const record of records) {
    const read = "read-" + record.id;
    rpc("storage/openRead", { id: record.id, expectedRevision: record.revision }, { record, read });
    for (let i = 0; i < 32; i++) {
      const offset = i * 262144,
        eof = i === 31;
      rpc(
        "storage/readChunk",
        { read, offset, maxBytes: 262144 },
        { offset, nextOffset: offset + 262144, eof },
        {
          recordId: record.id,
          offset,
          bytes: 262144,
          sha256: chunkHash,
          eof,
          ...(eof ? { recordSha256: sha256 } : {}),
        },
      );
    }
    rpc("storage/closeRead", { read }, {});
  }
  return { originals, wire, processes: [{ kind: "boot", pid: 101, owner }] };
}
async function phaseEvidence(cut, phase = "reopen1") {
  const f = storageProof(),
    old = documents();
  const beforeRaw = cut === "before-raw";
  const source = beforeRaw
    ? old
    : {
        issued: { ...f.d, state: "issued", raw: null, digest: null, ticket: f.d.originalTicket },
        raw: { ...f.d, state: "issued", ticket: { ...f.d.ticket, id: randomUUID() } },
        consumed: f.d,
      };
  const document = cut.endsWith("raw") ? source.raw : source.consumed;
  const previous = cut.endsWith("raw") ? source.issued : source.raw;
  const after = cut.startsWith("after");
  const reconciled = after
    ? { disposition: "committed", receipt: { commitId: randomUUID() } }
    : null;
  const outcome = after ? { ...reconciled, completedMonotonicMs: 20 } : null;
  const transition = {
    cut,
    document,
    previous,
    outcome,
    ...(after && { published: structuredClone(outcome) }),
    reconciled,
    readback: after ? document : previous,
  };
  const file = fileEvidence(f.o.hostEpoch, phase);
  const prior = {
    slice: cut,
    cut,
    phase: "kill",
    rf5Complete: false,
    hostEpoch: document.ticket.owner.hostEpoch,
    originals: file.originals,
    transition,
    ipc: ipc(document),
  };
  const observed = {
    ...f.o,
    ...file,
    pid: 100,
    cut,
    slice: cut,
    phase,
    rf5Complete: false,
    prior,
    ipc: [],
    headless: true,
    capture: null,
    captured: beforeRaw ? f.d : null,
    preferences: {
      owner: f.d.ticket.owner,
      progress: { state: "complete" },
      documents: [
        ...(beforeRaw ? [{ document: source.issued, outcome: { disposition: "committed" } }] : []),
        { document: f.d, outcome: { disposition: "committed" } },
      ],
      journal: {
        ...f.journal,
        complete: true,
        plan: { ...f.journal.plan, preferencesEvidence: { nonce: f.d.nonce, digest: f.d.digest } },
        items: [{ ...f.journal.items[0], state: "committed" }],
      },
    },
  };
  if (phase === "pending") {
    observed.preferences = {
      owner: f.d.ticket.owner,
      progress: { state: "pending" },
      journal: null,
      documents: [{ document: source.issued, outcome: { disposition: "committed" } }],
    };
    observed.captured = null;
  } else {
    observed.wire = [...file.wire, ...f.o.wire];
    observed.processes = [...file.processes, ...f.o.processes.map((p) => ({ ...p, pid: 102 }))];
    if (phase === "capture") {
      observed.headless = false;
      observed.captured = null;
      observed.ipc = ipc(f.d, true);
      observed.ipc[0].args = [source.raw.raw];
      observed.ipc.push({
        ...observed.ipc.at(-1),
        stage: "reply",
        at: 6,
        result: { state: "accepted" },
      });
      observed.capture = {
        snapshot: f.d.raw,
        result: { state: "accepted" },
        original: ORIGINAL_PREFERENCE,
      };
    }
  }
  return observed;
}
for (const cut of PREFERENCE_CUTS)
  test(`paired-load phase oracle ${cut}: independent file and preference proofs`, async () => {
    const { assertPreferencePhase } = await import("./import-preferences.ts");
    const o = await phaseEvidence(cut);
    assertPreferencePhase(o);
    if (cut.startsWith("after"))
      checkPublicationMutations(o, (v) => v.prior.transition, assertPreferencePhase);
    for (const mutate of [
      (v) =>
        (v.preferences.documents.find((r) => r.document.raw).document.raw.entries[0].raw = "wrong"),
      (v) => v.originals.pop(),
      (v) => (v.preferences.journal.plan.preferencesEvidence.nonce = randomUUID()),
      (v) => (v.headless = false),
    ]) {
      const bad = structuredClone(o);
      mutate(bad);
      assert.throws(() => assertPreferencePhase(bad));
    }
  });
test("pending cannot complete empty; fresh capture requires old-nonce IPC error and accepted reply", async () => {
  const { assertPreferencePhase } = await import("./import-preferences.ts");
  const pending = await phaseEvidence("before-raw", "pending");
  assertPreferencePhase(pending);
  pending.preferences.progress.state = "complete-empty";
  assert.throws(() => assertPreferencePhase(pending));
  const capture = await phaseEvidence("before-raw", "capture");
  assertPreferencePhase(capture);
  for (const mutate of [
    (o) => (o.ipc = o.ipc.filter((r) => r.stage !== "error")),
    (o) => o.ipc.pop(),
    (o) => (o.capture.result.state = "pending"),
    (o) => (o.capture.original = "changed"),
  ]) {
    const bad = structuredClone(capture);
    mutate(bad);
    assert.throws(() => assertPreferencePhase(bad));
  }
});

for (const cut of PREFERENCE_CUTS)
  test(`supervisor ${cut} validates preference pause before external SIGKILL`, async () => {
    const { superviseCase } = await import("./plugin-persistence-run.mjs");
    const o = await phaseEvidence(cut),
      prior = o.prior;
    let clock = 0,
      exit,
      live = true,
      kills = 0;
    const config = {
      case: "import-restart",
      importTrial: cut,
      importPhase: "kill",
      runId: "run",
      profileId: "profile",
    };
    const candidate = {
      status: "paused-import",
      runId: "run",
      profileId: "profile",
      pid: 100,
      evidence: { importPreferences: prior },
    };
    const io = {
      now: () => clock,
      start: async () => ({ pid: 100, exit: () => exit }),
      processes: async () => (live ? [{ pid: 100, ppid: 1, pgid: 100, start: "birth" }] : []),
      sleep: async (ms) => {
        clock += ms;
      },
      killGroup: async () => {
        kills++;
        live = false;
        exit = { code: null, signal: "SIGKILL", at: clock };
      },
      killProcess: async () => {
        throw Error("unexpected child");
      },
      readCandidate: async () => ({ candidate }),
      writeFailure: async () => {},
      reportFailure: () => {},
    };
    const receipt = await superviseCase(config, io, { timeoutMs: 10, pollMs: 1, settleMs: 1 });
    assert.equal(kills, 1);
    assert.equal(receipt.status, "killed-import");
    assert.equal(receipt.cleanup.children, 0);
  });
test("complete preference sequence requires three distinct headless hosts and no resurrection", async () => {
  const base = await phaseEvidence("after-consumption"),
    prior = base.prior;
  const metadata = {
    profileId: "profile",
    commit: "a".repeat(40),
    bundleSha256: "b".repeat(64),
    artifactSha256: "c".repeat(64),
  };
  const receipts = [
    {
      ...metadata,
      pid: 1,
      hostEpoch: prior.hostEpoch,
      status: "killed-import",
      signal: "SIGKILL",
      evidence: { importPreferences: prior },
    },
  ];
  for (const [index, phase] of ["reopen1", "reopen2", "reopen3", "deleted"].entries()) {
    const o = structuredClone(base),
      hostEpoch = randomUUID();
    o.phase = phase;
    o.hostEpoch = hostEpoch;
    o.pid = index + 2;
    o.preferences.owner = { ...o.preferences.owner, hostEpoch };
    for (const r of o.wire) r.owner = { ...r.owner, hostEpoch };
    for (const [j, p] of o.processes.entries()) {
      p.owner = { ...p.owner, hostEpoch };
      p.pid = 100 + index * 2 + j;
    }
    if (phase === "reopen3") {
      const request = {
        id: "delete",
        method: "storage/delete",
        params: { id: "file-49", expectedRevision: "r_file" },
      };
      const owner = o.processes[0].owner;
      o.wire.push(
        { owner, direction: "plugin", sequence: 10000, message: request },
        {
          owner,
          direction: "host",
          sequence: 10001,
          requestId: "delete",
          method: request.method,
          params: request.params,
          message: { id: "delete", result: { ok: true, value: { deleted: true } } },
        },
      );
    }
    if (phase === "deleted") {
      o.wire = o.wire.filter(
        (r) =>
          r.chunk?.recordId !== "file-49" &&
          r.message?.params?.id !== "file-49" &&
          r.params?.id !== "file-49" &&
          r.params?.read !== "read-file-49" &&
          r.message?.params?.read !== "read-file-49",
      );
      o.wire
        .find((r) => r.method === "storage/list" && r.owner.sourceKey === "builtin:test.synthetic")
        .message.result.value.entries.pop();
    }
    const boots = [...o.processes];
    o.processes.push(...boots.map((p) => ({ ...p, kind: "exit" })));
    receipts.push({
      ...metadata,
      pid: o.pid,
      hostEpoch,
      exitCode: 0,
      signal: null,
      cleanup: { children: 0, workers: 0, listeners: 0, errors: [] },
      observedDescendants: boots.map((p) => ({ pid: p.pid })),
      evidence: { importPreferences: o },
    });
  }
  assertPreferenceSequence(receipts);
  for (const mutate of [
    (r) => r.splice(2, 1),
    (r) => (r[2].pid = r[1].pid),
    (r) => (r[1].cleanup.children = 1),
    (r) =>
      (r[2].evidence.importPreferences.preferences.journal.plan.items[0].ticket.target.id =
        "new-record"),
  ]) {
    const bad = structuredClone(receipts);
    mutate(bad);
    assert.throws(() => assertPreferenceSequence(bad));
  }
});

for (const message of [
  "stale",
  "Invalid preference scope",
  "Error invoking remote method 'persistence:legacy-preferences-submit': Error: Invalid preference scope",
  "Error invoking remote method 'persistence:legacy-preferences-submit': Error: stale",
])
  test(`old-scope capture accepts only the expected guard: ${message}`, async () => {
    const f = captureFixture(),
      old = documents().raw.raw,
      calls = [];
    const issue = f.api.challenge;
    f.api.challenge = async () => {
      calls.push("challenge");
      return issue();
    };
    f.api.submit = async (snapshot) => {
      calls.push(snapshot.nonce === old.nonce ? "old" : "new");
      if (snapshot.nonce === old.nonce) throw new Error(message);
      return { state: "accepted" };
    };
    await preferenceCapture(f.api, f.storage).capture(old);
    assert.deepEqual(calls, ["old", "challenge", "new"]);
    const rows = ipc(f.raw, true);
    rows[1].error = String(new Error(message));
    assertCaptureIpc(rows, f.raw, true);
  });
for (const message of [
  "I/O error",
  "transport closed",
  "stale transport failure",
  "Invalid preference scope: backend unavailable",
  "Error invoking remote method 'other-channel': Error: Invalid preference scope",
  "Error invoking remote method 'persistence:legacy-preferences-submit': Error: EIO",
])
  test(`unrelated old-submit failure is not accepted: ${message}`, async () => {
    const f = captureFixture(),
      old = documents().raw.raw,
      error = new Error(message);
    let challenges = 0,
      submissions = 0;
    f.api.challenge = async () => {
      challenges++;
      throw Error("must not challenge");
    };
    f.api.submit = async () => {
      submissions++;
      throw error;
    };
    await assert.rejects(
      () => preferenceCapture(f.api, f.storage).capture(old),
      (e) => e === error,
    );
    assert.equal(submissions, 1);
    assert.equal(challenges, 0);
    assert.equal(f.reads(), 0);
    const rows = ipc(f.raw, true);
    rows[1].error = String(error);
    assert.throws(() => assertCaptureIpc(rows, f.raw, true));
  });

// Real Node host/worker regression, deliberately not an Electron/renderer or RF5 receipt.
test(
  "W12: four preference cuts survive actual SIGKILL and three fresh worker reopens",
  {
    timeout: 120000,
    skip:
      process.platform === "win32"
        ? "Requires POSIX SIGKILL; native Windows termination remains a separate gate"
        : false,
  },
  async (t) => {
    const { build } = await import("esbuild");
    const { fork } = await import("node:child_process");
    const { mkdtemp, mkdir, writeFile, readFile, rm, realpath } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const directory = await realpath(await mkdtemp(path.join(tmpdir(), "w12-preference-worker-")));
    const worker = path.join(directory, "worker.cjs"),
      host = path.join(directory, "host.cjs");
    const modulePath = (relative) => JSON.stringify(path.join(root, relative));
    const bundle = (contents, outfile) =>
      build({
        stdin: { contents, resolveDir: root, loader: "ts" },
        outfile,
        bundle: true,
        platform: "node",
        format: "cjs",
        target: "node24",
        logLevel: "error",
        tsconfig: path.join(root, "tsconfig.base.json"),
      });
    await bundle(
      `import {runPersistenceWorker} from ${modulePath("apps/desktop/src/main/plugins/persistence/worker.ts")};
import {syntheticPreferencesImportDescriptor as descriptor} from ${modulePath("apps/desktop/src/main/plugins/persistence/import-fixtures.ts")};
runPersistenceWorker({mappers:new Map([[descriptor.id,descriptor]])});`,
      worker,
    );
    await bundle(
      `import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises'; import {randomUUID} from 'node:crypto';
import {startPersistenceWorker} from ${modulePath("apps/desktop/src/main/plugins/persistence/worker.ts")};
import {openStoreRoot} from ${modulePath("apps/desktop/src/main/plugins/persistence/filesystem.ts")};
import {createLegacyWriterBarrier,importIdFor,parseNonceDocument} from ${modulePath("apps/desktop/src/main/plugins/persistence/import-sources.ts")};
import {createLegacyImportCoordinator} from ${modulePath("apps/desktop/src/main/plugins/persistence/import-coordinator.ts")};
import {syntheticPreferencesImportDescriptor as descriptor} from ${modulePath("apps/desktop/src/main/plugins/persistence/import-fixtures.ts")};
import {armPreferenceCut,assertPreferenceTransition} from ${modulePath("tests/desktop/import-preferences.ts")};
import {createImportWriter} from ${modulePath("tests/desktop/import-boundaries.ts")};
import {observeImportRestart} from ${modulePath("tests/desktop/plugin-persistence-import.ts")};
void(async()=>{
const config=JSON.parse(await readFile(process.argv[2],'utf8'));
const epoch=randomUUID(), scope={hostEpoch:epoch,workbenchInstance:randomUUID()};
const profile={hostEpoch:epoch,assertHeld(){}};
const root=await openStoreRoot({userData:config.profile,profile});
const {backend,recovery}=await startPersistenceWorker({profile,root,workerEntry:config.worker,now:()=>performance.now()});
assert.equal(recovery,'ready');
const restart=observeImportRestart(backend);
const owner={sourceKey:descriptor.targetSourceKey,pluginId:descriptor.id,generation:1,hostEpoch:epoch,processEpoch:randomUUID()};
await backend.sources.register({descriptorId:descriptor.id,mapperId:descriptor.id,sourceKind:descriptor.sourceKind});
const writer=createImportWriter(owner.sourceKey,config.sentinel);
const barrier=createLegacyWriterBarrier({backend,descriptors:[descriptor],writers:[writer.writer],importOwner:()=>owner});
await barrier.restore();writer.composed(); const writerProof=await writer.attempt();
const imports=createLegacyImportCoordinator({backend,sources:backend.sources,barrier,descriptors:[descriptor],currentSource:()=>true,currentScope:s=>s.hostEpoch===epoch&&s.workbenchInstance===scope.workbenchInstance,importOwner:()=>owner});
if(config.phase==='kill')armPreferenceCut({backend,cut:config.cut,pause:async transition=>{
assertPreferenceTransition(transition);process.send({phase:'paused',pid:process.pid,epoch,transition,writerProof});return new Promise(()=>{});}});
let pending;
if(config.phase==='kill'||config.phase==='capture'){
 if(config.phase==='capture'){
 pending=await imports.run(descriptor,new AbortController().signal);assert.equal(pending.state,'pending');
 await assert.rejects(imports.acceptPreferencesEvidence(config.prior.raw),/stale/);
 }
 const challenge=await imports.issuePreferences({descriptorId:descriptor.id,scope});
 const snapshot={nonce:challenge.nonce,scope:challenge.scope,entries:[{key:'test.preference',raw:await readFile(config.original,'utf8')}]};
 await imports.acceptPreferencesEvidence(snapshot);
}
const progress=await imports.run(descriptor,new AbortController().signal);assert.equal(progress.state,'complete');
const journal=await backend.imports.load(owner,importIdFor(descriptor.id,owner.sourceKey));
const documents=[];let cursor;
do{const page=await backend.evidence.auxiliaryKeys(owner,'import',cursor);for(const key of page.keys.filter(k=>k.startsWith('nonce/'))){documents.push(parseNonceDocument(await backend.evidence.auxiliary(owner,'import',key)));}cursor=page.nextCursor??undefined;}while(cursor);
const support=await restart.snapshot();
await backend.dispose();
process.send({phase:config.phase,pid:process.pid,epoch,progress,journal,documents,writerProof,pending,support});process.disconnect();
})().catch(e=>{console.error(e);process.exit(1)});`,
      host,
    );
    async function launch(config, kill = false) {
      const file = path.join(directory, `${config.cut}-${config.phase}.json`);
      await writeFile(file, JSON.stringify(config));
      const child = fork(host, [file], { stdio: ["ignore", "pipe", "pipe", "ipc"], execArgv: [] });
      let stderr = "",
        message;
      child.stderr.on("data", (bytes) => {
        stderr += bytes;
      });
      child.stdout.resume();
      const timeout = setTimeout(() => child.kill("SIGKILL"), 20000);
      return new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("message", (value) => {
          message = value;
          if (kill) child.kill("SIGKILL");
        });
        child.on("exit", (code, signal) => {
          clearTimeout(timeout);
          try {
            assert.ok(message, stderr);
            assert.equal(code, kill ? null : 0, stderr);
            assert.equal(signal, kill ? "SIGKILL" : null);
            resolve(message);
          } catch (error) {
            reject(error);
          }
        });
      });
    }
    try {
      for (const cut of PREFERENCE_CUTS)
        await t.test(cut, async () => {
          const profile = path.join(directory, cut);
          await mkdir(profile);
          const original = path.join(profile, "original.txt"),
            sentinel = path.join(profile, "legacy.txt");
          await writeFile(original, ORIGINAL_PREFERENCE);
          await writeFile(sentinel, "original writer bytes");
          const config = { cut, profile, original, sentinel, worker };
          const killed = await launch({ ...config, phase: "kill" }, true);
          assertPreferenceTransition(killed.transition);
          let captured;
          if (cut === "before-raw") {
            captured = await launch({
              ...config,
              phase: "capture",
              prior: killed.transition.document,
            });
            assert.equal(captured.pending.state, "pending");
          }
          const reopens = [];
          for (let i = 1; i <= 3; i++)
            reopens.push(await launch({ ...config, phase: `reopen${i}` }));
          assert.equal(new Set([killed.epoch, ...reopens.map((r) => r.epoch)]).size, 4);
          assert.equal(new Set([killed.pid, ...reopens.map((r) => r.pid)]).size, 4);
          const expected = (captured ?? reopens[0]).documents.find((d) => d.raw);
          for (const r of reopens) {
            const actual = r.documents.find((d) => d.raw);
            assert.equal(actual.state, "consumed");
            for (const key of ["nonce", "digest", "raw", "originalTicket"])
              assert.deepEqual(actual[key], expected[key]);
            assert.equal(r.journal.complete, true);
            assert.deepEqual(r.journal.plan, reopens[0].journal.plan);
            assert.equal(r.journal.items.length, 1);
            assert.equal(r.journal.items[0].state, "committed");
            assert.equal(r.writerProof.admitted, false);
            assert.ok(r.support.budgets[0].bytes > 0 && r.support.budgets[0].bytes <= 2097152);
            assert.equal(
              r.support.budgets[0].bytes,
              r.support.budgets[0].documents.reduce((n, d) => n + d.bytes, 0),
            );
          }
          assert.equal(await readFile(original, "utf8"), ORIGINAL_PREFERENCE);
          assert.equal(await readFile(sentinel, "utf8"), "original writer bytes");
        });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
