import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setEnvironmentData } from "node:worker_threads";
import { build } from "vite";
import { expect, it, vi } from "vitest";
import type { RecordMeta, ResourceOwner } from "@kobrixa/plugin-protocol";
import { EventLedger } from "../../device-broker/registry.js";
import { openStoreRoot } from "./filesystem.js";
import { createPersistenceHost } from "./host-port.js";
import { SensorLabMigrationGate } from "./sensor-lab-migration.js";
import { startPersistenceWorker } from "./worker.js";
import { channelKey } from "../../../../../../plugins/sensor-lab/src/model/data.js";
import { identityCalibration } from "../../../../../../plugins/sensor-lab/src/model/calibration.js";

function value<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}

// Reproduces a defect the owner included in stage 3 on 2026-12-12. This documents
// CURRENT behaviour. A separate fix unit will invert the rejection expectation.
it("rejects public write 11 after Lab migration and checkpoint registration", async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "lab-admission-")));
  const clockKey = randomUUID();
  const clock = new Int32Array(new SharedArrayBuffer(4));
  const now = () => Atomics.load(clock, 0);
  const fail = (): never => {
    throw new Error("Unexpected host dependency");
  };
  let dispose: (() => Promise<void>) | undefined;
  let restoreClock: (() => void) | undefined;
  try {
    const entry = path.join(directory, "worker.cjs");
    // Give both threads the same monotonic time. Advance only between settled requests.
    const workerModule = fileURLToPath(new URL("./worker.ts", import.meta.url));
    const source = path.join(directory, "entry.ts");
    await writeFile(
      source,
      `import {getEnvironmentData} from 'node:worker_threads';
      import {runShippedPersistenceWorker} from ${JSON.stringify(workerModule)};
      const clock = new Int32Array(getEnvironmentData(${JSON.stringify(clockKey)}));
      Object.defineProperty(performance,'now',{value:()=>Atomics.load(clock,0)});
      runShippedPersistenceWorker();`,
    );
    await build({
      configFile: false,
      resolve: { tsconfigPaths: true },
      logLevel: "error",
      build: {
        target: "node24",
        outDir: directory,
        emptyOutDir: false,
        lib: { entry: source, formats: ["cjs"], fileName: () => "worker.cjs" },
        rollupOptions: { external: [/^node:/] },
        minify: false,
      },
    });
    const profile = { hostEpoch: randomUUID(), assertHeld() {} };
    const userData = path.join(directory, "profile");
    const recordings = path.join(userData, "sensor-lab", "recordings");
    await mkdir(recordings, { recursive: true });
    const channel = {
      id: "",
      kind: "input" as const,
      port: 0,
      type: 30,
      mode: 0,
      channel: 1,
      name: "US",
      modeName: "distance",
      unit: "cm",
      decimals: 1,
    };
    channel.id = channelKey(channel);
    for (let i = 0; i < 49; i++) {
      const id = randomUUID();
      await writeFile(
        path.join(recordings, id + ".json"),
        JSON.stringify({
          schemaVersion: 1,
          id,
          name: "Trial",
          startedAt: 100,
          durationMs: 0,
          frameCount: 1,
          device: { id: "brick", name: "EV3", transport: "usb" },
          channels: [{ source: channel, calibration: identityCalibration("cm") }],
          frames: [{ sampledAt: 100, elapsedMs: 0, values: [3], status: "ok", segment: 0 }],
        }),
      );
    }
    const root = await openStoreRoot({ userData, profile });
    setEnvironmentData(clockKey, clock.buffer);
    restoreClock = vi.spyOn(performance, "now").mockImplementation(now).mockRestore;
    const { backend } = await startPersistenceWorker({ profile, root, workerEntry: entry });
    dispose = () => backend.dispose();
    const owner = {
      sourceKey: "builtin:kobrixa.sensor-lab",
      pluginId: "kobrixa.sensor-lab",
      generation: 1,
      hostEpoch: profile.hostEpoch,
      processEpoch: randomUUID(),
    };
    const signal = new AbortController().signal;
    const gate = new SensorLabMigrationGate({
      backend,
      writers: [],
      active: () => true,
      owner: () => owner,
      currentScope: () => true,
    });
    await gate.prepare(signal);
    gate.assertReady();
    const { entries } = await backend.reads.list(owner, { limit: 64 });
    expect(entries.filter((r) => r.kind === "sensor-lab.recording")).toHaveLength(49);
    const reserve = vi.spyOn(backend.engine, "reserve");
    const host = await createPersistenceHost({
      profile,
      now,
      hasPermission: () => true,
      composition: {
        backend,
        events: new EventLedger(now, fail, fail),
        sources: { current: () => true, settings: fail, coreOwner: () => owner },
        dispatchDrain: fail,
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
      actionAdapter: { chooseDestination: fail, copyText: fail },
      coreActions: { claim: fail, isClaimed: fail, complete: fail },
    });
    dispose = () => host.dispose();
    const principal = (owner: ResourceOwner) => ({
      kind: "plugin" as const,
      owner,
      authorityContext: null,
    });
    let record = entries[0]!;
    const { checkpoint } = value(
      await host.request(
        principal(owner),
        "storage/registerCheckpoint",
        { id: record.id, expectedRevision: record.revision },
        signal,
      ),
    );
    const begin = (who: ResourceOwner, current?: RecordMeta, handle?: string) =>
      host.request(
        principal(who),
        "storage/beginWrite",
        {
          target: current
            ? { mode: "replace", id: current.id, expectedRevision: current.revision }
            : { mode: "create" },
          kind: "sensor-lab.recording",
          schemaVersion: 2,
          label: "Trial",
          mediaType: "application/json",
          byteLength: 0,
          sha256: createHash("sha256").update("").digest("hex"),
          ...(handle ? { checkpoint: { handle, phase: "checkpoint" as const } } : {}),
        },
        signal,
      );
    const commit = async (who: ResourceOwner, write: string) => {
      value(await host.request(principal(who), "storage/sealWrite", { write }, signal));
      return value(await host.request(principal(who), "storage/commitWrite", { write }, signal))
        .record;
    };
    for (let ordinal = 1; ordinal <= 10; ordinal++) {
      record = await commit(owner, value(await begin(owner, record, checkpoint)).write);
      Atomics.add(clock, 0, 5000);
    }
    // The host ledger exposes ticket membership. The worker entry map is private.
    const tickets = backend.evidence.tickets(
      backend.evidence.capture({ kind: "namespace", owner }, now() + 10000),
    );
    expect(tickets).toHaveLength(64);
    expect(
      tickets.filter((t) => t.target.kind === "record" && t.target.expectedRevision === null),
    ).toHaveLength(49);
    expect(
      tickets.filter((t) => t.target.kind === "import" && t.target.key.startsWith("barrier/")),
    ).toHaveLength(4);
    expect(tickets.filter((t) => t.target.kind === "recovery")).toHaveLength(1);
    expect(
      tickets.filter((t) => t.target.kind === "record" && t.target.expectedRevision !== null),
    ).toHaveLength(10);
    expect(
      value(await host.request(principal(owner), "storage/quota", {}, signal)).writeSlotsAvailable,
    ).toBe(2);
    reserve.mockClear();
    expect(await begin(owner, record, checkpoint)).toMatchObject({
      ok: false,
      error: {
        code: "PLUGIN_E_RESOURCE_LIMIT",
        detail: { reason: "quota", resource: "storage-write" },
      },
    });
    expect(reserve).toHaveBeenCalledOnce();
    reserve.mockRestore();
    const clean = { ...owner, pluginId: "test.clean", sourceKey: "builtin:test.clean" };
    let control = await commit(clean, value(await begin(clean)).write);
    for (let ordinal = 1; ordinal <= 12; ordinal++) {
      control = await commit(clean, value(await begin(clean, control)).write);
      Atomics.add(clock, 0, 5000);
    }
    Atomics.add(clock, 0, 120001);
    await commit(owner, value(await begin(owner, record, checkpoint)).write);
  } finally {
    try {
      await dispose?.();
    } finally {
      restoreClock?.();
      setEnvironmentData(clockKey, undefined);
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 120000);
