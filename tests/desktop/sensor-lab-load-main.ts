import { persistenceClock } from "../../apps/desktop/src/main/plugins/persistence/clock.js";
import assert from "node:assert/strict";
import path from "node:path";
import { realpath, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { app, BrowserWindow, ipcMain } from "electron";
import type { DrainOffer, DrainReport, PluginLauncher } from "@kobrixa/plugin-runtime";
import type { ResourceOwner, UiBinding } from "@kobrixa/plugin-protocol";
import {
  composeDesktopMain,
  desktopUi,
  desktopFoundationTestHandles,
} from "../../apps/desktop/src/main/plugins/controller.js";
import {
  createDesktopFoundation,
  type DesktopMainComposition,
  type DesktopMainCompositionInput,
} from "../../apps/desktop/src/main/device-broker/lifecycle-coordinator.js";
import { AuthorityContexts } from "../../apps/desktop/src/main/device-broker/authority-context.js";
import { createFakeDeviceProvider } from "../../apps/desktop/src/main/device-broker/fake-provider.js";
import { createJournal } from "../../apps/desktop/src/main/device-broker/journal.js";
import { createJournalFilesystem } from "../../apps/desktop/src/main/device-broker/journal-filesystem.js";
import { startPrimary } from "../../apps/desktop/src/main/plugins/profile-writer-lock.js";
import { createDesktopLauncher } from "../../apps/desktop/src/main/plugins/launchers.js";
import { BUILTIN_PLUGIN_SOURCES } from "../../apps/desktop/src/main/plugins/builtin.js";
import {
  resolveBuiltinLaunch,
  validateBuiltinLeaf,
} from "../../apps/desktop/src/main/plugins/builtin-launch.js";
import {
  createCoreActionLedger,
  CoreRecovery,
  createRecoveryEntries,
} from "../../apps/desktop/src/main/plugins/core-recovery.js";
import { registerCoreRecoveryIpc } from "../../apps/desktop/src/main/plugins/ipc.js";
import {
  registerUiIpc,
  registerUiEventIpc,
  trustedWorkbench,
  diagnosticsFor,
} from "../../apps/desktop/src/main/plugins/ui-bridge.js";
import {
  persistenceWorkerCount,
  diagnosticsFor as workerDiagnostics,
} from "../../apps/desktop/src/main/plugins/persistence/worker.js";
import type { IpcHandle } from "../../apps/desktop/src/main/ipc.js";

type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as ObjectValue;
}
function accepted(value: unknown): ObjectValue {
  const result = object(value);
  assert.equal(result.ok, true, JSON.stringify(result));
  return object(result.value);
}
type Wire = {
  sequence: number;
  at: number;
  direction: "plugin-host" | "host-plugin";
  owner: ResourceOwner;
  message: ObjectValue;
};
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const observationTimeout = 15_000;
async function until<T>(
  check: () => T | Promise<T>,
  label: string,
  timeout = observationTimeout,
): Promise<NonNullable<T>> {
  const deadline = performance.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    assert.ok(performance.now() < deadline, `Missing observation: ${label}`);
    await pause(25);
  }
}

/** Native producer only. Every Lab action traverses generic renderer -> preload -> host -> original SDK. */
export function runNativeLabLoad(): void {
  assert.equal(app.isReady(), false, "Primary lock must precede Electron readiness");
  const root = app.commandLine.getSwitchValue("lab-root");
  const restartPhase = app.commandLine.getSwitchValue("lab-restart-phase");
  assert.ok(["", "1", "2"].includes(restartPhase));
  const output = path.join(
    root,
    restartPhase ? `producer-restart-${restartPhase}.json` : "load-producer.json",
  );
  const restart: ObjectValue = { phase: restartPhase, mainPid: process.pid };
  assert.ok(path.isAbsolute(root));
  app.setPath("userData", path.join(root, "profile"));
  const wire: Wire[] = [],
    ipc: ObjectValue[] = [],
    native: ObjectValue[] = [];
  const launches: ObjectValue[] = [],
    exits: ObjectValue[] = [],
    gate: ObjectValue[] = [];
  const drains: Array<{
    offer: DrainOffer;
    at: number;
    report?: DrainReport;
    finishedAt?: number;
  }> = [];
  const logs: string[] = [],
    failures: string[] = [];
  const checkpoints: ObjectValue = {};
  const brokerCalls: ObjectValue[] = [];
  const wall = () => performance.timeOrigin + performance.now();
  let sequence = 0,
    stage = "startup";
  let owner: ResourceOwner | undefined, win: BrowserWindow | undefined;
  let composition: DesktopMainComposition | undefined;
  const off: Array<() => void> = [],
    ipcNames: string[] = [];
  let cleanup: ObjectValue | undefined;
  function observingLauncher(hooks: Parameters<typeof createDesktopLauncher>[0]): PluginLauncher {
    const launch = createDesktopLauncher({
      ...hooks,
      onOutput(plugin, line) {
        hooks.onOutput?.(plugin, line);
        logs.push(line);
      },
    });
    return async (plugin) => {
      assert.ok(plugin.channelOwner);
      owner = structuredClone(plugin.channelOwner);
      const originalOwner = owner;
      launches.push({ owner: originalOwner, at: wall() });
      const process = await launch(plugin);
      process.onExit((exit) => exits.push({ owner: originalOwner, at: wall(), exit }));
      const record = (direction: Wire["direction"], text: string) =>
        wire.push({
          direction,
          sequence: ++sequence,
          at: wall(),
          owner: originalOwner,
          message: object(JSON.parse(text)),
        });
      return {
        ...process,
        onMessage(listener) {
          return process.onMessage((text) => {
            record("plugin-host", text);
            listener(text);
          });
        },
        send(text) {
          record("host-plugin", text);
          process.send(text);
        },
      };
    };
  }
  function exchanges(method: string, direction: Wire["direction"] = "plugin-host", after = 0) {
    return wire
      .filter(
        (row) =>
          row.sequence > after && row.direction === direction && row.message.method === method,
      )
      .flatMap((request) => {
        const response = wire.find(
          (row) =>
            row.sequence > request.sequence &&
            row.direction !== direction &&
            row.message.id === request.message.id &&
            !row.message.method,
        );
        return response ? [{ request, response }] : [];
      });
  }
  const success = (row: ReturnType<typeof exchanges>[number]) =>
    object(row.response.message.result).ok === true;
  const primary = startPrimary(
    app,
    async (profile) => {
      try {
        const launch = await resolveBuiltinLaunch({
          sourceKey: "builtin:kobrixa.sensor-lab",
          pluginId: "kobrixa.sensor-lab",
          slug: "sensor-lab",
          packaged: false,
          appPath: root,
          buildRoot: root,
        });
        const leaf = await validateBuiltinLeaf(launch.packageRoot, launch.pluginId);
        const builtins = [
          ...BUILTIN_PLUGIN_SOURCES,
          {
            kind: "builtin" as const,
            policy: "optional" as const,
            manifest: leaf.manifest,
            resources: leaf.resources,
            launch,
          },
        ];
        // This fixture has no legacy writer. Preserve the durable importer barrier,
        // but never initialize/repair the original files or pretend to flush live work.
        const legacy = Object.freeze({
          freezeAdmission() {},
          async settleMigration() {},
        });
        legacy.freezeAdmission();
        gate.push({ phase: "constructed-frozen", writer: "retired", at: wall() });
        const authority = new AuthorityContexts(profile.hostEpoch);
        win = new BrowserWindow({
          width: 1100,
          height: 900,
          show: true,
          webPreferences: {
            preload: path.join(root, "preload.cjs"),
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
          },
        });
        const window = win,
          sender = window.webContents.id;
        const document = authority.open(sender);
        authority.report(sender, {
          document,
          sequence: 1,
          state: "local",
          roomId: null,
          connected: true,
          synced: true,
          role: null,
          isHolder: true,
        });
        const scope = () => {
          const p = authority.core(sender, "recovery");
          return { hostEpoch: p.hostEpoch, workbenchInstance: p.workbenchInstance };
        };
        const currentScope: DesktopMainCompositionInput["currentScope"] = (candidate) =>
          !window.isDestroyed() &&
          candidate.hostEpoch === scope().hostEpoch &&
          candidate.workbenchInstance === scope().workbenchInstance;
        const actions = createCoreActionLedger({
          now: () => performance.now(),
          current: currentScope,
        });
        const journal = createJournal(
          createJournalFilesystem(await realpath(app.getPath("userData"))),
          profile,
        );
        await journal.load();
        const now = persistenceClock("node-performance");
        composition = await composeDesktopMain(
          {
            createFoundation: (options) =>
              createDesktopFoundation({
                ...options,
                providerFactory: (catalog) =>
                  createFakeDeviceProvider({ catalog, now: options.now }).provider,
              }),
            persistenceClockKind: "node-performance",
            foundationOptions: {
              profile,
              authority,
              journal,
              coreActions: actions,
              now,
              hasPermission: (p, permission) =>
                p.kind === "core"
                  ? currentScope(p) &&
                    ["devices.read", "devices.connect", "devices.control"].includes(permission)
                  : p.owner.sourceKey === launch.sourceKey &&
                    !!leaf.manifest.permissions?.includes(permission),
              requirements: (p) =>
                p.sourceKey === launch.sourceKey ? (leaf.manifest.requires?.devices ?? []) : null,
              connectionPolicy: () => ({
                wifiConnectTimeoutMs: 10_000,
                wifiHandshakeTimeoutMs: 5_000,
                usbAutoReconnect: false,
                usbRetryInterval: 2000,
                usbRetryLimit: 3,
              }),
              operationGate: () => ({ ok: true, value: null }),
            },
            plugins: {
              userData: app.getPath("userData"),
              builtins,
              locale: "en",
              commandLine: { developmentDirectories: [], safeMode: false },
              dialogs: {
                confirmDeveloperMode: async () => false,
                chooseFolder: async () => undefined,
                confirmLink: async () => false,
                confirmUnlink: async () => false,
                choosePython: async () => undefined,
              },
              launcher: observingLauncher,
            },
            principal: (p) => authority.plugin(sender, p),
            scope,
            currentScope,
            legacyFlush: async () => {},
            legacyLabWriter: {
              sourceKey: launch.sourceKey,
              freezeAdmission() {
                legacy.freezeAdmission();
                gate.push({ phase: "gate-freeze", at: wall() });
              },
              async settled() {
                await legacy.settleMigration();
                gate.push({ phase: "gate-settled", at: wall() });
              },
            },
            report: (error) => failures.push(String(error)),
          },
          { worker: { entry: path.join(root, "persistence-worker.cjs"), control() {} } },
        );
        if (restartPhase)
          Object.assign(restart, {
            profile: await realpath(app.getPath("userData")),
            scope: scope(),
          });
        const live = composition,
          ui = desktopUi(live),
          handles = desktopFoundationTestHandles(live);
        assert.equal(handles.recovery, "ready");
        assert.equal(handles.profile, handles.persistenceProfile);
        const broker = live.foundation.broker;
        const originalRequest = broker.request.bind(broker);
        broker.request = (principal, method, params, signal) => {
          if (method !== "devices/recording/release")
            return originalRequest(principal, method, params, signal);
          const call: ObjectValue = {
            principal: structuredClone(principal),
            method,
            params: structuredClone(params),
            at: wall(),
          };
          brokerCalls.push(call);
          const result = originalRequest(principal, method, params, signal);
          void result.then(
            (reply) => {
              call.result = structuredClone(reply);
            },
            (error) => {
              call.error = String(error);
            },
          );
          return result;
        };
        off.push(() => {
          broker.request = originalRequest;
        });
        const participant = handles.host.participant,
          originalDrain = participant.drain;
        participant.drain = function (offer, dispatch) {
          const row: (typeof drains)[number] = { offer: structuredClone(offer), at: wall() };
          drains.push(row);
          return originalDrain.call(this, offer, dispatch).then((report) => {
            row.report = structuredClone(report);
            row.finishedAt = wall();
            return report;
          });
        };
        off.push(() => {
          participant.drain = originalDrain;
        });
        const trusted = (event: { sender: { id: number }; senderFrame: unknown }) =>
          !window.isDestroyed() && trustedWorkbench(event, window.webContents);
        const handle: IpcHandle = (name, action) => {
          ipcNames.push(name);
          ipcMain.handle(name, (...args: Parameters<typeof action>) => {
            assert.ok(trusted(args[0]));
            const row: ObjectValue = {
              channel: name,
              at: wall(),
              sequence: ++sequence,
              args: args.slice(1),
            };
            ipc.push(row);
            const result = action(...args);
            void Promise.resolve(result).then(
              (result) => {
                row.result = result;
                row.finishedAt = wall();
                row.finishedSequence = ++sequence;
              },
              (error) => {
                row.error = String(error);
                row.finishedAt = wall();
                row.finishedSequence = ++sequence;
              },
            );
            return result;
          });
        };
        registerUiIpc({ handle, bridge: ui.bridge, trusted });
        const send = (channel: string, event: unknown) => {
          if (!window.isDestroyed()) window.webContents.send(channel, event);
        };
        off.push(registerUiEventIpc({ handle, bridge: ui.bridge, trusted, send }));
        const recovery = new CoreRecovery({
          scope,
          now: () => performance.now(),
          actions,
          entries: createRecoveryEntries({
            device: live.foundation.broker.recovery,
            sessions: async () => {
              const result = await live.foundation.broker.request(
                authority.core(sender, "recovery"),
                "devices/list",
                {},
                new AbortController().signal,
              );
              assert.ok(result.ok);
              return result.value.sessions;
            },
            processes: () => live.plugins.state().plugins,
            confirmDevice: async () => false,
          }),
          openDetail() {
            throw new Error("Recovery detail is outside this happy-path harness");
          },
        });
        off.push(
          registerCoreRecoveryIpc(handle, recovery, () => send("plugins:recovery:changed", null)),
        );
        off.push(live.foundation.broker.recovery.subscribe(() => recovery.changed()));
        window.on("blur", () => ui.intent.dispose());
        window.on("hide", () => ui.intent.dispose());
        window.webContents.on("console-message", (detail) => {
          logs.push(`renderer:${detail.message}`);
          if (detail.message.startsWith("NATIVE_INPUT:"))
            native.push({ ...object(JSON.parse(detail.message.slice(13))), sequence: ++sequence });
        });
        window.webContents.on("render-process-gone", (_, detail) =>
          failures.push(`Renderer exited early: ${JSON.stringify(detail)}`),
        );
        if (restartPhase !== "2")
          accepted(
            await live.foundation.broker.request(
              authority.core(sender, "recovery"),
              "devices/connect",
              {
                target: {
                  kind: "wifi-address",
                  providerId: "kobrixa.device-ev3",
                  address: "127.0.0.1",
                },
              },
              new AbortController().signal,
            ),
          );
        await window.loadFile(path.join(root, "renderer/index.html"));
        window.show();
        window.focus();
        window.webContents.focus();
        await until(() => window.isFocused(), "native focus");
        const js = <T>(source: string) =>
          window.webContents.executeJavaScript(source) as Promise<T>;
        const click = async (selector: string, text?: string) => {
          const find = `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e => ${text === undefined ? "true" : `e.textContent.trim() === ${JSON.stringify(text)}`})`;
          await until(
            () =>
              js<boolean>(
                `(() => { const e=${find}; if(!e || e.disabled) return false; e.scrollIntoView({block:'center'}); return true; })()`,
              ),
            `enabled target ${selector} ${text ?? ""}`,
          );
          await pause(100);
          const bounds = await js<{
            x: number;
            y: number;
            targetId: number;
            ariaLabel: string | null;
          }>(
            `(() => { const e=${find}; const r=e.getBoundingClientRect(); if(e.disabled || r.width<=0 || r.height<=0) throw Error('Target unavailable'); return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2),targetId:window.labNativeTargetId(e),ariaLabel:e.getAttribute("aria-label")}; })()`,
          );
          checkpoints[`input-${sequence}`] = {
            stage,
            selector,
            text,
            at: wall(),
            targetId: bounds.targetId,
            ariaLabel: bounds.ariaLabel,
          };
          for (const type of ["mouseDown", "mouseUp"] as const) {
            window.webContents.sendInputEvent({
              type,
              x: bounds.x,
              y: bounds.y,
              button: "left",
              clickCount: 1,
            });
            await pause(30);
          }
        };
        const state = () => {
          if (!owner) return;
          const binding = ui.states.instances(owner).find((b) => b.kind === "panel");
          if (!binding) return;
          const result = ui.states.state(owner, binding);
          return result.ok ? result.value : undefined;
        };
        const edit = async (key: string, value: string) => {
          await click(`[data-ui-node="${key}"] input`);
          // This isolated shell has no application Edit menu/accelerator.
          // Use Chromium's native editing command on the actually focused input;
          // do not set DOM values or synthesize DOM input events.
          window.webContents.selectAll();
          await until(
            () =>
              js<boolean>(
                `(() => { const e=document.activeElement; return e instanceof HTMLInputElement && e.selectionStart===0 && e.selectionEnd===e.value.length; })()`,
              ),
            `native selection ${key}`,
          );
          await window.webContents.insertText(value);
          await until(
            async () =>
              state()?.form[key] === value &&
              (await js<boolean>(`document.activeElement?.value === ${JSON.stringify(value)}`)),
            `canonical draft ${key}`,
          );
        };
        const commandReply = async (name: string, after: number, binding: UiBinding) => {
          const deadline = performance.now() + observationTimeout;
          const row = await until(
            () =>
              exchanges("command/invoke", "host-plugin", after).find(({ request }) => {
                const params = object(request.message.params);
                return (
                  params.command === `kobrixa.sensor-lab.${name}` &&
                  isDeepStrictEqual(object(params.context).binding, binding)
                );
              }),
            `reply to ${name}`,
          );
          if (success(row)) return row;
          // The SDK replies before the plugin publishes its diagnostic. Stop the
          // action here and spend only the remaining observation budget on that patch.
          const code = object(object(row.response.message.result).error).code;
          const label = `${name} failed (${code})`;
          checkpoints.commandFailure = {
            name,
            code,
            binding,
            request: row.request.sequence,
            reply: row.response.sequence,
            at: wall(),
          };
          const message = await until(
            () => {
              const panel = state();
              if (!panel || !isDeepStrictEqual(panel.binding, binding))
                throw Error(label + ": panel closed");
              return (
                exchanges("ui/patch", "plugin-host", row.request.sequence).find(
                  ({ request, response }) => {
                    const params = object(request.message.params),
                      fields = object(params.set);
                    return (
                      isDeepStrictEqual(params.binding, binding) &&
                      fields["has-error"] === true &&
                      typeof fields.error === "string" &&
                      fields.error.length > 0 &&
                      panel.data.error === fields.error &&
                      object(response.message.result).ok === true
                    );
                  },
                ) && panel.data.error
              );
            },
            label + ": no published panel error",
            Math.max(0, deadline - performance.now()),
          );
          object(checkpoints.commandFailure).panelError = message;
          throw Error(label + ": " + message);
        };
        const command = async (node: string, name = node) => {
          const before = sequence,
            binding = state()!.binding;
          await click(`[data-ui-node="${node}"] button`);
          return commandReply(name, before, binding);
        };
        type HistoryRow = { key: string; version: string; cells: string[] };
        const installedAfter = async (
          after: number,
          expected: readonly Pick<HistoryRow, "key" | "version">[],
          options: {
            maximum?: boolean;
            captureMaximum?: boolean;
            absent?: string;
            count?: number;
          } = {},
        ) =>
          until(
            async () => {
              const installed = await js<{
                binding: UiBinding;
                presentation: number;
                revisions: Record<string, number>;
                history?: HistoryRow[];
                chartSizes: number[];
                maximum?: ObjectValue;
              } | null>(`window.labLoad.installed(${options.captureMaximum === true})`);
              const panel = state();
              if (
                !panel ||
                !installed?.history ||
                !isDeepStrictEqual(installed.binding, panel.binding) ||
                installed.presentation !== panel.data.presentation ||
                panel.data["derived-form-revision"] !== panel.formRevision ||
                expected.some(
                  (e) =>
                    !installed.history!.some(
                      (row) => row.key === e.key && row.version === e.version,
                    ),
                ) ||
                (options.count !== undefined && installed.history.length !== options.count) ||
                installed.history.some((row) => row.key === options.absent)
              )
                return;
              const began = wire.find(
                (row) =>
                  row.sequence > after &&
                  row.direction === "plugin-host" &&
                  row.message.method === "ui/dataBegin" &&
                  object(row.message.params).dataset === "chart0" &&
                  object(row.message.params).presentation === installed.presentation &&
                  isDeepStrictEqual(object(row.message.params).binding, panel.binding),
              );
              if (!began) return;
              const ids = options.maximum
                ? ["history", "chart0", "chart1", "chart2", "chart3"]
                : ["history"];
              const confirmed = exchanges("ui/dataSnapshot", "plugin-host", began.sequence).some(
                (row) => {
                  if (
                    !success(row) ||
                    !isDeepStrictEqual(object(row.request.message.params).binding, panel.binding)
                  )
                    return false;
                  const metadata = accepted(row.response.message.result).datasets as ObjectValue[];
                  return ids.every((id) =>
                    metadata.some(
                      (m) =>
                        m.dataset === id &&
                        m.presentation === installed.presentation &&
                        m.revision === installed.revisions[id],
                    ),
                  );
                },
              );
              if (
                confirmed &&
                (!options.maximum ||
                  (installed.chartSizes.length === 4 &&
                    installed.chartSizes.every((n) => n === 1600)))
              )
                return installed;
            },
            options.maximum
              ? "four installed charts from the comparison publication"
              : "refreshed history installed on the current binding",
          );
        const rowAction = async (
          row: HistoryRow,
          minimumRevision: number,
          label: string,
          name: string,
        ) => {
          const before = sequence,
            binding = state()!.binding;
          await click(
            `[data-ui-node="history"] button[aria-label=${JSON.stringify(`${label}: ${row.key}`)}]`,
          );
          if (label === "Delete") await click('[role="dialog"] button', "Delete");
          const result = await commandReply(name, before, binding);
          const args = object(object(result.request.message.params).arguments);
          assert.ok(
            typeof args.dataset === "number" && args.dataset >= minimumRevision,
            "row command must use the installed history revision or a newer one",
          );
          assert.equal(args.key, row.key);
          assert.equal(args.revision, row.version);
          if (label === "Delete") {
            // Confirmation dispatches a command; the generic modal stays open until Close.
            // A successful plugin reply is not evidence that its backdrop is gone.
            await click('[role="dialog"] button', "Close");
            await until(
              () => js(`!document.querySelector('[role="dialog"]')`),
              `${name} dialog closed`,
            );
          }
          return result.response.sequence;
        };
        const name = "W15 background 3600 frames";
        const startRecording = async (reopened = false) => {
          const named = async () =>
            state()?.form["recording-name"] === name &&
            (await js<boolean>(
              `document.querySelector('[data-ui-node="recording-name"] input')?.value === ${JSON.stringify(name)}`,
            ));
          if (reopened || !(await named())) await edit("recording-name", name);
          await until(named, "recording name in input and canonical form");
          const start = await command("start");
          const after = start.request.sequence;
          const reserve = await until(
            () => exchanges("devices/recording/reserve", "plugin-host", after).find(success),
            "fresh recording reservation",
          );
          const value = accepted(reserve.response.message.result);
          const reservation = object(value.reservation);
          assert.equal(object(value.firstFrame).sequence, reservation.firstSequence);
          const registration = await until(
            () =>
              exchanges(
                "storage/registerCheckpoint",
                "plugin-host",
                reserve.response.sequence,
              ).find(
                (row) =>
                  success(row) &&
                  object(row.request.message.params).reservation === reservation.reservationId,
              ),
            "matching checkpoint registration",
          );
          await until(
            () =>
              exchanges(
                "devices/recording/read",
                "plugin-host",
                registration.response.sequence,
              ).some(
                (row) =>
                  success(row) &&
                  object(row.request.message.params).reservationId === reservation.reservationId,
              ),
            "read from new reservation",
          );
          return {
            reservationId: reservation.reservationId,
            id: object(registration.request.message.params).id,
            checkpoint: accepted(registration.response.message.result).checkpoint,
          };
        };
        stage = "open";
        await click('.plugin-tools-pane [role="tabpanel"] > button', "Open");
        await until(() => state(), "original panel snapshot");
        checkpoints.open = { at: wall(), state: state(), owner };
        stage = "source-selection";
        await command("select-current");
        const beforeSelect = sequence;
        await click('[data-ui-node="available"] tbody button');
        await until(
          () =>
            exchanges("command/invoke", "host-plugin").find(
              (r) =>
                r.request.sequence > beforeSelect &&
                object(r.request.message.params).command === "kobrixa.sensor-lab.select-channel" &&
                success(r),
            ),
          "select channel",
        );
        stage = "start";
        let recording = await startRecording();
        checkpoints.started = { at: wall(), sequence, state: state() };
        stage = "background-close";
        await click('[data-close-contribution="true"]');
        await until(() => !state(), "panel removed while process stays alive");
        await pause(650);
        assert.equal(exits.length, 0);
        checkpoints.background = {
          at: wall(),
          sequence,
          owner,
          launchCount: launches.length,
          exitCount: exits.length,
        };
        stage = "reopen-history";
        await click('.plugin-tools-pane [role="tabpanel"] > button', "Open");
        await until(() => state(), "reopened panel");
        checkpoints.reopened = { at: wall(), state: state() };
        const refresh = await command("refresh");
        stage = "maximum-history";
        const initialPage = await installedAfter(refresh.response.sequence, [], { count: 50 });
        const history = initialPage.history!;
        checkpoints.historyRows = history;
        const originals = history
          .filter((row) => row.cells.some((cell) => cell.includes("W15 maximum")))
          .slice(0, 2);
        assert.equal(originals.length, 2, "Two original maximum recordings");
        assert.notEqual(originals[0]!.key, originals[1]!.key);
        const compareOriginals = async (beforeView: typeof initialPage, captureMaximum = false) => {
          const viewed = await rowAction(
            originals[0]!,
            beforeView.revisions.history!,
            "View",
            "view-record",
          );
          const beforeCompare = await installedAfter(viewed, originals);
          const compared = await rowAction(
            originals[1]!,
            beforeCompare.revisions.history!,
            "Compare",
            "compare-record",
          );
          return installedAfter(compared, originals, { maximum: true, captureMaximum });
        };
        checkpoints.maximum = (await compareOriginals(initialPage, true)).maximum;
        stage = "steady-load";
        checkpoints.steadyStart = wall();
        await js("window.labLoad.start()");
        const memory: ObjectValue[] = [];
        while (wall() - Number(checkpoints.steadyStart) < 60_000) {
          await click('[data-ui-node="calibrated"] input');
          await until(
            () =>
              js<boolean>(
                "window.labLoad.inspect().charts.every(c => c.entries.length === 1600) && window.labLoad.inspect().charts.length === 4",
              ),
            "maximum chart revision applied",
          );
          await click('[data-ui-node="chart0"] input[type="range"]');
          window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Left" });
          window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Left" });
          await click("#load-editor");
          window.webContents.sendInputEvent({ type: "keyDown", keyCode: "X" });
          window.webContents.sendInputEvent({ type: "char", keyCode: "x" });
          window.webContents.sendInputEvent({ type: "keyUp", keyCode: "X" });
          memory.push({
            at: wall(),
            main: process.memoryUsage(),
            processes: app.getAppMetrics(),
            bridge: diagnosticsFor(ui.bridge).snapshot(),
            renderer: await js("window.labLoad.inspect()"),
          });
          await pause(250);
        }
        checkpoints.steadyEnd = wall();
        checkpoints.memory = memory;
        checkpoints.measurements = await js("window.labLoad.finish()");
        // Independent Stop observations, each with maximum charts mounted and a
        // fresh real reservation; release and saved drain precede the next cycle.
        for (let repeat = 0; repeat < 20; repeat++) {
          const beforeDrain = drains.length,
            beforeStop = sequence;
          await click("#lab-status button", "Stop recording");
          const final = await until(
            () => {
              const drain = drains
                .slice(beforeDrain)
                .find(
                  (d) =>
                    d.offer.reason === "reservation-ended" &&
                    d.offer.checkpoints.some(
                      (c) =>
                        c.checkpoint === recording.checkpoint &&
                        c.record.id === recording.id &&
                        c.reservationEnd?.reservationId === recording.reservationId,
                    ),
                );
              if (!drain?.report) return;
              assert.equal(drain.report.state, "saved", "matched Stop must save its drain");
              assert.equal(drain.report.blocker, false);
              const stop = ipc.find(
                (r) =>
                  r.channel === "plugins:ui:interact" &&
                  Number(r.sequence) > beforeStop &&
                  object((r.args as unknown[])[0]).actionId === "stop",
              );
              if (!stop?.result) return;
              assert.equal(object(stop.result).ok, true, "successful core Stop");
              assert.ok(
                brokerCalls.some(
                  (r) =>
                    r.method === "devices/recording/release" &&
                    object(r.params).reservationId === recording.reservationId &&
                    Number(r.at) >= Number(stop.at) &&
                    Number(r.at) <= drain.at,
                ),
                "Stop released this reservation before its drain",
              );
              const saved = drain.report.records.find((r) => r.final && r.id === recording.id);
              assert.ok(saved?.committedRevision, "saved final record revision");
              const commit = exchanges("storage/commitWrite", "plugin-host", beforeStop).find(
                (row) =>
                  success(row) &&
                  object(row.request.message.params).drainToken === drain.offer.token,
              );
              assert.ok(commit, "original Stop final commit");
              const meta = object(accepted(commit.response.message.result).record);
              assert.equal(meta.checkpoint, "final");
              assert.equal(meta.id, recording.id);
              assert.equal(meta.revision, saved.committedRevision);
              return { key: saved.id, version: saved.committedRevision };
            },
            "loaded core Stop saved",
            25_000,
          );
          checkpoints[`stop-${repeat + 1}`] = {
            reservationId: recording.reservationId,
            checkpoint: recording.checkpoint,
            record: final,
          };
          await command("live");
          const refreshed = await command("refresh");
          const page = await installedAfter(refreshed.response.sequence, [final]);
          const shortRecord = page.history!.find(
            (row) => row.key === final.key && row.cells.includes(name),
          );
          assert.ok(shortRecord, "Original short recording history row");
          const deleted = await rowAction(
            shortRecord,
            page.revisions.history!,
            "Delete",
            "delete-history",
          );
          assert.ok(
            exchanges("storage/delete", "plugin-host", refreshed.response.sequence).some(
              (row) =>
                success(row) &&
                object(row.request.message.params).id === final.key &&
                object(row.request.message.params).expectedRevision === final.version,
            ),
            "matching successful storage delete",
          );
          await installedAfter(deleted, originals, { absent: final.key });
          recording = await startRecording(repeat === 0);
          if (repeat < 19) {
            const refreshed = await command("refresh");
            await compareOriginals(await installedAfter(refreshed.response.sequence, originals));
          }
        }
        const reserve = exchanges("devices/recording/reserve").filter(success).at(-1)!;
        const reservationId = object(
          accepted(reserve.response.message.result).reservation,
        ).reservationId;
        await click('[data-close-contribution="true"]');
        stage = "background-3600";
        // Full recording uses real broker cadence, never an accelerated clock.
        await until(
          () => {
            const frames = exchanges("devices/recording/read")
              .filter(
                (row) =>
                  success(row) &&
                  object(row.request.message.params).reservationId === reservationId,
              )
              .flatMap((row) => accepted(row.response.message.result).frames as ObjectValue[]);
            checkpoints.backgroundFrames = new Set(frames.map((frame) => frame.sequence)).size;
            return Number(checkpoints.backgroundFrames) >= 3599;
          },
          "3600 original frames including reservation firstFrame",
          2_100_000,
        );
        await until(
          () =>
            exchanges("storage/commitWrite").some(
              (row) =>
                success(row) &&
                row.request.sequence > reserve.request.sequence &&
                object(accepted(row.response.message.result).record).checkpoint === "final",
            ),
          "3600-frame automatic final save",
          25_000,
        );
        stage = "cleanup";
        await live.dispose();
        await until(() => exits.length === launches.length, "original SDK exits");
        cleanup = {
          bridge: diagnosticsFor(ui.bridge).snapshot(),
          worker: workerDiagnostics(handles.backend).snapshot(),
          workers: persistenceWorkerCount(handles.backend),
        };
        assert.equal(cleanup.workers, 0);
        for (const counters of [cleanup.bridge, cleanup.worker])
          for (const [key, value] of Object.entries(object(counters)))
            assert.equal(value, 0, `cleanup ${key}`);
        assert.deepEqual(failures, []);
        stage = "complete";
      } catch (error) {
        failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
        if (composition)
          await composition.dispose().catch((error) => failures.push(`cleanup: ${String(error)}`));
      } finally {
        for (const unsubscribe of off.reverse()) unsubscribe();
        for (const name of ipcNames) ipcMain.removeHandler(name);
        await writeFile(
          output,
          JSON.stringify(
            {
              schema: 1,
              ...(restartPhase ? { restart } : {}),
              stage,
              versions: process.versions,
              wire,
              ipc,
              native,
              launches,
              exits,
              gate,
              brokerCalls,
              drains,
              checkpoints,
              cleanup,
              failures,
              logs,
            },
            null,
            2,
          ),
        );
        if (restartPhase && stage === "complete") {
          win?.webContents.session.flushStorageData();
          app.quit();
        } else {
          if (win && !win.isDestroyed()) win.destroy();
          app.exit(stage === "complete" ? 0 : 1);
        }
      }
    },
    () => {
      if (!win || win.isDestroyed()) return false;
      win.focus();
      return true;
    },
  );
  assert.ok(primary, "Isolated profile primary lock unavailable");
  void primary.ready.catch(async (error) => {
    await writeFile(output, JSON.stringify({ stage, failures: [String(error)] }));
    app.exit(1);
  });
}
