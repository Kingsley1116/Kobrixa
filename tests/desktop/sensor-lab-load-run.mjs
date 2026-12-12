import { buildProduction } from "../../tools/release/production-vite.mjs";
import { processTable, descendants } from "./builtin-installed-client.mjs";
import { createProcessMonitor, finishProcessObservation } from "./device-ui-stdio-run.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir, cpus, totalmem } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, execFileSync } from "node:child_process";
import { rawResourcePlugin } from "./raw-resource-plugin.mjs";
import { restartOriginals } from "./sensor-lab-public-run.mjs";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const pluginId = "kobrixa.sensor-lab";
export async function buildLabLoad(directory) {
  const require = createRequire(import.meta.url);
  const { build } = createRequire(require.resolve("vitest/package.json"))("esbuild");
  const desktopRequire = createRequire(path.join(root, "apps/desktop/package.json"));
  const vite = await import(pathToFileURL(desktopRequire.resolve("vite")).href);
  await mkdir(path.join(directory, "profile"), { recursive: true });
  await mkdir(path.join(directory, "plugins/sensor-lab/ui"), { recursive: true });
  await symlink(
    await realpath(path.join(root, "apps/desktop/node_modules")),
    path.join(directory, "node_modules"),
    "dir",
  );
  const config = JSON.parse(await readFile(path.join(root, "tsconfig.base.json"), "utf8"));
  const alias = Object.fromEntries(
    Object.entries(config.compilerOptions.paths).map(([name, [file]]) => [
      name,
      path.join(root, file),
    ]),
  );
  const common = {
    bundle: true,
    platform: "node",
    format: "cjs",
    alias,
    external: ["electron", "node-hid", "usb"],
    plugins: [rawResourcePlugin()],
    metafile: true,
  };
  const inputs = new Set(
    [
      "tests/desktop/sensor-lab-load-run.mjs",
      "tests/desktop/sensor-lab-load.test.mjs",
      "tests/desktop/raw-resource-plugin.mjs",
    ].map((file) => path.join(root, file)),
  );
  const bundle = async (name, contents) => {
    const result = await build({
      ...common,
      stdin: { contents, resolveDir: root, loader: "ts" },
      outfile: path.join(directory, name),
    });
    for (const input of Object.keys(result.metafile.inputs)) {
      if (input === "<stdin>") continue;
      const absolute = input.startsWith("kobrixa-raw-resource:")
        ? input.slice("kobrixa-raw-resource:".length)
        : path.resolve(root, input);
      assert.ok(
        absolute.startsWith(root + path.sep) || absolute.includes("/node_modules/"),
        `Foreign workspace source ${absolute}`,
      );
      inputs.add(absolute);
    }
    await writeFile(
      path.join(directory, name.replaceAll("/", "-") + ".meta.json"),
      JSON.stringify(result.metafile, null, 2),
    );
  };
  await bundle(
    "main.cjs",
    `import {runNativeLabLoad} from ${JSON.stringify(path.join(root, "tests/desktop/sensor-lab-load-main.ts"))}; runNativeLabLoad();`,
  );
  await bundle(
    "persistence-worker.cjs",
    `import {runShippedPersistenceWorker} from ${JSON.stringify(path.join(root, "apps/desktop/src/main/plugins/persistence/worker.ts"))}; runShippedPersistenceWorker();`,
  );
  await bundle(
    "preload.cjs",
    `import ${JSON.stringify(path.join(root, "apps/desktop/src/preload/index.ts"))};`,
  );
  await bundle(
    "plugins/sensor-lab/main.cjs",
    `console.error("LAB_PID:"+process.pid); import ${JSON.stringify(path.join(root, "plugins/sensor-lab/src/main.ts"))};`,
  );
  const leaf = path.join(directory, "plugins/sensor-lab");
  for (const name of ["kobrixa-plugin.json", "ui/panel.json", "ui/status.json"])
    await cp(path.join(root, "plugins/sensor-lab", name), path.join(leaf, name));
  const files = [];
  for (const name of [
    "kobrixa-plugin.json",
    "main.cjs",
    "ui/panel.json",
    "ui/status.json",
  ].sort()) {
    const bytes = await readFile(path.join(leaf, name));
    files.push({ path: name, bytes: bytes.length, sha256: digest(bytes) });
  }
  await writeFile(
    path.join(leaf, "resource-index.json"),
    JSON.stringify({ version: 1, pluginId, files }),
  );
  await buildProduction(vite.build, {
    configLoader: "runner",
    cacheDir: path.join(directory, "vite-cache"),
    root: path.join(root, "apps/desktop"),
    configFile: path.join(root, "apps/desktop/vite.renderer.config.ts"),
    base: "./",
    resolve: { alias, dedupe: ["react", "react-dom"] },
    plugins: [
      {
        name: "actual-lab-generic-shell",
        // Extend only this test shell's observation port. Read the installed cache
        // belonging to the panel; a completed IPC page may still be uninstalled.
        async load(id) {
          if (
            id !== vite.normalizePath(path.join(root, "tests/desktop/sensor-lab-load-renderer.tsx"))
          )
            return;
          const code = await readFile(id, "utf8");
          // Extend the existing trusted-event observer in this test shell only.
          const marker = "targetId: control ? nativeTargetId(control) : null,";
          assert.equal(code.split(marker).length, 2, "W15 native input observer");
          return (
            code.replace(
              marker,
              marker +
                '\n            ...(type === "pointerdown" || type === "pointerup" ? {hit: w15Hit(element), x:event.clientX, y:event.clientY, pointer:event.pointerId, button:event.button} : {}),',
            ) +
            `
            function w15Hit(element) {
              const control=element?.closest("button,input,select,label");
              return {
                tag:control?.tagName ?? null, text:control?.textContent.trim() ?? null,
                node:element?.closest("[data-ui-node]")?.getAttribute("data-ui-node") ?? null,
                ariaLabel:control?.getAttribute("aria-label") ?? null,
                dialog:!!element?.closest('[role="dialog"]'), status:!!element?.closest("#lab-status"),
                close:!!element?.closest('[data-close-contribution="true"]'),
                inEditor:!!element?.closest("#load-editor"),
                labelId:element?.closest("label") ? nativeTargetId(element.closest("label")) : null,
                otherAction:!!element?.closest("summary,a[href],[contenteditable=true]")
              };
            }
            window.labLoad.hit = w15Hit;
            window.labLoad.installed = (captureMaximum) => {
              const entry = owner.session.catalog.getSnapshot().entries.find(e =>
                e.kind === "panel" && e.id === "kobrixa.sensor-lab.panel");
              const record = entry && owner.session.record(entry);
              const store = record?.datasets;
              if (!store) return null;
              const panel = record.state.getSnapshot().snapshot;
              return {
                binding: panel.binding, presentation: store.getSnapshot().presentation,
                revisions: Object.fromEntries(["history","chart0","chart1","chart2","chart3"]
                  .map(id => [id, store.revision(id)])),
                history: store.dataset("history")?.entries,
                chartSizes: [0,1,2,3].map(i => store.dataset("chart"+i)?.entries.length),
                chartViews: [0,1,2,3].map(i => store.dataset("chart"+i)?.header.view),
                ...(captureMaximum ? {maximum:window.labLoad.inspect()} : {})
              };
            };`
          );
        },
        generateBundle() {
          for (const id of this.getModuleIds()) {
            if (id.startsWith("/") && !id.includes("/node_modules/")) {
              assert.ok(id.startsWith(root + path.sep), `Foreign renderer ${id}`);
              inputs.add(id.split("?")[0]);
            }
          }
        },
        transformIndexHtml: {
          order: "pre",
          handler: (html) =>
            html.replace(
              'src="/src/renderer/index.tsx"',
              `src="/@fs/${path.join(root, "tests/desktop/sensor-lab-load-renderer.tsx")}"`,
            ),
        },
      },
    ],
    build: { outDir: path.join(directory, "renderer"), emptyOutDir: true },
  });
  const artifactHashes = {},
    sourceHashes = {};
  for (const name of [
    "main.cjs",
    "persistence-worker.cjs",
    "preload.cjs",
    ...files.map((f) => `plugins/sensor-lab/${f.path}`),
    "plugins/sensor-lab/resource-index.json",
    ...(await readdir(path.join(directory, "renderer"), { recursive: true }))
      .filter((f) => /\.(html|js|css|map|ttf)$/.test(f))
      .map((f) => `renderer/${f}`),
  ])
    artifactHashes[name] = digest(await readFile(path.join(directory, name)));
  for (const file of [...inputs].sort())
    sourceHashes[path.relative(root, file)] = digest(await readFile(file));
  const identity = {
    root,
    commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    status: execFileSync("git", ["status", "--short"], { cwd: root, encoding: "utf8" }),
    artifactHashes,
    sourceHashes,
  };
  await writeFile(
    path.join(directory, "artifact-identity.json"),
    JSON.stringify(identity, null, 2),
  );
  return identity;
}

// Short numbers leave ample room under byte caps, while nulls and segment changes
// require real gap preservation. Imported originals remain in the isolated profile.
export function maximumOriginals() {
  const template = JSON.parse(Object.values(restartOriginals)[0]);
  return Array.from({ length: 49 }, (_, record) => {
    const id = `12345678-1234-4234-8234-${String(record + 1).padStart(12, "0")}`;
    const channels = Array.from({ length: 4 }, (_, port) => ({
      ...structuredClone(template.channels[0]),
      source: {
        ...template.channels[0].source,
        port,
        id: JSON.stringify(["input", port, 30, 0, 1, "cm"]),
      },
    }));
    const frames = Array.from({ length: 3600 }, (_, i) => ({
      sampledAt: 100 + i * 500,
      elapsedMs: i * 500,
      values: channels.map((_, c) => (i === 1800 ? null : ((i % 101) - 50) * (c + 1))),
      status: i === 1800 ? "busy" : "ok",
      segment: i > 1800 ? 1 : 0,
    }));
    return {
      ...template,
      id,
      name: `W15 maximum ${record}`,
      channels,
      frames,
      durationMs: 1799500,
      frameCount: frames.length,
    };
  });
}
export function percentile(samples, fraction) {
  assert.ok(samples.length > 0, "Missing raw latency samples");
  assert.ok(
    samples.every((x) => Number.isFinite(x) && x >= 0),
    "Invalid latency sample",
  );
  return [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * fraction) - 1];
}
// Both the seeded originals and the selected fake sensor use identity calibration.
// Live cursor truth includes missing/error frames, even when the chart omits them.
export function verifyCursorReply(time, output, input) {
  assert.ok(Number.isFinite(time), "finite cursor time");
  const i = Math.min(3599, Math.max(0, Math.floor(time / 500 + 0.5)));
  let nearest;
  for (const frame of input.frames ?? [])
    if (!nearest || Math.abs(frame.time - time) <= Math.abs(nearest.time - time)) nearest = frame;
  for (let channel = 0; channel < 4; channel++) {
    const fixture = i === 1800 ? null : ((i % 101) - 50) * (channel + 1);
    const primary = input.originalSelected
      ? fixture
      : channel === 0 && nearest && Math.abs(nearest.time - time) <= 1500
        ? nearest.raw
        : null;
    for (const [prefix, expected] of [
      [`c${channel}`, primary],
      [`c${channel}comparison`, input.comparison ? fixture : null],
    ]) {
      assert.equal(output[prefix + "raw"], expected, "Raw cursor truth: " + prefix);
      assert.equal(output[prefix + "value"], expected, "Calibrated cursor truth: " + prefix);
    }
  }
}

function liveCursorFrames(source, livePreview, header) {
  const end = header.timeDomain[1],
    n = header.series[0].fullPointCount;
  let frames = [];
  if (source.length) {
    const last = source.findLastIndex((f) => f.time <= end);
    const prefix = source.slice(0, last + 1);
    frames = livePreview ? prefix.filter((f) => f.time >= end - 60000).slice(-240) : prefix;
    // With the initial 1000 ms display floor, later samples can be
    // inside the same domain. Match the original snapshot's point count.
    if (end === 1000) {
      const finite = frames.map((frame, i) => (frame.raw === null ? -1 : i)).filter((i) => i >= 0);
      if (finite.length > n) frames = frames.slice(0, finite[n]);
    }
  }
  assert.equal(
    frames.filter((f) => f.raw !== null).length,
    n,
    "live publication matches original samples",
  );
  assert.equal(Math.max(1000, frames.at(-1)?.time ?? 0), end, "live publication time domain");
  return frames;
}

function cursorSample(frame, channel, origin, fresh = true) {
  const reading = frame.values.find((v) => v.channelId === channel);
  assert.ok(reading, "telemetry contains the selected W15 channel");
  return {
    time: frame.elapsedMs - origin,
    raw: fresh && frame.status === "ok" ? reading.value : null,
  };
}

export function verifyCursors(report) {
  const c = report.checkpoints;
  const history = new Map(c.historyRows.map((row) => [row.key, row]));
  const publications = new Map(),
    pending = new Map();
  const key = (binding, presentation) =>
    JSON.stringify([
      binding.hostEpoch,
      binding.processEpoch,
      binding.generation,
      binding.uiResourceGeneration,
      binding.panelInstance,
      binding.contributionId,
      binding.kind,
      presentation,
    ]);
  let recording,
    preview = [],
    previewOrigin,
    previewSequence = -1,
    livePreview = true;
  let primary, comparison;
  const counts = { total: 0, steadyMaximum: 0, maximum: 0, singleOriginal: 0, live: 0 };
  const methods = new Set([
    "command/invoke",
    "devices/read",
    "devices/recording/reserve",
    "devices/recording/read",
    "ui/dataBegin",
    "ui/dataCommit",
    "ui/patch",
  ]);
  const transfers = new Map();
  for (const row of report.wire) {
    const msg = row.message;
    if (msg.method) {
      if (methods.has(msg.method)) {
        assert.ok(!pending.has(row.direction + msg.id), "duplicate pending wire request");
        pending.set(row.direction + msg.id, row);
      }
      continue;
    }
    const requestKey = (row.direction === "plugin-host" ? "host-plugin" : "plugin-host") + msg.id;
    const request = pending.get(requestKey);
    if (!request) continue;
    pending.delete(requestKey);
    const { method, params } = request.message;
    const cursor = method === "command/invoke" && params.command === pluginId + ".cursor";
    if (cursor) assert.equal(msg.result?.ok, true, "Successful cursor reply");
    if (!msg.result?.ok) continue;
    const value = msg.result.value;
    if (method === "devices/recording/reserve") {
      const { reservation, firstFrame } = value;
      assert.equal(reservation.channels.length, 1, "W15 selects one live channel");
      recording = {
        id: reservation.reservationId,
        origin: firstFrame.elapsedMs,
        last: firstFrame.sequence,
        channel: reservation.channels[0].channelId,
        frames: [],
      };
      recording.frames.push(cursorSample(firstFrame, recording.channel, recording.origin));
    } else if (method === "devices/recording/read" && params.reservationId === recording?.id) {
      for (const f of value.frames) {
        if (f.sequence <= params.afterSequence || f.sequence <= recording.last) continue;
        recording.last = f.sequence;
        recording.frames.push(cursorSample(f, recording.channel, recording.origin));
      }
    } else if (
      method === "devices/read" &&
      params.freshness === "cached" &&
      value.frame &&
      value.frame.sequence > previewSequence
    ) {
      const f = value.frame;
      assert.equal(params.channelIds.length, 1, "W15 preview channel");
      if (
        previewOrigin === undefined ||
        f.elapsedMs - previewOrigin - (preview.at(-1)?.time ?? 0) > 60000
      ) {
        previewOrigin = f.elapsedMs;
        preview = [];
      }
      previewSequence = f.sequence;
      const fresh =
        value.status === "fresh" && value.ageMs !== null && value.ageMs >= 0 && value.ageMs <= 2500;
      preview.push(cursorSample(f, params.channelIds[0], previewOrigin, fresh));
    } else if (method === "ui/dataBegin" && /^chart[0-3]$/.test(params.dataset)) {
      const id = key(params.binding, params.presentation);
      if (params.dataset === "chart0") {
        const originalSelected = !!primary;
        assert.equal(
          params.header.view,
          originalSelected ? "full" : "recent60s",
          "chart view matches selected source",
        );
        // Capture source evidence at publication, not at the later cursor reply.
        // A broker read may already have arrived while this batch was being built.
        let frames = [];
        if (!originalSelected) {
          frames = liveCursorFrames(
            livePreview ? preview : (recording?.frames ?? []),
            livePreview,
            params.header,
          );
        }
        publications.set(id, {
          originalSelected,
          comparison: !!comparison,
          frames,
          domain: params.header.timeDomain,
          committed: new Set(),
        });
      }
      const input = publications.get(id);
      assert.ok(input, "original chart presentation");
      const channel = Number(params.dataset.at(-1));
      if (input.originalSelected) {
        assert.deepEqual(params.header.timeDomain, [0, 1799500]);
        assert.deepEqual(
          params.header.series.map((s) => s.fullPointCount),
          [3599, input.comparison ? 3599 : 0],
        );
      } else if (channel !== 0)
        assert.deepEqual(
          params.header.series.map((s) => s.fullPointCount),
          [0, 0],
        );
      transfers.set(value.transfer, {
        input,
        dataset: params.dataset,
        key: id,
        presentation: params.presentation,
      });
    } else if (method === "ui/dataCommit" && transfers.has(params.transfer)) {
      const publication = transfers.get(params.transfer);
      assert.equal(value.presentation, publication.presentation);
      assert.equal(params.dataset, publication.dataset);
      assert.equal(
        key(params.binding, value.presentation),
        publication.key,
        "chart commit binding",
      );
      publication.input.committed.add(params.dataset);
      transfers.delete(params.transfer);
    } else if (
      method === "ui/patch" &&
      params.binding.kind === "panel" &&
      params.set?.["presentation-published"]
    ) {
      const input = publications.get(key(params.binding, params.set.presentation));
      assert.equal(input?.committed.size, 4, "complete chart publication before scalar patch");
      input.published = row.sequence;
    } else if (method === "command/invoke") {
      const name = params.command;
      if (name === pluginId + ".start" || name === pluginId + ".live") {
        primary = comparison = undefined;
        livePreview = name.endsWith(".live");
      } else if (name === pluginId + ".view-record" || name === pluginId + ".compare-record") {
        const original = history.get(params.arguments.key);
        assert.ok(
          original?.cells.some((cell) => cell.includes("W15 maximum")),
          "cursor source is a seeded original",
        );
        assert.equal(original.version, params.arguments.revision);
        if (name.endsWith(".view-record")) {
          primary = original;
          comparison = undefined;
        } else {
          assert.ok(primary);
          assert.notEqual(primary.key, original.key, "comparison selects a distinct original");
          comparison = original;
        }
      } else if (cursor) {
        const input = publications.get(key(params.context.binding, params.arguments.presentation));
        assert.equal(
          input?.committed.size,
          4,
          "four committed charts for cursor binding/presentation",
        );
        assert.ok(
          input.published < request.sequence,
          "cursor must follow its published presentation",
        );
        assert.ok(
          params.arguments.time >= input.domain[0] && params.arguments.time <= input.domain[1],
          "cursor within its presentation domain",
        );
        verifyCursorReply(params.arguments.time, value.output, input);
        // At the 1 s display floor a trailing missing sample may not affect
        // the header. Require the same answer for the earliest possible cut.
        if (
          !input.originalSelected &&
          input.frames.at(-1)?.time <= 1000 &&
          input.frames.at(-1)?.raw === null
        ) {
          const lastValue = input.frames.findLastIndex((f) => f.raw !== null);
          verifyCursorReply(params.arguments.time, value.output, {
            frames: input.frames.slice(0, lastValue + 1),
          });
        }
        counts.total++;
        if (input.originalSelected && input.comparison) counts.maximum++;
        else if (input.originalSelected) counts.singleOriginal++;
        else counts.live++;
        if (request.at >= c.steadyStart && request.at <= c.steadyEnd) {
          assert.ok(
            input.originalSelected && input.comparison,
            "steady cursor must use both maximum originals",
          );
          counts.steadyMaximum++;
        }
      }
    }
  }
  assert.ok(
    ![...pending.values()].some((r) => r.message.params.command === pluginId + ".cursor"),
    "Missing cursor response",
  );
  assert.ok(counts.maximum >= 20, "Original maximum cursor RPC observations");
  return counts;
}

export function verifyLoad(report) {
  assert.equal(report.schema, 1);
  assert.equal(report.stage, "complete");
  assert.deepEqual(report.failures, []);
  const c = report.checkpoints;
  assert.ok(c.steadyEnd - c.steadyStart >= 60000, "60 seconds steady load");
  assert.equal(c.historyRows.length, 50);
  assert.ok(c.backgroundFrames >= 3599, "3600 frames with reservation firstFrame");
  assert.equal(report.launches.length, 1);
  assert.equal(report.exits.length, 1);
  // Reconstruct the original final storage write; checkpoints and frame counters
  // alone do not establish that 3600 samples survived persistence.
  const pairs = (method) =>
    report.wire
      .filter((r) => r.direction === "plugin-host" && r.message.method === method)
      .map((request) => {
        const response = report.wire.find(
          (r) =>
            r.sequence > request.sequence &&
            r.direction === "host-plugin" &&
            r.message.id === request.message.id &&
            !r.message.method,
        );
        assert.ok(response, `Missing response ${method}`);
        return {
          params: request.message.params,
          result: response.message.result,
          repliedAt: response.at,
        };
      });
  let saved3600 = false;
  for (const begin of pairs("storage/beginWrite").filter(
    (r) => r.result.ok && r.params.checkpoint?.phase === "final",
  )) {
    const write = begin.result.value.write;
    const chunks = pairs("storage/writeChunk").filter(
      (r) => r.result.ok && r.params.write === write,
    );
    let offset = 0;
    const buffers = chunks.map((r) => {
      assert.equal(r.params.offset, offset);
      const b = Buffer.from(r.params.data, "base64");
      offset += b.length;
      return b;
    });
    const bytes = Buffer.concat(buffers);
    assert.equal(bytes.length, begin.params.byteLength);
    assert.equal(digest(bytes), begin.params.sha256);
    const payload = JSON.parse(bytes.toString("utf8"));
    if (payload.frameCount !== 3600) continue;
    assert.equal(payload.frames.length, 3600);
    assert.ok(
      pairs("storage/commitWrite").some(
        (r) =>
          r.params.write === write && r.result.ok && r.result.value.record.sha256 === digest(bytes),
      ),
    );
    saved3600 = true;
  }
  assert.ok(saved3600, "3600 original frames committed as final bytes");
  verifyCursors(report);
  for (const row of report.wire) {
    if (row.message.method?.startsWith("ui/data"))
      assert.ok(
        Buffer.byteLength(JSON.stringify(row.message)) <= 65536,
        "Dataset RPC envelope cap",
      );
  }
  for (const row of report.ipc.filter(
    (r) => r.channel === "plugins:ui:data-read" && r.result?.ok,
  )) {
    assert.ok(Buffer.byteLength(JSON.stringify(row.result.value)) <= 49152, "Read result byte cap");
    assert.ok(Buffer.byteLength(JSON.stringify(row.result)) <= 65536, "Read envelope cap");
  }
  const m = c.measurements;
  verifyLatencies(m);
  const stops = report.ipc.filter(
    (r) =>
      r.channel === "plugins:ui:interact" &&
      r.args[0].kind === "core" &&
      r.args[0].actionId === "stop",
  );
  assert.equal(stops.length, 20, "Twenty independent loaded Stop observations");
  const registrations = pairs("storage/registerCheckpoint").filter((r) => r.result.ok);
  const commits = pairs("storage/commitWrite").filter((r) => r.result.ok);
  const stoppedReservations = new Set();
  const dispatch = stops.map((row, index) => {
    const input = report.native
      .filter((e) => e.type === "pointerdown" && e.isTrusted && e.status && e.at <= row.at)
      .at(-1);
    assert.ok(input, "Trusted Stop input");
    assert.equal(row.result.ok, true);
    const registered = registrations.findLast((r) => r.repliedAt <= input.at);
    assert.ok(registered, "registered checkpoint at Stop");
    const { id, reservation } = registered.params;
    assert.ok(!stoppedReservations.has(reservation), "fresh reservation for each Stop");
    stoppedReservations.add(reservation);
    const nextStop = stops[index + 1]?.at ?? Infinity;
    const release = report.brokerCalls.find(
      (r) =>
        r.method === "devices/recording/release" &&
        r.at >= row.at &&
        r.at < nextStop &&
        r.params.reservationId === reservation,
    );
    assert.ok(release?.result?.ok, "Real broker release dispatch for the stopped reservation");
    const drain = report.drains.find(
      (d) =>
        d.at >= release.at &&
        d.at < nextStop &&
        d.offer.reason === "reservation-ended" &&
        d.offer.checkpoints.some(
          (cp) =>
            cp.checkpoint === registered.result.value.checkpoint &&
            cp.record.id === id &&
            cp.reservationEnd?.reservationId === reservation,
        ),
    );
    assert.equal(drain?.report?.state, "saved", "saved drain for the stopped reservation");
    assert.equal(drain.report.blocker, false);
    const final = commits.find(
      (r) =>
        r.params.drainToken === drain.offer.token &&
        r.result.value.record.id === id &&
        r.result.value.record.checkpoint === "final",
    );
    assert.ok(final, "final commit for the matched drain");
    assert.ok(
      drain.report.records.some(
        (r) => r.id === id && r.final && r.committedRevision === final.result.value.record.revision,
      ),
      "drain attests the committed final revision",
    );
    return release.at - input.at;
  });
  assert.ok(percentile(dispatch, 0.95) <= 100, "Stop dispatch p95 <=100ms (not physical stop)");
  verifyMemory(c.memory);
  verifyMaximum(c.maximum);
  for (const counters of [report.cleanup.bridge, report.cleanup.worker])
    for (const value of Object.values(counters))
      assert.equal(value, 0, "Retained cleanup resource");
  assert.equal(report.cleanup.workers, 0);
  return {
    scope:
      "Lab comparison plus active recorder, standalone Monaco plaintext editor; separate full-frame background recording; synthetic provider only",
    acceptance: "W15 NOT CLOSED",
    applyP95: percentile(m.apply, 0.95),
    inputP95: percentile(m.input, 0.95),
    cursorP95: percentile(m.cursor, 0.95),
    stopDispatchP95: percentile(dispatch, 0.95),
  };
}
export function verifyMemory(samples) {
  assert.ok(samples.length >= 20, "Retained process/cache observations");
  for (const sample of samples) {
    assert.ok(sample.main.heapUsed > 0 && sample.main.rss > 0);
    assert.ok(sample.processes.some((p) => p.type === "Tab" && p.memory.workingSetSize > 0));
    assert.ok(sample.bridge.queuedBytes <= 256 * 1024);
    assert.ok(sample.bridge.pendingInvocations <= 4);
    verifyMaximum(sample.renderer);
  }
}
export function verifyLatencies(m) {
  for (const [name, limit] of [
    ["apply", 16],
    ["input", 100],
    ["cursor", 100],
  ]) {
    assert.ok(m[name].length >= 20, `${name}: at least 20 raw observations`);
    assert.ok(percentile(m[name], 0.95) <= limit, `${name} p95 <= ${limit}ms`);
  }
  assert.ok(Math.max(...m.apply) <= 50, "apply max <= 50ms");
}
export function verifyMaximum(snapshot) {
  assert.equal(snapshot.charts.length, 4);
  assert.ok(snapshot.cacheBytes <= 512 * 1024, "Panel serialized cache cap");
  assert.ok(snapshot.datasets <= 8);
  for (const [channel, chart] of snapshot.charts.entries()) {
    assert.equal(chart.header.series.length, 2);
    for (let series = 0; series < 2; series++) {
      const points = chart.entries.filter((p) => p[0] === series);
      assert.equal(points.length, 800, "Maximum legal series count");
      assert.ok(
        points.every((p) => p[2] !== 900000),
        "Null sample not bridged",
      );
      assert.ok(
        points.some((p) => p[1] === 0) && points.some((p) => p[1] === 1),
        "Both runs retained",
      );
      for (const point of points) {
        const i = point[2] / 500;
        assert.ok(Number.isInteger(i) && i >= 0 && i < 3600);
        assert.equal(point[1], i > 1800 ? 1 : 0, "Original gap segmentation");
        assert.equal(point[3], ((i % 101) - 50) * (channel + 1), "Original raw point truth");
      }
      assert.deepEqual(chart.header.timeDomain, [0, 1799500]);
      assert.deepEqual(chart.header.series[series].range, [
        -50 * (channel + 1),
        50 * (channel + 1),
      ]);
      const extrema = chart.header.series[series].extrema;
      assert.deepEqual(
        extrema,
        [
          [0, -50 * (channel + 1)],
          [50000, 50 * (channel + 1)],
        ],
        "Full raw extrema",
      );
      for (const [time, value] of extrema)
        assert.ok(
          points.some((p) => p[2] === time && p[3] === value),
          "Original extrema retained",
        );
    }
  }
}
export async function verifyDirectory(directory) {
  const receipt = JSON.parse(await readFile(path.join(directory, "load-receipt.json"), "utf8"));
  const bytes = await readFile(path.join(directory, "load-producer.json"));
  assert.equal(digest(bytes), receipt.producerSha256);
  assert.equal(receipt.outside.code, 0);
  assert.equal(receipt.outside.signal, null);
  assert.equal(receipt.outside.timedOut, false);
  assert.deepEqual(receipt.outside.survivors, []);
  assert.deepEqual(receipt.outside.errors, []);
  for (const [name, hash] of Object.entries(receipt.identity.artifactHashes))
    assert.equal(
      digest(await readFile(path.join(directory, name))),
      hash,
      `Artifact changed: ${name}`,
    );
  assert.ok(Object.keys(receipt.identity.sourceHashes).length > 20, "Transitive source hashes");
  return verifyLoad(JSON.parse(bytes));
}
async function main(args) {
  assert.ok(["--run", "--build-only"].includes(args[0]), "Use --run or --build-only");
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "kobrixa-lab-load-")));
  console.log(`W15 artifacts: ${directory}`);
  const identity = await buildLabLoad(directory);
  const originals = maximumOriginals();
  const folder = path.join(directory, "profile/sensor-lab/recordings");
  await mkdir(folder, { recursive: true });
  for (const record of originals)
    await writeFile(path.join(folder, `${record.id}.json`), JSON.stringify(record), { flag: "wx" });
  await writeFile(
    path.join(directory, "load-environment.json"),
    JSON.stringify(
      {
        platform: process.platform,
        arch: process.arch,
        cpu: cpus(),
        ram: totalmem(),
        versions: process.versions,
        fixtureHashes: originals.map((r) => digest(JSON.stringify(r))),
      },
      null,
      2,
    ),
  );
  if (args[0] === "--build-only") {
    console.log("Build only; native acceptance NOT RUN.");
    return;
  }
  const require = createRequire(path.join(root, "apps/desktop/package.json"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(
    require("electron"),
    [path.join(directory, "main.cjs"), `--lab-root=${directory}`],
    {
      cwd: directory,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  const known = new Map(),
    errors = [];
  const monitor = createProcessMonitor({
    poll: processTable,
    observe: (rows) => descendants(rows, child.pid, known),
    onError: (error) => errors.push(String(error)),
  });
  monitor.tick();
  const logs = [];
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (b) => {
      logs.push(b.toString());
      process.stderr.write(b);
    });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      if (process.platform === "win32") child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") errors.push(String(error));
    }
  }, 2400000);
  const outside = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  }).finally(() => clearTimeout(timer));
  await monitor.stop();
  outside.survivors = await finishProcessObservation({
    poll: processTable,
    parent: child.pid,
    known,
    onError: (error) => errors.push(String(error)),
  });
  outside.errors = errors;
  outside.timedOut = timedOut;
  await writeFile(path.join(directory, "process.json"), JSON.stringify(outside, null, 2));
  await writeFile(path.join(directory, "native.log"), logs.join(""));
  const bytes = await readFile(path.join(directory, "load-producer.json"));
  // Retain failed observations before validating; never create a synthetic success.
  await writeFile(
    path.join(directory, "load-receipt.json"),
    JSON.stringify({ outside, identity, producerSha256: digest(bytes) }, null, 2),
  );
  const verified = await verifyDirectory(directory);
  console.log(JSON.stringify({ directory, verified }));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main(process.argv.slice(2));
