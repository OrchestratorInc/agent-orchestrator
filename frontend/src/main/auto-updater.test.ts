// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { EventEmitter } from "node:events";
import semver from "semver";
import { CancellationToken } from "builder-util-runtime";
import nodePath from "node:path";
import { requestDesktopShutdown } from "./desktop-shutdown";

type UpdateSettings = {
  enabled: boolean;
  channel: "latest" | "nightly" | "rc";
  nightlyAck: boolean;
  feature: { pr: number } | null;
  macDifferentialUpdates?: boolean;
  rcReturnChannel?: "latest" | "nightly";
};

type UpdateSettingsReader = ReturnType<
  typeof vi.fn<() => Promise<UpdateSettings>>
>;
type UpdaterEventHandler = (...args: any[]) => void;

type ImportOptions = {
  nativeReadyManually?: boolean;
  reconcileFeaturePin?: (
    settings: UpdateSettings,
  ) => Promise<{ settings: UpdateSettings; cleared: boolean }>;
  isPackaged?: boolean;
  rolloutReady?: boolean;
  version?: string;
};

type AutoUpdaterMock = {
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
  checkForUpdates: ReturnType<typeof vi.fn>;
  downloadUpdate: ReturnType<typeof vi.fn>;
  quitAndInstall: ReturnType<typeof vi.fn>;
  setFeedURL: ReturnType<typeof vi.fn>;
  channel: string;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  disableDifferentialDownload: boolean;
  logger: {
    info: (message: unknown, ...args: unknown[]) => void;
    warn: (message: unknown, ...args: unknown[]) => void;
    error: (message: unknown, ...args: unknown[]) => void;
    debug: (message: unknown, ...args: unknown[]) => void;
  };
  httpExecutor: { request: ReturnType<typeof vi.fn<(options: object, token?: CancellationToken) => Promise<string | null>>> };
  // electron-updater keeps its cached pending download behind this protected
  // member; the install-rejection path clears it through the same name.
  downloadedUpdateHelper: { clear: ReturnType<typeof vi.fn> };
};

function createAutoUpdaterMock(): AutoUpdaterMock {
  return {
    on: vi.fn(),
    off: vi.fn(),
    checkForUpdates: vi.fn(() => Promise.resolve()),
    downloadUpdate: vi.fn(() => Promise.resolve()),
    quitAndInstall: vi.fn(),
    setFeedURL: vi.fn(),
    channel: "",
    allowPrerelease: false,
    allowDowngrade: false,
    autoDownload: false,
    autoInstallOnAppQuit: false,
    disableDifferentialDownload: false,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    httpExecutor: { request: vi.fn(async () => null) },
    downloadedUpdateHelper: { clear: vi.fn(() => Promise.resolve()) },
  };
}

// The module persists staged provenance beside the update settings, and that
// write is fire-and-forget: on a shared state dir a write from one test could
// land after the next test's cleanup. One fresh directory per test removes the
// race outright rather than trying to time it. A write from the test's own
// module can still land while its directory is being removed, so the removal
// retries rather than failing the run on ENOTEMPTY.
let stateDir = "";
const hostPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "linux" });
  stateDir = mkdtempSync(nodePath.join(os.tmpdir(), "ao-updater-state-"));
});
afterEach(() => {
  Object.defineProperty(process, "platform", hostPlatform);
  rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
});

/** Alias kept for readability: a re-import is a simulated relaunch. */
const importAutoUpdaterKeepingStagedFile = importAutoUpdater;
describe("macOS differential update policy", () => {
  let restorePlatform: () => void;
  beforeEach(() => { restorePlatform = stubProcess("darwin", process.execPath); });
  afterEach(() => { restorePlatform(); vi.restoreAllMocks(); });
  const nightly: UpdateSettings = { enabled: true, channel: "nightly", nightlyAck: true, feature: null, macDifferentialUpdates: true };

  it.each([["win32", false], ["linux", true]] as const)("starts %s with differential download disabled=%s", async (platform, disabled) => {
    const restore = stubProcess(platform, process.execPath);
    try {
      const { autoUpdater } = await importAutoUpdater(nightly);
      // Linux feeds never carry blockMapSize (scripts/feed.mjs), so the
      // AppImage differential path can only fail; Windows uses its sidecar.
      expect(autoUpdater.disableDifferentialDownload).toBe(disabled);
    } finally { restore(); }
  });

  it.each(["win32", "linux"] as const)("preserves %s differential policy across updater operations", async platform => {
    const restore = stubProcess(platform, process.execPath);
    try {
      const { module, autoUpdater } = await importAutoUpdater(nightly);
      expect(autoUpdater.disableDifferentialDownload).toBe(platform === "linux");
      for (const disabled of [false, true]) {
        autoUpdater.disableDifferentialDownload = disabled;
        await module.setMacDifferentialUpdates(stateDir, true);
        await module.startAutoUpdates(stateDir);
        await module.checkForUpdatesNow(stateDir);
        await module.downloadUpdateNow();
        await module.setMacDifferentialUpdates(stateDir, false);
        expect(autoUpdater.disableDifferentialDownload).toBe(disabled);
      }
    } finally { restore(); }
  });

  it("keeps persisted opt-in disabled until renderer hydration", async () => {
    const { module, autoUpdater } = await importAutoUpdater(nightly);
    await module.startAutoUpdates(stateDir);
    expect(autoUpdater.disableDifferentialDownload).toBe(true);
    await module.setMacDifferentialUpdates(stateDir, true);
    expect(autoUpdater.disableDifferentialDownload).toBe(false);
  });

  it("preserves the Developer Mode mirror across stale settings writes and checks", async () => {
    const { module, autoUpdater, readUpdateSettings } = await importAutoUpdater(nightly);
    await module.setMacDifferentialUpdates(stateDir, true);
    await module.setUpdateSettings(stateDir, { ...nightly, macDifferentialUpdates: false });
    expect((await readUpdateSettings()).macDifferentialUpdates).toBe(true);
    await module.setMacDifferentialUpdates(stateDir, false);
    await module.checkForUpdatesNow(stateDir, { settings: nightly });
    expect((await readUpdateSettings()).macDifferentialUpdates).toBe(false);
    expect(autoUpdater.disableDifferentialDownload).toBe(true);
  });

  it("re-applies policy for automatic, manual, pinned and return-home operations", async () => {
    const { module, autoUpdater } = await importAutoUpdater(nightly);
    await module.setMacDifferentialUpdates(stateDir, true);
    autoUpdater.disableDifferentialDownload = true;
    await module.startAutoUpdates(stateDir);
    expect(autoUpdater.disableDifferentialDownload).toBe(false);
    await module.setUpdateSettings(stateDir, { ...nightly, channel: "latest" });
    expect(autoUpdater.disableDifferentialDownload).toBe(true);
    await module.checkForUpdatesNow(stateDir, { settings: { ...nightly, feature: { pr: 3288 } } });
    expect(autoUpdater.disableDifferentialDownload).toBe(true);
    await module.returnToHome(stateDir);
    expect(autoUpdater.disableDifferentialDownload).toBe(false);
    autoUpdater.disableDifferentialDownload = true;
    await module.downloadUpdateNow();
    expect(autoUpdater.disableDifferentialDownload).toBe(false);
  });

  it("disables immediately while an updater operation is still in flight", async () => {
    const { module, autoUpdater, updaterEvents, telemetryMessages } = await importAutoUpdater(nightly);
    await module.setMacDifferentialUpdates(stateDir, true);
    const blocked = deferred();
    autoUpdater.checkForUpdates.mockReturnValueOnce(blocked.promise);
    const check = module.checkForUpdatesNow(stateDir);
    await flushMicrotasks();
    updaterEvents.get("update-available")?.({ version: "2.0.0" });
    const off = module.setMacDifferentialUpdates(stateDir, false);
    expect(autoUpdater.disableDifferentialDownload).toBe(true);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    expect(telemetryMessages().at(-1)?.payload).toMatchObject({ differential_eligible: true });
    blocked.resolve();
    await Promise.all([check, off]);
    await module.downloadUpdateNow();
    expect(autoUpdater.disableDifferentialDownload).toBe(true);
  });

  it("omits unavailable progress metrics and sanitizes dependency logs", async () => {
    const { module, autoUpdater, updaterEvents, statusMessages, telemetryMessages } = await importAutoUpdater(nightly);
    const base = autoUpdater.logger;
    await module.checkForUpdatesNow(stateDir);
    autoUpdater.logger.info("Download block maps (old: https://user:secret@host/old?token=secret)");
    autoUpdater.logger.error("Cannot download differentially, fallback to full download: https://host?token=secret");
    updaterEvents.get("download-progress")?.({ percent: 10 });
    expect(statusMessages().at(-1)?.payload).not.toHaveProperty("transferred");
    expect(statusMessages().at(-1)?.payload).not.toHaveProperty("total");
    expect(statusMessages().at(-1)?.payload).not.toHaveProperty("bytesPerSecond");
    updaterEvents.get("error")?.(new Error("checksum mismatch"));
    expect(telemetryMessages().at(-1)?.payload).toMatchObject({ transfer_mode: "differential", fallback: true });
    expect(JSON.stringify(base)).not.toContain("secret");
    expect(JSON.stringify([vi.mocked(base.info).mock.calls, vi.mocked(base.error).mock.calls, vi.mocked(base.warn).mock.calls])).not.toContain("secret");
  });

  it("keeps production downloads full-only even after Developer Mode hydration", async () => {
    const production = await vi.importActual<{ default: { enabled: boolean } }>("../../scripts/mac-differential-rollout.json");
    expect(production.default.enabled).toBe(false);
    const { module, autoUpdater } = await importAutoUpdater(nightly, { rolloutReady: production.default.enabled });
    const stockLogger = autoUpdater.logger;
    await module.setMacDifferentialUpdates(stateDir, true);
    await module.checkForUpdatesNow(stateDir);
    await module.downloadUpdateNow();
    expect(autoUpdater.disableDifferentialDownload).toBe(true);
    expect(autoUpdater.logger).toBe(stockLogger);
  });

  it("starts fail-closed before settings hydration", async () => {
    const { autoUpdater } = await importAutoUpdater();

    expect(autoUpdater.disableDifferentialDownload).toBe(true);
  });

  it("reports differential fallback and real transfer progress without signed URLs", async () => {
    const { module, autoUpdater, updaterEvents, telemetryMessages, statusMessages } =
      await importAutoUpdater({
        enabled: true,
        channel: "nightly",
        nightlyAck: true,
        feature: null,
        macDifferentialUpdates: true,
      });
    await module.setMacDifferentialUpdates(stateDir, true);
    module.applyUpdaterPolicy(
      {
        enabled: true,
        channel: "nightly",
        nightlyAck: true,
        feature: null,
        macDifferentialUpdates: true,
      },
      "darwin",
    );
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-available")?.({
      version: "1.2.3",
      files: [
        { url: "AO-darwin-arm64.zip", size: 1000 },
        { url: "AO-darwin-x64.zip", size: 1000 },
      ],
    });
    autoUpdater.logger.info("Differential download: https://example.test/AO.zip?token=secret");
    autoUpdater.logger.error("Cannot download differentially, fallback to full download: checksum mismatch");
    updaterEvents.get("download-progress")?.({
      percent: 25,
      transferred: 250,
      total: 1000,
      bytesPerSecond: 125,
    });
    updaterEvents.get("update-downloaded")?.({ version: "1.2.3" });

    expect(statusMessages().map(message => message.payload)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: "downloading",
          transferred: 250,
          total: 1000,
          bytesPerSecond: 125,
        }),
      ]),
    );
    expect(telemetryMessages().at(-1)?.payload).toMatchObject({
      event: "ao.updates.downloaded",
      transfer_mode: "differential",
      fallback: true,
      transferred_bytes: 250,
      target_bytes: 1000,
      to_version: "1.2.3",
    });
    expect(JSON.stringify(telemetryMessages())).not.toContain("secret");
  });

  it("enables only macOS Nightly Developer Mode without a feature pin", async () => {
    const { module, autoUpdater } = await importAutoUpdater();

    await module.setMacDifferentialUpdates(stateDir, true);
    module.applyUpdaterPolicy(
      {
        enabled: true,
        channel: "nightly",
        nightlyAck: true,
        feature: null,
        macDifferentialUpdates: true,
      },
      "darwin",
    );
    expect(autoUpdater.disableDifferentialDownload).toBe(false);

    module.applyUpdaterPolicy(
      {
        enabled: true,
        channel: "nightly",
        nightlyAck: true,
        feature: { pr: 3288 },
        macDifferentialUpdates: true,
      },
      "darwin",
    );
    expect(autoUpdater.disableDifferentialDownload).toBe(true);
  });

  it("re-applies fail-closed policy before a manual download", async () => {
    const { module, autoUpdater } = await importAutoUpdater({
      enabled: true,
      channel: "latest",
      nightlyAck: false,
      feature: null,
      macDifferentialUpdates: true,
    });
    await module.checkForUpdatesNow(stateDir);
    autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
    autoUpdater.disableDifferentialDownload = false;

    await module.downloadUpdateNow();

    expect(autoUpdater.disableDifferentialDownload).toBe(true);
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
  });
});

async function importAutoUpdater(
  settings: UpdateSettings | UpdateSettingsReader = {
    enabled: true,
    channel: "latest",
    nightlyAck: false,
    feature: null,
  },
  options: ImportOptions = {},
) {
  vi.resetModules();
  const updaterEvents = new Map<string, UpdaterEventHandler>();
  class AppImageUpdater { installerPath?: string }
  const autoUpdater = Object.assign(new AppImageUpdater(), createAutoUpdaterMock());
  const powerMonitor = new EventEmitter();
  const appEvents = new EventEmitter();
  const nativeUpdaterEvents = new Map<string, UpdaterEventHandler>();
  const nativeAutoUpdater = new EventEmitter();
  // Record each native handler so a test can fire it directly with explicit
  // args (nativeUpdaterEvents.get), while emit()/listenerCount() still work for
  // the macOS restart tests.
  const nativeEmitterOn = nativeAutoUpdater.on.bind(nativeAutoUpdater);
  (nativeAutoUpdater as unknown as { on: (event: string, handler: UpdaterEventHandler) => unknown }).on = (
    event,
    handler,
  ) => {
    nativeUpdaterEvents.set(event, handler);
    return nativeEmitterOn(event, handler);
  };
  const startMacUpdateProgress = vi.fn(async () => ({ assertAlive: vi.fn(), fail: vi.fn(async () => undefined) }));
  const hasInFlightMacUpdateRestart = vi.fn(async () => false);
  vi.doMock("./mac-update-progress", () => ({ startMacUpdateProgress, hasInFlightMacUpdateRestart }));
  autoUpdater.on.mockImplementation(
    (event: string, handler: UpdaterEventHandler) => {
      updaterEvents.set(event, (...args: any[]) => {
        handler(...args);
        if (event === "update-downloaded" && !options.nativeReadyManually) nativeAutoUpdater.emit("update-downloaded");
      });
      return autoUpdater;
    },
  );
  const dialog = {
    showMessageBox: vi.fn(),
  };
  // Records what actually reaches renderers, by channel. Update telemetry rides
  // a channel separate from "updates:status" precisely so that suppressing a UI
  // status never suppresses its telemetry, and only a per-channel view can tell
  // those two apart.
  const sent: { channel: string; payload: unknown }[] = [];
  // The renderer is reached through the injected shell sink, never by walking
  // BrowserWindow.getAllWindows(): the AO shell is a BaseWindow hosting a
  // WebContentsView (#3750), so that registry is empty in the real app and
  // enumerating it silently dropped every push. Keeping the mock registry empty
  // here means every test in this file exercises the real delivery path.
  const rendererSend = vi.fn((channel: string, payload: unknown) => {
    sent.push({ channel, payload });
  });
  const BrowserWindow = {
    getAllWindows: vi.fn(() => [] as unknown[]),
  };
  const statusMessages = () => sent.filter((m) => m.channel === "updates:status");
  const telemetryMessages = () => sent.filter((m) => m.channel === "updates:telemetry");
  // Most tests exercise the proposed policy. A separate test locks down the
  // actual production release gate, which remains closed.
  vi.doMock("../../scripts/mac-differential-rollout.json", () => ({ default: { enabled: options.rolloutReady ?? true } }));
  vi.doMock("./mac-differential-v2-updater", () => ({
    MacDifferentialV2Updater: class { constructor() { return autoUpdater; } },
  }));
  vi.doMock("./verified-nsis-updater", () => ({
    VerifiedNsisUpdater: class { constructor() { return autoUpdater; } },
  }));
  vi.doMock("electron-updater", () => ({ autoUpdater, AppImageUpdater }));
  vi.doMock("electron", () => ({
    powerMonitor,
    autoUpdater: nativeAutoUpdater,
    app: {
      once: appEvents.once.bind(appEvents),
      quit: () => appEvents.emit("before-quit"),
      isPackaged: options.isPackaged ?? true,
      getVersion: () => options.version ?? "1.0.0",
    },
    BrowserWindow,
    dialog,
  }));
  let persisted = typeof settings === "function" ? undefined : settings;
  const readUpdateSettings =
    typeof settings === "function"
      ? settings
      : vi.fn(() => Promise.resolve(persisted!));
  const writeUpdateSettings = vi.fn<
    (_stateDir: string, settings: UpdateSettings) => Promise<void>
  >(async (_dir, next) => { persisted = next; });
  const updateUpdateSettings = vi.fn(
    async (
      _stateDir: string,
      update: (
        current: UpdateSettings,
      ) => UpdateSettings | Promise<UpdateSettings>,
    ) => {
      const current = await readUpdateSettings();
      const next = await update(current);
      if (next !== current) await writeUpdateSettings(_stateDir, next);
      return next;
    },
  );
  vi.doMock("./update-settings", () => ({
    readUpdateSettings,
    writeUpdateSettings,
    updateUpdateSettings,
    UPDATE_SETTINGS_FILE_NAME: "update-settings.json",
    macDifferentialUpdatesEnabled: ({ platform, settings }: {
      platform: NodeJS.Platform;
      settings: UpdateSettings;
    }) => platform === "darwin" && settings.channel === "nightly" && settings.feature === null && settings.macDifferentialUpdates === true,
  }));
  vi.doMock("./feature-builds", () => ({
    reconcileFeaturePin:
      options.reconcileFeaturePin ??
      ((current: UpdateSettings) =>
        Promise.resolve({ settings: current, cleared: false })),
  }));
  const module = await import("./auto-updater");
  module.setRendererSink(() => ({ send: rendererSend }));
  // The real probe reads the host volume, so a nearly full dev disk would trip
  // the staging preflight in tests that have nothing to do with disk space.
  module.__setStagingProbesForTesting({ stagingDiskIsFull: () => false });
  return {
    appEvents,
    powerMonitor,
    nativeAutoUpdater,
    startMacUpdateProgress,
    hasInFlightMacUpdateRestart,
    sent,
    rendererSend,
    statusMessages,
    telemetryMessages,
    module,
    autoUpdater,
    dialog,
    BrowserWindow,
    updaterEvents,
    nativeUpdaterEvents,
    readUpdateSettings,
    writeUpdateSettings,
    updateUpdateSettings,
  };
}

function latestInterval(setIntervalSpy: ReturnType<typeof vi.spyOn>): {
  callback: () => void;
  delay: number;
  timer: ReturnType<typeof setInterval>;
} {
  const calls = setIntervalSpy.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  const [callback, delay] = calls.at(-1) ?? [];
  expect(typeof callback).toBe("function");
  expect(typeof delay).toBe("number");
  const results = setIntervalSpy.mock.results;
  const timer = results.at(-1)?.value as ReturnType<typeof setInterval>;
  return { callback: callback as () => void, delay: delay as number, timer };
}

function intervalWithDelay(
  setIntervalSpy: ReturnType<typeof vi.spyOn>,
  delay: number,
): () => void {
  const calls = setIntervalSpy.mock.calls as Array<[() => void, number]>;
  const call = calls.find(([, candidateDelay]) => candidateDelay === delay);
  expect(call).toBeDefined();
  return call?.[0] as () => void;
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

// GitHub's 504 on /releases/latest as electron-updater reports it: the
// provider wraps the HttpError's stack, header block and HTML body inside
// "Cannot parse releases feed" (#5755).
function releasesFeedTimeout(): Error {
  const feed = "https://github.com/AgentWrapper/agent-orchestrator/releases/latest";
  const err = new Error(
    `Cannot parse releases feed: Error: Unable to find latest version on GitHub (${feed}), please ensure a production release exists: HttpError: 504 Gateway Time-out\n` +
      `"method: GET url: ${feed}\\n\\n<html><body>Gateway timeout</body></html>\\n"\n` +
      'Headers: {\n  "set-cookie": "_gh_sess=abc123; path=/; secure; HttpOnly"\n}\n' +
      "    at createHttpError (C:\\AO\\resources\\app.asar\\node_modules\\builder-util-runtime\\out\\httpExecutor.js:53:12),\n" +
      "XML:\n<feed></feed>",
  );
  return Object.assign(err, { code: "ERR_UPDATER_INVALID_RELEASE_FEED" });
}

describe("startAutoUpdates", () => {
  // stateDir comes from the per-test beforeEach above.

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("preserves a failed refresh when an older staged build's escalation completes", async () => {
    const h = await importAutoUpdater({ enabled: false, channel: "latest", nightlyAck: false, feature: null });
    await h.module.checkForUpdatesNow(stateDir);
    const escalation = deferred<UpdateSettings>();
    h.readUpdateSettings.mockReturnValueOnce(escalation.promise);
    h.updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    h.updaterEvents.get("update-available")?.({ version: "3.0.0" });
    h.autoUpdater.checkForUpdates.mockRejectedValueOnce(new Error("net::ERR_CONNECTION_RESET"));
    await h.module.downloadUpdateNow("failed-refresh");
    escalation.resolve({ enabled: false, channel: "latest", nightlyAck: false, feature: null });
    await flushMicrotasks();
    expect(h.module.getUpdateStatus()).toMatchObject({ state: "error", requestId: "failed-refresh", errorInfo: { phase: "download" } });
  });

  it("keeps a queued manual download alive when escalation completes", async () => {
    const h = await importAutoUpdater({ enabled: false, channel: "latest", nightlyAck: false, feature: null });
    await h.module.checkForUpdatesNow(stateDir);
    const escalation = deferred<UpdateSettings>();
    h.readUpdateSettings.mockReturnValueOnce(escalation.promise);
    h.updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    h.updaterEvents.get("update-available")?.({ version: "3.0.0" });
    const automatic = deferred<any>();
    h.autoUpdater.checkForUpdates.mockReturnValueOnce(automatic.promise);
    const check = h.module.startAutoUpdates(stateDir);
    await vi.waitFor(() => expect(h.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2));
    h.autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "3.0.0" } });
    const download = h.module.downloadUpdateNow();
    escalation.resolve({ enabled: false, channel: "latest", nightlyAck: false, feature: null });
    await flushMicrotasks();
    automatic.resolve({ isUpdateAvailable: true, updateInfo: { version: "3.0.0" } });
    await Promise.all([check, download]);
    expect(h.autoUpdater.downloadUpdate).toHaveBeenCalledOnce();
  });

  it("refreshes manual downloads on the selected feed and refuses stale offers when refresh fails or withdraws them", async () => {
    const resourcesPath = mkdtempSync(nodePath.join(os.tmpdir(), "ao-download-freshness-"));
    const original = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    writeFileSync(nodePath.join(resourcesPath, "app-update.yml"), "provider: github\nowner: OrchestratorInc\nrepo: agent-orchestrator\n");
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: resourcesPath });
    try {
      for (const selection of [
        { channel: "latest", feature: null, suffix: "" },
        { channel: "nightly", feature: null, suffix: "-nightly.1" },
        { channel: "rc", feature: null, suffix: "-rc.1" },
        { channel: "nightly", feature: { pr: 123 }, suffix: "-pr123.1" },
      ] as const) {
        let latest = `2.0.0${selection.suffix}`;
        const feedChannel = selection.feature ? "pr123" : selection.channel;
        vi.stubGlobal("fetch", vi.fn(async () => Response.json([
          { tag_name: `v${latest}`, draft: false, prerelease: selection.channel !== "latest",
            assets: [{ name: `${feedChannel}-linux.yml` }] },
        ])));
        const h = await importAutoUpdater({ enabled: false, channel: selection.channel, nightlyAck: true, feature: selection.feature });
        h.autoUpdater.checkForUpdates.mockImplementation(async () => {
          expect(h.autoUpdater.autoDownload).toBe(false);
          if (selection.channel !== "latest") {
            expect(h.autoUpdater.setFeedURL).toHaveBeenLastCalledWith(expect.objectContaining({
              provider: "generic", channel: feedChannel, url: expect.stringContaining(`/v${latest}`),
            }));
          }
          h.updaterEvents.get("update-available")?.({ version: latest });
          return { isUpdateAvailable: true, updateInfo: { version: latest } };
        });
        await h.module.checkForUpdatesNow(stateDir);
        latest = `3.0.0${selection.suffix}`;
        h.autoUpdater.downloadUpdate.mockImplementation(async () => {
          expect(h.module.getUpdateStatus()).toMatchObject({ state: "downloading", version: latest, requestId: "fresh-download" });
        });
        await h.module.downloadUpdateNow("fresh-download");
        expect(h.module.getUpdateStatus()).toMatchObject({ state: "downloading", version: latest });
        expect(h.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
        expect(h.autoUpdater.downloadUpdate).toHaveBeenCalledOnce();
        h.autoUpdater.checkForUpdates.mockRejectedValueOnce(new Error("net::ERR_CONNECTION_RESET"));
        h.updaterEvents.get("update-available")?.({ version: latest });
        await h.module.downloadUpdateNow("failed-refresh");
        expect(h.module.getUpdateStatus()).toMatchObject({ state: "error", requestId: "failed-refresh", errorInfo: { phase: "download" } });
        expect(h.autoUpdater.downloadUpdate).toHaveBeenCalledOnce();
        h.autoUpdater.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: false, updateInfo: { version: "1.0.0" } });
        await h.module.downloadUpdateNow("withdrawn");
        expect(h.module.getUpdateStatus()).toMatchObject({ state: "not-available", requestId: "withdrawn" });
        expect(h.autoUpdater.downloadUpdate).toHaveBeenCalledOnce();
        if (selection.channel === "nightly" && !selection.feature) {
          vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("nightly-linux.yml")
            ? new Response("important: true\n") : Response.json([{ tag_name: `v${latest}`, draft: false, prerelease: true, assets: [{ name: "nightly-linux.yml" }] }])));
          h.autoUpdater.downloadUpdate.mockImplementationOnce(async () => {
            h.updaterEvents.get("update-downloaded")?.({ version: latest });
          });
          await h.module.downloadUpdateNow("important-nightly");
          await vi.waitFor(() => expect(h.module.getUpdateStatus().staged?.escalated).toBe(true));
        }
        if (selection.channel === "rc") {
          vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("net::ERR_CONNECTION_RESET")));
          await h.module.downloadUpdateNow("rc-failure");
          expect(h.module.getUpdateStatus()).toMatchObject({ state: "error", errorInfo: { phase: "download" } });
          vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
          h.autoUpdater.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: false, updateInfo: { version: "1.0.0" } });
          await h.module.downloadUpdateNow("rc-empty");
          expect(h.module.getUpdateStatus().state).toBe("not-available");
        }
        if (selection.channel === "latest") {
          h.updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
          h.updaterEvents.get("update-available")?.({ version: "3.0.0" });
          h.autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
            h.updaterEvents.get("update-available")?.({ version: "1.5.0" });
            return { isUpdateAvailable: true, updateInfo: { version: "1.5.0" } };
          });
          await h.module.downloadUpdateNow("older-refresh");
          expect(h.module.getUpdateStatus()).toMatchObject({ state: "downloaded", version: "2.0.0" });
          expect(h.autoUpdater.downloadUpdate).toHaveBeenCalledOnce();
          h.autoUpdater.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
          h.autoUpdater.downloadUpdate.mockResolvedValueOnce(undefined);
          await h.module.downloadUpdateNow("same-version-recovery");
          expect(h.autoUpdater.downloadUpdate).toHaveBeenCalledTimes(2);
        }

      }
    } finally {
      if (original) Object.defineProperty(process, "resourcesPath", original);
      else Reflect.deleteProperty(process, "resourcesPath");
      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });

  it("retains the first non-404 nightly manifest failure and permits genuinely missing manifests to fall back", async () => {
    const { GitHubProvider } = await import("electron-updater/out/providers/GitHubProvider");
    const h = await importAutoUpdater({ enabled: false, channel: "nightly", nightlyAck: true, feature: null });
    const provider = new GitHubProvider(
      { provider: "github", owner: "OrchestratorInc", repo: "agent-orchestrator" },
      h.autoUpdater as any,
      { platform: "linux", executor: h.autoUpdater.httpExecutor as any, isUseMultipleRangeRequest: false },
    );
    const missing = Object.assign(new Error("404 Not Found"), { statusCode: 404 });
    let primaryError: Error = new Error("net::ERR_CONNECTION_RESET");
    let fallbackMissing = true;
    h.autoUpdater.httpExecutor.request.mockImplementation(async (options: any) => {
      if (options.path.endsWith(".atom")) return '<feed><entry><title>Nightly</title><link href="https://github.com/OrchestratorInc/agent-orchestrator/releases/tag/v2.0.0-nightly.1"/><content>Nightly</content></entry></feed>';
      if (/\/nightly-linux(?:-arm64)?\.yml$/.test(options.path)) throw primaryError;
      if (fallbackMissing) throw missing;
      return "version: 2.0.0-nightly.1\nfiles:\n  - url: nightly.AppImage\n    sha512: checksum\n";
    });
    h.autoUpdater.checkForUpdates.mockImplementation(async () => {
      try {
        const info = await provider.getLatestVersion();
        return { isUpdateAvailable: true, updateInfo: info };
      } catch (err) {
        h.updaterEvents.get("error")?.(err);
        throw err;
      }
    });
    await h.module.checkForUpdatesNow(stateDir);
    expect(h.module.getUpdateStatus()).toMatchObject({ state: "error", errorInfo: { kind: "unreachable" } });
    primaryError = Object.assign(new Error("503 Service Unavailable"), { statusCode: 503 });
    await h.module.checkForUpdatesNow(stateDir);
    expect(h.module.getUpdateStatus()).toMatchObject({ state: "error", errorInfo: { kind: "unavailable" } });
    primaryError = missing;
    fallbackMissing = false;
    await h.module.checkForUpdatesNow(stateDir);
    expect(h.module.getUpdateStatus()).toMatchObject({ state: "available", version: "2.0.0-nightly.1" });
  });

  it("recovers a macOS ShipIt missing-file failure instead of retaining a ready update", async () => {
    const restore = stubProcess("darwin", "/usr/local/bin/node");
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater } = await importAutoUpdater({ enabled: false, channel: "latest", nightlyAck: false, feature: null }, { nativeReadyManually: true });
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      await flushMicrotasks();
      const failure = new Error(
        "ditto: Could not lstat /Users/test/Library/Caches/dev.agent-orchestrator.desktop.ShipIt/update.abc/Agent Orchestrator.app/Contents/Resources/acp-runtime/node_modules/.bin/node-which: No such file or directory",
      );
      updaterEvents.get("error")?.(failure);
      nativeAutoUpdater.emit("error", failure);
      expect(module.getUpdateStatus()).toMatchObject({ state: "error", message: expect.stringContaining("prepare the update") });
      expect(module.getUpdateStatus().staged).toBeUndefined();
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/Check for updates/);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      // A check and an explicit download can retry the SAME release, without
      // touching ShipIt's files or deleting a cache concurrently with a download.
      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.1.0" } });
      await module.checkForUpdatesNow(stateDir);
      expect(module.getUpdateStatus().state).toBe("available");
      autoUpdater.downloadUpdate.mockImplementation(async () => {
        updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      });
      const retry = module.downloadUpdateNow();
      await flushMicrotasks();
      // A retry is not installable until the native updater finishes preparing it.
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      nativeAutoUpdater.emit("update-downloaded");
      await retry;
      expect(module.getUpdateStatus().staged?.version).toBe("2.1.0");
      await module.quitAndInstallUpdate();
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it("keeps native preparation failures visible during an automatic check and retries next time", async () => {
    const restore = stubProcess("darwin", "/usr/local/bin/node");
    try {
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
      await module.checkForUpdatesNow(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      const error = new Error("ditto: /cache/app.ShipIt/update.abc/AO.app/Contents/Resources/._app.asar__: No such file or directory");
      autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
        updaterEvents.get("checking-for-update")?.();
        updaterEvents.get("error")?.(error);
        throw error;
      });
      await module.startAutoUpdates(stateDir);
      expect(module.getUpdateStatus()).toMatchObject({ state: "error", message: expect.stringContaining("prepare the update") });
      expect(module.getUpdateStatus().staged).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const second = await importAutoUpdaterKeepingStagedFile();
      await second.module.startAutoUpdates(stateDir);
      expect(second.module.getUpdateStatus().staged).toBeUndefined();
      expect(second.autoUpdater.autoDownload).toBe(true);
    } finally {
      restore();
    }
  });

  it("handles a reject-only native failure before AO has recorded a staged build", async () => {
    const restore = stubProcess("darwin", "/usr/local/bin/node");
    try {
      const { module, autoUpdater } = await importAutoUpdater();
      await module.checkForUpdatesNow(stateDir);
      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
      autoUpdater.downloadUpdate.mockRejectedValue(new Error(
        "ditto: /cache/app.ShipIt/update.abc/AO.app/Contents/Resources/._app.asar__: No such file or directory",
      ));
      await module.downloadUpdateNow("failed-download");
      expect(module.getUpdateStatus()).toMatchObject({ state: "error", requestId: "failed-download", message: expect.stringContaining("prepare the update") });
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/Check for updates/);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("does not let an in-flight escalation check restore a failed installation", async () => {
    const restore = stubProcess("darwin", "/usr/local/bin/node");
    try {
      const { module, updaterEvents, readUpdateSettings } = await importAutoUpdater();
      await module.checkForUpdatesNow(stateDir);
      const pendingSettings = deferred<UpdateSettings>();
      readUpdateSettings.mockReturnValueOnce(pendingSettings.promise);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      updaterEvents.get("error")?.(new Error(
        "ditto: /cache/app.ShipIt/update.abc/AO.app/Contents/Resources/._app.asar__: No such file or directory",
      ));
      pendingSettings.resolve({ enabled: true, channel: "latest", nightlyAck: false, feature: null });
      await flushMicrotasks();
      expect(module.getUpdateStatus().state).toBe("error");
      expect(module.getUpdateStatus().staged).toBeUndefined();
    } finally {
      restore();
    }
  });

  it("preserves replacement provenance when staging immediately follows a failure", async () => {
    const restore = stubProcess("darwin", "/usr/local/bin/node");
    try {
      const { module, updaterEvents } = await importAutoUpdater();
      await module.checkForUpdatesNow(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      updaterEvents.get("error")?.(new Error(
        "ditto: /cache/app.ShipIt/update.abc/AO.app/Contents/Resources/._app.asar__: No such file or directory",
      ));
      updaterEvents.get("update-downloaded")?.({ version: "2.2.0" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const second = await importAutoUpdaterKeepingStagedFile();
      await second.module.startAutoUpdates(stateDir);
      expect(second.module.getUpdateStatus().staged?.version).toBe("2.2.0");
    } finally {
      restore();
    }
  });

  it.each(["download", "check", "return-home"])("allows retry after the previous %s rejects", async (operation) => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
      await module.checkForUpdatesNow(stateDir);
      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.2.0" } });
      const failure = new Error("ditto: /cache/app.ShipIt/update.abc/AO.app/Contents/Resources/._app.asar__: No such file or directory");
      autoUpdater.downloadUpdate.mockImplementation(async () => {
        updaterEvents.get("update-downloaded")?.({ version: "2.2.0" });
      });
      if (operation === "download") autoUpdater.downloadUpdate.mockRejectedValueOnce(failure);
      else autoUpdater.checkForUpdates.mockRejectedValueOnce(failure);
      const failed = operation === "download" ? module.downloadUpdateNow("failed")
        : operation === "check" ? module.checkForUpdatesNow(stateDir, { requestId: "failed" })
        : module.returnToHome(stateDir, "failed");
      await failed;
      await module.downloadUpdateNow("retry");
      expect(module.getUpdateStatus().staged?.version).toBe("2.2.0");
      expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
    } finally { restore(); }
  });

  it("does not invalidate a staged update for an unrelated missing file", async () => {
    const { module, updaterEvents } = await importAutoUpdater();
    await module.startAutoUpdates(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    await flushMicrotasks();
    updaterEvents.get("error")?.(new Error("ENOENT: no such file or directory, open /tmp/download.zip"));
    expect(module.getUpdateStatus().staged?.version).toBe("2.1.0");
  });

  it("runs the automatic updater check immediately on launch", async () => {
    const { module, autoUpdater } = await importAutoUpdater();

    await module.startAutoUpdates(stateDir);

    expect(autoUpdater.autoDownload).toBe(true);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("keeps stable automatic checks on the 15-minute cadence", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const { module, autoUpdater } = await importAutoUpdater();

    await module.startAutoUpdates(stateDir);
    const { delay } = latestInterval(setIntervalSpy);

    expect(delay).toBe(15 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it("rechecks the nightly channel every 15 minutes", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const { module, autoUpdater } = await importAutoUpdater({
      enabled: true,
      channel: "nightly",
      nightlyAck: true,
      feature: null,
    });

    await module.startAutoUpdates(stateDir);
    const { delay } = latestInterval(setIntervalSpy);

    expect(delay).toBe(15 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it.each(["manual", "automatic"])("uses exact-tag stable notes for %s checks", async (trigger) => {
    const original = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    const resourcesPath = mkdtempSync(nodePath.join(os.tmpdir(), "ao-stable-feed-"));
    writeFileSync(nodePath.join(resourcesPath, "app-update.yml"),
      "provider: github\nowner: OrchestratorInc\nrepo: agent-orchestrator\n");
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: resourcesPath });
    try {
      const { module, autoUpdater } = await importAutoUpdater();
      if (trigger === "manual") await module.checkForUpdatesNow(stateDir);
      else await module.startAutoUpdates(stateDir);
      expect(autoUpdater.setFeedURL).toHaveBeenNthCalledWith(1, {
        provider: "custom", updateProvider: expect.any(Function),
        owner: "OrchestratorInc", repo: "agent-orchestrator",
      });
      expect(autoUpdater.setFeedURL).toHaveBeenCalledTimes(1);
      expect(autoUpdater.allowPrerelease).toBe(false);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      for (const settings of [
        { channel: "nightly", feature: null },
        { channel: "latest", feature: { pr: 123 } },
      ] satisfies Pick<UpdateSettings, "channel" | "feature">[]) {
        module.configureFeed(settings);
        expect(autoUpdater.setFeedURL).toHaveBeenLastCalledWith({
          provider: "github", owner: "OrchestratorInc", repo: "agent-orchestrator",
        });
        expect(autoUpdater.allowPrerelease).toBe(true);
      }
    } finally {
      if (original) Object.defineProperty(process, "resourcesPath", original);
      else Reflect.deleteProperty(process, "resourcesPath");
      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });

  it("manual nightly checks resolve the newest completed release without the Atom feed", async () => {
    const platformManifest =
      process.platform === "darwin"
        ? "nightly-mac.yml"
        : process.platform === "linux"
          ? "nightly-linux.yml"
          : "nightly.yml";
    const resourcesPath = mkdtempSync(
      nodePath.join(os.tmpdir(), "ao-nightly-feed-"),
    );
    writeFileSync(
      nodePath.join(resourcesPath, "app-update.yml"),
      "provider: github\nowner: Untrivial-ai\nrepo: agent-orchestrator\n",
    );
    const originalResourcesPath = Object.getOwnPropertyDescriptor(
      process,
      "resourcesPath",
    );
    Object.defineProperty(process, "resourcesPath", {
      configurable: true,
      value: resourcesPath,
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            tag_name: "v1.0.1-nightly.202608231518",
            draft: false,
            prerelease: true,
            assets: [{ name: "Agent.Orchestrator.dmg" }],
          },
          {
            tag_name: "v1.0.1-nightly.202608231517",
            draft: false,
            prerelease: true,
            assets: [{ name: platformManifest }],
          },
          {
            tag_name: "v1.0.1-nightly.202608231350",
            draft: false,
            prerelease: true,
            assets: [{ name: platformManifest }],
          },
        ]),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    try {
      const { module, autoUpdater } = await importAutoUpdater({
        enabled: true,
        channel: "nightly",
        nightlyAck: true,
        feature: null,
      });

      await module.checkForUpdatesNow(stateDir);

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.github.com/repos/Untrivial-ai/agent-orchestrator/releases?per_page=100",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(autoUpdater.setFeedURL).toHaveBeenNthCalledWith(2, {
        provider: "generic",
        url: "https://github.com/Untrivial-ai/agent-orchestrator/releases/download/v1.0.1-nightly.202608231517",
        channel: "nightly",
        useMultipleRangeRequest: false,
      });
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      expect(autoUpdater.setFeedURL).toHaveBeenNthCalledWith(3, {
        provider: "github",
        owner: "Untrivial-ai",
        repo: "agent-orchestrator",
      });
    } finally {
      if (originalResourcesPath) {
        Object.defineProperty(process, "resourcesPath", originalResourcesPath);
      } else {
        Reflect.deleteProperty(process, "resourcesPath");
      }
      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });

  it("surfaces the API-discovered nightly build when the check cannot reach the asset CDN", async () => {
    const platformManifest =
      process.platform === "darwin"
        ? "nightly-mac.yml"
        : process.platform === "linux"
          ? "nightly-linux.yml"
          : "nightly.yml";
    const resourcesPath = mkdtempSync(
      nodePath.join(os.tmpdir(), "ao-nightly-feed-"),
    );
    writeFileSync(
      nodePath.join(resourcesPath, "app-update.yml"),
      "provider: github\nowner: Untrivial-ai\nrepo: agent-orchestrator\n",
    );
    const originalResourcesPath = Object.getOwnPropertyDescriptor(
      process,
      "resourcesPath",
    );
    Object.defineProperty(process, "resourcesPath", {
      configurable: true,
      value: resourcesPath,
    });
    // Discovery answers from api.github.com (the host these users can reach).
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            tag_name: "v1.0.1-nightly.202608231517",
            draft: false,
            prerelease: true,
            assets: [{ name: platformManifest }],
          },
        ]),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    try {
      const { module, autoUpdater, statusMessages } = await importAutoUpdater({
        enabled: true,
        channel: "nightly",
        nightlyAck: true,
        feature: null,
      });
      // The manifest fetch the electron-updater check depends on never reaches
      // the release asset CDN, exactly the failure blocked users hit.
      autoUpdater.checkForUpdates.mockRejectedValue(new Error("request timed out"));

      await module.startAutoUpdates(stateDir);

      expect(autoUpdater.checkForUpdates).toHaveBeenCalled();
      // The user still learns an update exists, from what discovery already found.
      expect(statusMessages().at(-1)?.payload).toMatchObject({
        state: "available",
        version: "1.0.1-nightly.202608231517",
      });
    } finally {
      if (originalResourcesPath) {
        Object.defineProperty(process, "resourcesPath", originalResourcesPath);
      } else {
        Reflect.deleteProperty(process, "resourcesPath");
      }
      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });

  it("revalidates release history without a second body and refreshes when a release changes", async () => {
    const platformManifest =
      process.platform === "darwin"
        ? "nightly-mac.yml"
        : process.platform === "linux"
          ? "nightly-linux.yml"
          : "nightly.yml";
    const resourcesPath = mkdtempSync(
      nodePath.join(os.tmpdir(), "ao-nightly-feed-"),
    );
    writeFileSync(
      nodePath.join(resourcesPath, "app-update.yml"),
      "provider: github\nowner: Untrivial-ai\nrepo: agent-orchestrator\n",
    );
    const originalResourcesPath = Object.getOwnPropertyDescriptor(
      process,
      "resourcesPath",
    );
    Object.defineProperty(process, "resourcesPath", {
      configurable: true,
      value: resourcesPath,
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            tag_name: "v1.0.1-nightly.202608231518",
            draft: false,
            prerelease: true,
            assets: [{ name: "Agent.Orchestrator.dmg" }],
          },
          {
            tag_name: "v1.0.1-nightly.202608231517",
            draft: false,
            prerelease: true,
            assets: [{ name: platformManifest }],
          },
          {
            tag_name: "v1.0.1-nightly.202608231350",
            draft: false,
            prerelease: true,
            assets: [{ name: platformManifest }],
          },
        ]),
        { status: 200, headers: { etag: '"release-v1"' } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    try {
      const { module, autoUpdater } = await importAutoUpdater({
        enabled: true,
        channel: "nightly",
        nightlyAck: true,
        feature: null,
      });

      await module.checkForUpdatesNow(stateDir);

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.github.com/repos/Untrivial-ai/agent-orchestrator/releases?per_page=100",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(autoUpdater.setFeedURL).toHaveBeenNthCalledWith(2, {
        provider: "generic",
        url: "https://github.com/Untrivial-ai/agent-orchestrator/releases/download/v1.0.1-nightly.202608231517",
        channel: "nightly",
        useMultipleRangeRequest: false,
      });
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 304 }));
      await module.checkForUpdatesNow(stateDir);
      expect(fetchMock).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ headers: expect.objectContaining({ "If-None-Match": '"release-v1"' }) }),
      );
      expect(autoUpdater.setFeedURL).toHaveBeenNthCalledWith(5, expect.objectContaining({
        url: "https://github.com/Untrivial-ai/agent-orchestrator/releases/download/v1.0.1-nightly.202608231517",
      }));
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([{
        tag_name: "v1.0.2-nightly.202608241000", draft: false, prerelease: true,
        assets: [{ name: platformManifest }],
      }]), { status: 200, headers: { etag: '"release-v2"' } }));
      await module.checkForUpdatesNow(stateDir);
      expect(autoUpdater.setFeedURL).toHaveBeenNthCalledWith(8, expect.objectContaining({
        url: "https://github.com/Untrivial-ai/agent-orchestrator/releases/download/v1.0.2-nightly.202608241000",
      }));
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
      expect(autoUpdater.setFeedURL).toHaveBeenNthCalledWith(3, {
        provider: "github",
        owner: "Untrivial-ai",
        repo: "agent-orchestrator",
      });
    } finally {
      if (originalResourcesPath) {
        Object.defineProperty(process, "resourcesPath", originalResourcesPath);
      } else {
        Reflect.deleteProperty(process, "resourcesPath");
      }
      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });

  // Regression: the nightly direct feed is electron-updater's GENERIC provider,
  // which never populates releaseNotes -- only GitHubProvider does -- and
  // nightly-mac.yml has no field for them. So "what's new" could never say
  // anything on nightly unless the notes are resolved out of band.
  it("carries release notes for nightly, whose feed provider cannot", async () => {
    const platformManifest =
      process.platform === "darwin"
        ? "nightly-mac.yml"
        : process.platform === "linux"
          ? "nightly-linux.yml"
          : "nightly.yml";
    const resourcesPath = mkdtempSync(nodePath.join(os.tmpdir(), "ao-nightly-notes-"));
    writeFileSync(
      nodePath.join(resourcesPath, "app-update.yml"),
      "provider: github\nowner: Untrivial-ai\nrepo: agent-orchestrator\n",
    );
    const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: resourcesPath });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify([
            {
              tag_name: "v1.0.1-nightly.202608231517",
              draft: false,
              prerelease: true,
              body: "<ul><li>Stopped the re-stage loop</li><li>Rebuilt the Updates page</li></ul>",
              assets: [{ name: platformManifest }],
            },
          ]),
          { status: 200 },
        ),
      ),
    );

    try {
      const { module, autoUpdater, updaterEvents, statusMessages } = await importAutoUpdater({
        enabled: false,
        channel: "nightly",
        nightlyAck: true,
        feature: null,
      });

      await module.checkForUpdatesNow(stateDir);
      updaterEvents.get("update-available")?.({ version: "1.0.1-nightly.202608231517" });

      // HTML stripped, list items kept as Markdown bullets.
      expect(statusMessages().at(-1)?.payload).toMatchObject({
        state: "available",
        releaseNotes: "- Stopped the re-stage loop\n- Rebuilt the Updates page",
      });

      // No nightly was staged. A stable lookup with no verified notes must not
      // reuse the direct prerelease provider's cached notes.
      autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
        updaterEvents.get("update-available")?.({ version: "1.0.1" });
        return { isUpdateAvailable: true, updateInfo: { version: "1.0.1" } };
      });
      await module.checkForUpdatesNow(stateDir, { settings: {
        enabled: false, channel: "latest", nightlyAck: false, feature: null,
      } });
      expect(module.getUpdateStatus()).toMatchObject({ state: "available", version: "1.0.1" });
      expect(module.getUpdateStatus()).not.toHaveProperty("releaseNotes");

      // Background stable checks must also forget the old nightly offer.
      autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
        updaterEvents.get("checking-for-update")?.();
        return { isUpdateAvailable: false, updateInfo: { version: "1.0.0" } };
      });
      await module.startAutoUpdates(stateDir);
      expect(module.getUpdateStatus()).toMatchObject({ state: "not-available" });
    } finally {
      if (originalResourcesPath) {
        Object.defineProperty(process, "resourcesPath", originalResourcesPath);
      } else {
        Reflect.deleteProperty(process, "resourcesPath");
      }
      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });

  it("automatic nightly checks resolve the newest completed release without the Atom feed", async () => {
    const platformManifest =
      process.platform === "darwin"
        ? "nightly-mac.yml"
        : process.platform === "linux"
          ? "nightly-linux.yml"
          : "nightly.yml";
    const resourcesPath = mkdtempSync(
      nodePath.join(os.tmpdir(), "ao-nightly-feed-"),
    );
    writeFileSync(
      nodePath.join(resourcesPath, "app-update.yml"),
      "provider: github\nowner: Untrivial-ai\nrepo: agent-orchestrator\n",
    );
    const originalResourcesPath = Object.getOwnPropertyDescriptor(
      process,
      "resourcesPath",
    );
    Object.defineProperty(process, "resourcesPath", {
      configurable: true,
      value: resourcesPath,
    });
    // The newest entry is still uploading its manifest: the Atom feed would
    // point electron-updater at it and 404, and the automatic path swallows
    // that error, so the install would go silently stale (no sidebar row).
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            tag_name: "v1.0.1-nightly.202608231518",
            draft: false,
            prerelease: true,
            assets: [{ name: "Agent.Orchestrator.dmg" }],
          },
          {
            tag_name: "v1.0.1-nightly.202608231517",
            draft: false,
            prerelease: true,
            assets: [{ name: platformManifest }],
          },
        ]),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    try {
      const { module, autoUpdater } = await importAutoUpdater({
        enabled: true,
        channel: "nightly",
        nightlyAck: true,
        feature: null,
      });

      await module.startAutoUpdates(stateDir);

      expect(autoUpdater.setFeedURL).toHaveBeenNthCalledWith(2, {
        provider: "generic",
        url: "https://github.com/Untrivial-ai/agent-orchestrator/releases/download/v1.0.1-nightly.202608231517",
        channel: "nightly",
        useMultipleRangeRequest: false,
      });
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      // Later background checks start from the normal provider again.
      expect(autoUpdater.setFeedURL).toHaveBeenNthCalledWith(3, {
        provider: "github",
        owner: "Untrivial-ai",
        repo: "agent-orchestrator",
      });
    } finally {
      if (originalResourcesPath) {
        Object.defineProperty(process, "resourcesPath", originalResourcesPath);
      } else {
        Reflect.deleteProperty(process, "resourcesPath");
      }
      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });

  it("feature checks resolve the newest completed PR release without the Atom feed", async () => {
    const platformManifest =
      process.platform === "darwin"
        ? "pr4473-mac.yml"
        : process.platform === "linux"
          ? "pr4473-linux.yml"
          : "pr4473.yml";
    const resourcesPath = mkdtempSync(
      nodePath.join(os.tmpdir(), "ao-feature-feed-"),
    );
    writeFileSync(
      nodePath.join(resourcesPath, "app-update.yml"),
      "provider: github\nowner: Untrivial-ai\nrepo: agent-orchestrator\n",
    );
    const originalResourcesPath = Object.getOwnPropertyDescriptor(
      process,
      "resourcesPath",
    );
    Object.defineProperty(process, "resourcesPath", {
      configurable: true,
      value: resourcesPath,
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            tag_name: "v1.0.0-pr4473.202608271543",
            draft: false,
            prerelease: true,
            assets: [{ name: "Agent.Orchestrator.dmg" }],
          },
          {
            tag_name: "v1.0.0-pr4473.202608271542",
            draft: false,
            prerelease: true,
            assets: [{ name: platformManifest }],
          },
          {
            tag_name: "v1.0.0-pr9999.202608271544",
            draft: false,
            prerelease: true,
            assets: [{ name: platformManifest }],
          },
        ]),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    try {
      const { module, autoUpdater } = await importAutoUpdater({
        enabled: true,
        channel: "nightly",
        nightlyAck: true,
        feature: { pr: 4473 },
      });

      await module.startAutoUpdates(stateDir);

      expect(autoUpdater.setFeedURL).toHaveBeenNthCalledWith(2, {
        provider: "generic",
        url: "https://github.com/Untrivial-ai/agent-orchestrator/releases/download/v1.0.0-pr4473.202608271542",
        channel: "pr4473",
        useMultipleRangeRequest: false,
      });
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      expect(autoUpdater.setFeedURL).toHaveBeenNthCalledWith(3, {
        provider: "github",
        owner: "Untrivial-ai",
        repo: "agent-orchestrator",
      });
    } finally {
      if (originalResourcesPath) {
        Object.defineProperty(process, "resourcesPath", originalResourcesPath);
      } else {
        Reflect.deleteProperty(process, "resourcesPath");
      }
      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });

  it("checks stable on launch and every 15 minutes when automatic downloads are disabled", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const { module, autoUpdater } = await importAutoUpdater({
      enabled: false,
      channel: "latest",
      nightlyAck: false,
      feature: null,
    });

    await module.startAutoUpdates(stateDir);

    expect(autoUpdater.autoDownload).toBe(false);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    const { delay } = latestInterval(setIntervalSpy);
    expect(delay).toBe(15 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(delay);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it("checks nightly every 15 minutes when automatic downloads are disabled", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const { module, autoUpdater } = await importAutoUpdater({
      enabled: false,
      channel: "nightly",
      nightlyAck: true,
      feature: null,
    });

    await module.startAutoUpdates(stateDir);

    expect(autoUpdater.channel).toBe("nightly");
    expect(autoUpdater.allowPrerelease).toBe(true);
    expect(autoUpdater.autoDownload).toBe(false);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(latestInterval(setIntervalSpy).delay).toBe(15 * 60 * 1000);
  });

  it("does not stack periodic automatic or retirement timers across repeated startAutoUpdates calls", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const { module } = await importAutoUpdater();

    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);

    expect(setIntervalSpy).toHaveBeenCalledTimes(2);
    expect(
      setIntervalSpy.mock.calls
        .map(([, delay]) => delay)
        .sort((a, b) => (a ?? 0) - (b ?? 0)),
    ).toEqual([15 * 60 * 1000, 30 * 60 * 1000]);
  });

  it("logs periodic check failures without UI and retries on later ticks", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, dialog, statusMessages } =
      await importAutoUpdater();
    autoUpdater.checkForUpdates
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);

    await module.startAutoUpdates(stateDir);
    const { delay } = latestInterval(setIntervalSpy);

    await vi.advanceTimersByTimeAsync(delay);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "auto-update check failed:",
      expect.any(Error),
    );
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(statusMessages()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(delay * 2);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it("caps automatic retry delays and resets after a successful check", async () => {
    vi.useFakeTimers();
    const intervals = vi.spyOn(globalThis, "setInterval");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockRejectedValue(new Error("offline"));
    await module.startAutoUpdates(stateDir);
    expect(latestInterval(intervals).delay).toBe(30 * 60 * 1000);
    for (const expected of [60, 120, 240, 240]) {
      await vi.advanceTimersByTimeAsync(latestInterval(intervals).delay);
      expect(latestInterval(intervals).delay).toBe(expected * 60 * 1000);
    }
    autoUpdater.checkForUpdates.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(latestInterval(intervals).delay);
    expect(latestInterval(intervals).delay).toBe(15 * 60 * 1000);
  });

  it("backs off from the base interval when settings fail before a check", async () => {
    vi.useFakeTimers();
    const intervals = vi.spyOn(globalThis, "setInterval");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const readUpdateSettings = vi.fn<() => Promise<UpdateSettings>>().mockRejectedValue(new Error("settings unavailable"));
    const { module, autoUpdater } = await importAutoUpdater(readUpdateSettings);
    await module.startAutoUpdates(stateDir);
    expect(latestInterval(intervals).delay).toBe(30 * 60 * 1000);
    for (const expected of [60, 120, 240]) {
      await vi.advanceTimersByTimeAsync(latestInterval(intervals).delay);
      expect(latestInterval(intervals).delay).toBe(expected * 60 * 1000);
    }
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it("keeps backing off when an available update repeatedly fails to download", async () => {
    vi.useFakeTimers();
    const intervals = vi.spyOn(globalThis, "setInterval");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("update-available")?.({ version: "2.0.0" });
      return Promise.resolve({
        isUpdateAvailable: true,
        updateInfo: { version: "2.0.0" },
        downloadPromise: Promise.reject(new Error("download failed")),
      });
    });

    await module.startAutoUpdates(stateDir);
    expect(latestInterval(intervals).delay).toBe(30 * 60 * 1000);
    for (const expected of [60, 120, 240]) {
      await vi.advanceTimersByTimeAsync(latestInterval(intervals).delay);
      expect(latestInterval(intervals).delay).toBe(expected * 60 * 1000);
    }
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(4);
  });

  it("logs updater error events during automatic checks without broadcasting renderer errors", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents, statusMessages, telemetryMessages } =
      await importAutoUpdater();
    const err = new Error("feed failed");
    autoUpdater.checkForUpdates.mockImplementationOnce(() => {
      updaterEvents.get("error")?.(err);
      return Promise.resolve();
    });

    await module.startAutoUpdates(stateDir);

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "auto-update check failed:",
      err,
    );
    // The UI stays quiet: no status is pushed and the status never leaves idle.
    expect(statusMessages()).toEqual([]);
    expect(module.getUpdateStatus()).toMatchObject({ state: "idle" });
    // But the outcome is still reported. Automatic checks run in the background
    // and are how installs go silently stale, so suppressing the UI must not lose
    // the signal.
    expect(telemetryMessages().map((m) => m.payload)).toEqual([
      {
        event: "ao.updates.failed",
        phase: "check",
        trigger: "automatic",
        error_category: "unknown",
      },
    ]);
  });

  it("restores the prior renderer status when an automatic check emits checking before an error", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    const err = new Error("feed failed");

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-available")?.({ version: "2.0.0" });
    expect(module.getUpdateStatus()).toMatchObject({
      state: "available",
      version: "2.0.0",
      checkedAt: expect.any(Number),
    });

    autoUpdater.checkForUpdates.mockImplementationOnce(() => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("error")?.(err);
      return Promise.resolve();
    });

    await module.startAutoUpdates(stateDir);

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "auto-update check failed:",
      err,
    );
    expect(module.getUpdateStatus()).toMatchObject({
      state: "available",
      version: "2.0.0",
      checkedAt: expect.any(Number),
    });
  });

  it("reports an automatic download failure after progress", async () => {
    vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const lateDownload = deferred();
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    const err = new Error("download failed");

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-available")?.({ version: "2.0.0" });
    expect(module.getUpdateStatus()).toEqual({
      state: "available",
      version: "2.0.0",
      checkedAt: expect.any(Number),
    });

    autoUpdater.checkForUpdates.mockImplementationOnce(() => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("update-available")?.({ version: "2.1.0" });
      updaterEvents.get("download-progress")?.({ percent: 42 });
      return Promise.resolve({ downloadPromise: lateDownload.promise });
    });
    const startPromise = module.startAutoUpdates(stateDir);
    await flushMicrotasks();
    expect(module.getUpdateStatus()).toEqual({
      state: "downloading",
      version: "2.1.0",
      percent: 42,
      checkedAt: expect.any(Number),
    });

    updaterEvents.get("error")?.(err);
    lateDownload.resolve();
    await startPromise;

    expect(module.getUpdateStatus()).toMatchObject({ state: "error", message: "download failed" });

  });

  it("restores a staged update when an automatic check emits checking before an error", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-19T12:00:00.000Z"));
    const stagedAt = Date.now();
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    const err = new Error("feed failed");

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    expect(module.getUpdateStatus()).toMatchObject({
      state: "downloaded",
      version: "2.1.0",
      stagedAt,
      escalated: false,
      checkedAt: expect.any(Number),
      staged: { version: "2.1.0", stagedAt, escalated: false },
    });

    autoUpdater.checkForUpdates.mockImplementationOnce(() => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("error")?.(err);
      return Promise.resolve();
    });

    await module.startAutoUpdates(stateDir);

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "auto-update check failed:",
      err,
    );
    expect(module.getUpdateStatus()).toMatchObject({
      state: "downloaded",
      version: "2.1.0",
      stagedAt,
      escalated: false,
      checkedAt: expect.any(Number),
      staged: { version: "2.1.0", stagedAt, escalated: false },
    });
  });

  it("tells the renderer once automatic checks have failed three times over", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents, statusMessages } =
      await importAutoUpdater();
    // A manifest 404 on every check: the failure mode that strands a nightly
    // install. It resets the net:: streak, so only the generic counter sees it.
    const err = new Error(
      'Cannot find nightly-mac.yml in the latest release artifacts: HttpError: 404 "method: GET url: https://example.invalid/nightly-mac.yml"',
    );
    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("error")?.(err);
      return Promise.resolve();
    });

    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);
    // Two failures are still a blip: nothing is broadcast at all.
    expect(statusMessages()).toEqual([]);
    expect(module.getUpdateStatus().checksFailing).toBeUndefined();

    await module.startAutoUpdates(stateDir);

    // The state stays truthful — the suppressed failure never replaces it —
    // and the flag rides along so the sidebar can offer a retry.
    expect(statusMessages().map((message) => message.payload)).toEqual([
      expect.objectContaining({ state: "idle", checksFailing: true }),
    ]);
    expect(module.getUpdateStatus()).toEqual(
      expect.objectContaining({ state: "idle", checksFailing: true }),
    );
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "auto-update check failed:",
      err,
    );
  });

  it("announces a failing streak once, not once per failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents, statusMessages } =
      await importAutoUpdater();
    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("error")?.(new Error("HttpError: 404 nightly-mac.yml"));
      return Promise.resolve();
    });

    for (let attempt = 0; attempt < 6; attempt += 1) {
      await module.startAutoUpdates(stateDir);
    }

    // Six failures, one announcement: a repeated automatic check must not become
    // a repeated status broadcast.
    expect(statusMessages()).toHaveLength(1);
  });

  it("clears the failing-check streak as soon as a check reaches an answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("error")?.(new Error("HttpError: 404 nightly-mac.yml"));
      return Promise.resolve();
    });

    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);
    expect(module.getUpdateStatus().checksFailing).toBe(true);

    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("update-not-available")?.();
      return Promise.resolve();
    });
    await module.startAutoUpdates(stateDir);

    expect(module.getUpdateStatus()).toEqual(
      expect.objectContaining({ state: "not-available" }),
    );
    expect(module.getUpdateStatus().checksFailing).toBeUndefined();
  });

  it("clears a remembered macOS build once automatic checks exhaust the threshold", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({
        version: "2.1.0", stagedAt: Date.now(), channel: "latest",
      }));
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater(
        { enabled: true, channel: "latest", nightlyAck: false, feature: null },
      );
      autoUpdater.checkForUpdates.mockImplementation(() => {
        updaterEvents.get("error")?.(new Error("HttpError: 404 latest-mac.yml"));
        return Promise.resolve();
      });
      await module.startAutoUpdates(stateDir);
      expect(module.getUpdateStatus().staged?.version).toBe("2.1.0");
      await module.startAutoUpdates(stateDir);
      expect(module.getUpdateStatus().staged?.version).toBe("2.1.0");
      await module.startAutoUpdates(stateDir);
      expect(module.getUpdateStatus().staged).toBeUndefined();
      // The file deletion is async (fire-and-forget queue); give it a tick.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(existsSync(nodePath.join(stateDir, "staged-update.json"))).toBe(false);
    } finally { restore(); }
  });

  it("clears a remembered build on non-darwin platforms too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({
      version: "2.1.0", stagedAt: Date.now(), channel: "latest",
    }));
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater(
      { enabled: true, channel: "latest", nightlyAck: false, feature: null },
    );
    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("error")?.(new Error("HttpError: 404 latest.yml"));
      return Promise.resolve();
    });
    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);
    expect(module.getUpdateStatus().staged?.version).toBe("2.1.0");
    await module.startAutoUpdates(stateDir);
    expect(module.getUpdateStatus().staged).toBeUndefined();
  });

  it("keeps a current-process staged build even when checks fail", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater(
        { enabled: true, channel: "latest", nightlyAck: false, feature: null },
      );
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      autoUpdater.checkForUpdates.mockImplementation(() => {
        updaterEvents.get("error")?.(new Error("HttpError: 404 latest-mac.yml"));
        return Promise.resolve();
      });
      for (let i = 0; i < 4; i += 1) await module.startAutoUpdates(stateDir);
      expect(module.getUpdateStatus().staged?.version).toBe("2.1.0");
    } finally { restore(); }
  });

  it("does not overwrite a newer staged escalation when an automatic check fails", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const stagedAt = new Date("2026-07-17T12:00:00.000Z").getTime();
    vi.setSystemTime(stagedAt);
    const automaticCheck = deferred();
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    const err = new Error("feed failed");

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    await Promise.resolve();
    await Promise.resolve();
    const { callback: runEscalation } = latestInterval(setIntervalSpy);

    autoUpdater.checkForUpdates.mockImplementationOnce(() => {
      updaterEvents.get("checking-for-update")?.();
      return automaticCheck.promise;
    });
    const startPromise = module.startAutoUpdates(stateDir);
    await Promise.resolve();
    await Promise.resolve();

    vi.setSystemTime(stagedAt + 49 * 60 * 60 * 1000);
    runEscalation();
    await Promise.resolve();
    await Promise.resolve();
    expect(module.getUpdateStatus()).toMatchObject({
      state: "downloaded",
      version: "2.1.0",
      stagedAt,
      escalated: true,
      checkedAt: expect.any(Number),
      staged: { version: "2.1.0", stagedAt, escalated: true },
    });

    updaterEvents.get("error")?.(err);
    automaticCheck.resolve();
    await startPromise;

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "auto-update check failed:",
      err,
    );
    expect(module.getUpdateStatus()).toMatchObject({
      state: "downloaded",
      version: "2.1.0",
      stagedAt,
      escalated: true,
      checkedAt: expect.any(Number),
      staged: { version: "2.1.0", stagedAt, escalated: true },
    });
  });

  it("reports the download failure and retains valid staged metadata", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const stagedAt = new Date("2026-07-17T12:00:00.000Z").getTime();
    vi.setSystemTime(stagedAt);
    const automaticDownload = deferred();
    vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    const err = new Error("download failed");

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    await Promise.resolve();
    await Promise.resolve();
    const { callback: runEscalation } = latestInterval(setIntervalSpy);

    autoUpdater.checkForUpdates.mockImplementationOnce(() => {
      updaterEvents.get("checking-for-update")?.();
      return Promise.resolve({ downloadPromise: automaticDownload.promise });
    });
    const startPromise = module.startAutoUpdates(stateDir);
    await Promise.resolve();
    await Promise.resolve();

    vi.setSystemTime(stagedAt + 49 * 60 * 60 * 1000);
    runEscalation();
    await Promise.resolve();
    await Promise.resolve();
    updaterEvents.get("update-available")?.({ version: "2.2.0" });
    updaterEvents.get("download-progress")?.({ percent: 64 });
    expect(module.getUpdateStatus()).toEqual({
      state: "downloading",
      version: "2.2.0",
      percent: 64,
      checkedAt: expect.any(Number),
      // The staged 2.1.0 is still on disk while 2.2.0 downloads, so every
      // status carries it and the sidebar keeps an actionable row throughout.
      staged: { version: "2.1.0", stagedAt, escalated: true },
    });

    updaterEvents.get("error")?.(err);
    automaticDownload.resolve();
    await startPromise;

    expect(module.getUpdateStatus()).toMatchObject({ state: "error", message: "download failed" });
    expect(module.getUpdateStatus().staged).toEqual({ version: "2.1.0", stagedAt, escalated: true });

  });

  it("keeps automatic download errors silent after checkForUpdates resolves", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const lateDownload = deferred();
    const { module, autoUpdater, updaterEvents, statusMessages, telemetryMessages } =
      await importAutoUpdater();
    const err = new Error("download failed");
    autoUpdater.checkForUpdates.mockResolvedValueOnce({
      downloadPromise: lateDownload.promise,
    });

    const startPromise = module.startAutoUpdates(stateDir);
    await Promise.resolve();
    await Promise.resolve();
    let startSettled = false;
    void startPromise.then(() => {
      startSettled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(startSettled).toBe(false);
    updaterEvents.get("error")?.(err);

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "auto-update check failed:",
      err,
    );
    expect(statusMessages()).toEqual([]);
    expect(telemetryMessages().map((m) => m.payload)).toEqual([
      {
        event: "ao.updates.failed",
        phase: "check",
        trigger: "automatic",
        error_category: "unknown",
      },
    ]);
    lateDownload.resolve();
    await startPromise;
  });

  it("keeps manual download errors visible when requested during an automatic check", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const automaticCheck = deferred();
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
    const err = new Error("manual download failed");
    autoUpdater.checkForUpdates.mockReturnValueOnce(automaticCheck.promise);
    autoUpdater.downloadUpdate.mockImplementationOnce(() => {
      updaterEvents.get("error")?.(err);
      return Promise.resolve();
    });

    const startPromise = module.startAutoUpdates(stateDir);
    await Promise.resolve();
    await Promise.resolve();
    const downloadPromise = module.downloadUpdateNow();
    await Promise.resolve();
    await Promise.resolve();

    automaticCheck.resolve();
    await Promise.all([startPromise, downloadPromise]);

    expect(module.getUpdateStatus()).toEqual({
      checkedAt: expect.any(Number),
      state: "error",
      message: "manual download failed",
    });
  });

  it("keeps manual updater error events visible to the renderer", async () => {
    const { module, rendererSend, updaterEvents } = await importAutoUpdater();
    const err = new Error("manual feed failed");

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("error")?.(err);

    expect(rendererSend).toHaveBeenCalledWith("updates:status", expect.anything());
    expect(module.getUpdateStatus()).toEqual({
      state: "error",
      message: "manual feed failed",
      checkedAt: expect.any(Number),
    });
  });

  it("broadcasts friendly error on manifest 404 event during manual check", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { module, updaterEvents } = await importAutoUpdater();
    const err = new Error(
      'Cannot find latest-mac.yml in the latest release artifacts (https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml):\nHttpError: 404 "method: GET url: https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml"',
    );

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("error")?.(err);

    expect(module.getUpdateStatus()).toEqual({
      state: "error",
      message:
        "Couldn't check for updates — the update information was not found on the server.",
      errorInfo: { kind: "not-found", phase: "check" },
      checkedAt: expect.any(Number),
    });
  });

  it("broadcasts friendly error on manifest 404 event during manual download", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
    const err = new Error(
      'Cannot find latest-mac.yml in the latest release artifacts (https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml):\nHttpError: 404 "method: GET url: https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml"',
    );
    autoUpdater.downloadUpdate.mockImplementationOnce(() => {
      updaterEvents.get("error")?.(err);
      return Promise.resolve();
    });

    await module.downloadUpdateNow();

    expect(module.getUpdateStatus()).toEqual({
      checkedAt: expect.any(Number),
      state: "error",
      message: "Download failed — the update file was not found on the server.",
      errorInfo: { kind: "not-found", phase: "download" },
    });
  });

  it("broadcasts friendly error on rejected checkForUpdatesNow with manifest 404", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { module, autoUpdater } = await importAutoUpdater();
    const err = new Error(
      'Cannot find latest-mac.yml in the latest release artifacts (https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml):\nHttpError: 404 "method: GET url: https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml"',
    );
    autoUpdater.checkForUpdates.mockRejectedValueOnce(err);

    await module.checkForUpdatesNow(stateDir);

    expect(module.getUpdateStatus()).toEqual({
      state: "error",
      message:
        "Couldn't check for updates — the update information was not found on the server.",
      errorInfo: { kind: "not-found", phase: "check" },
    });
  });

  it("broadcasts friendly error on rejected downloadUpdateNow with manifest 404", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
    const err = new Error(
      'Cannot find latest-mac.yml in the latest release artifacts (https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml):\nHttpError: 404 "method: GET url: https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml"',
    );
    autoUpdater.downloadUpdate.mockRejectedValueOnce(err);

    await module.downloadUpdateNow();

    expect(module.getUpdateStatus()).toEqual({
      checkedAt: expect.any(Number),
      state: "error",
      message: "Download failed — the update file was not found on the server.",
      errorInfo: { kind: "not-found", phase: "download" },
    });
  });

  it("restores staged build on manifest 404 event during manual check", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { module, updaterEvents } = await importAutoUpdater();
    const err = new Error(
      'Cannot find latest-mac.yml in the latest release artifacts (https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml):\nHttpError: 404 "method: GET url: https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml"',
    );

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    const checkedAt = module.getUpdateStatus().checkedAt;
    updaterEvents.get("error")?.(err);
    expect(module.getUpdateStatus().checkedAt).toBe(checkedAt);
    expect(module.getUpdateStatus().checkError).toBe(
      "Couldn't check for updates — the update information was not found on the server.",
    );

    expect(module.getUpdateStatus()).toEqual(
      expect.objectContaining({
        state: "downloaded",
        version: "2.1.0",
      }),
    );
  });

  it("restores staged build on rejected checkForUpdatesNow with manifest 404", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    const err = new Error(
      'Cannot find latest-mac.yml in the latest release artifacts (https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml):\nHttpError: 404 "method: GET url: https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml"',
    );

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    autoUpdater.checkForUpdates.mockRejectedValueOnce(err);
    await module.checkForUpdatesNow(stateDir);

    expect(module.getUpdateStatus()).toEqual(
      expect.objectContaining({
        state: "downloaded",
        version: "2.1.0",
      }),
    );
  });

  it("restores an earlier staged status immediately after the owned manual-check failure", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents, statusMessages } =
      await importAutoUpdater();
    const err = new Error(
      'Cannot find latest-mac.yml in the latest release artifacts (https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml):\nHttpError: 404 "method: GET url: https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/latest-mac.yml"',
    );
    autoUpdater.checkForUpdates.mockImplementationOnce(() => {
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      return Promise.resolve();
    });
    await module.checkForUpdatesNow(stateDir, {
      requestId: "earlier-download",
    });

    autoUpdater.checkForUpdates.mockRejectedValueOnce(err);
    await module.checkForUpdatesNow(stateDir, {
      requestId: "manual-update",
    });

    expect(statusMessages().slice(-2).map((message) => message.payload)).toEqual([
      expect.objectContaining({
        state: "error",
        requestId: "manual-update",
      }),
      expect.objectContaining({
        state: "downloaded",
        version: "2.1.0",
        requestId: "earlier-download",
      }),
    ]);
  });

  it("still surfaces non-manifest 404 errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, updaterEvents } = await importAutoUpdater();
    const err = new Error(
      'HttpError: 404 "method: GET url: https://github.com/AgentWrapper/agent-orchestrator/releases/download/v0.10.1/some-file.png"',
    );

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("error")?.(err);

    expect(module.getUpdateStatus()).toEqual({
      state: "error",
      message: "Couldn't check for updates — the update information was not found on the server.",
      errorInfo: { kind: "not-found", phase: "check" },
      checkedAt: expect.any(Number),
    });
  });

  it("shows one sentence for a raw releases-feed failure and logs the original (#5755)", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater } = await importAutoUpdater();
    const err = releasesFeedTimeout();
    autoUpdater.checkForUpdates.mockRejectedValueOnce(err);

    await module.checkForUpdatesNow(stateDir, { requestId: "manual-update" });

    expect(module.getUpdateStatus()).toMatchObject({
      state: "error",
      message: "Couldn't check for updates — the update server timed out. Try again in a few minutes.",
      requestId: "manual-update",
    });
    expect(JSON.stringify(module.getUpdateStatus())).not.toMatch(/set-cookie|app\.asar|<html/i);
    expect(consoleError).toHaveBeenCalledWith("manual update check failed:", err);
  });

  it("logs a manual failure once when the updater also emits it", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    const err = releasesFeedTimeout();
    autoUpdater.checkForUpdates.mockImplementationOnce(() => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("error")?.(err);
      return Promise.reject(err);
    });

    await module.checkForUpdatesNow(stateDir);

    expect(consoleError.mock.calls.filter((call) => call.includes(err))).toEqual([["manual update check failed:", err]]);
  });

  it("keeps a raw automatic-check failure out of checkError (#5755)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("error")?.(releasesFeedTimeout());
      return Promise.resolve();
    });

    await module.startAutoUpdates(stateDir);

    expect(module.getUpdateStatus().checkError).toBe(
      "Couldn't check for updates — the update server timed out. Try again in a few minutes.",
    );
    expect(module.getUpdateStatus().checkErrorInfo).toEqual({ kind: "timeout", phase: "check" });
  });

  // The check-error notice has no netError guidance of its own, so a bare
  // net:: string would reach Settings verbatim (#5755).
  it("keeps a raw net:: string out of checkError (#5755)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("error")?.(new Error("net::ERR_INTERNET_DISCONNECTED"));
      return Promise.resolve();
    });

    await module.startAutoUpdates(stateDir);

    expect(module.getUpdateStatus().checkError).toBe("Couldn't check for updates — the update server couldn't be reached. Check your connection and try again.");
  });

  it("shows one sentence when a manual download fails on the network (#5755)", async () => {
    const restore = stubProcess("linux", "/usr/bin/node");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { module, autoUpdater } = await importAutoUpdater();
      await module.checkForUpdatesNow(stateDir);
      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
      autoUpdater.downloadUpdate.mockRejectedValue(new Error("net::ERR_CONNECTION_RESET"));

      await module.downloadUpdateNow("failed-download");

      expect(module.getUpdateStatus()).toMatchObject({
        state: "error",
        requestId: "failed-download",
        message: "Download failed — the update server couldn't be reached. Check your connection and try again.",
      });
    } finally { restore(); }
  });

  it("flags net errors on a rejected manual check", async () => {
    const { module, autoUpdater } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockRejectedValueOnce(new Error("net::ERR_FAILED"));

    await module.checkForUpdatesNow(stateDir);

    expect(module.getUpdateStatus()).toEqual({
      state: "error",
      message: "Couldn't check for updates — the update server couldn't be reached. Check your connection and try again.",
      errorInfo: { kind: "unreachable", phase: "check" },
      netError: true,
    });
  });

  it("flags net errors on a net:: error event during a manual check", async () => {
    const { module, updaterEvents } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("error")?.(new Error("net::ERR_FAILED"));

    expect(module.getUpdateStatus()).toEqual({
      state: "error",
      message: "Couldn't check for updates — the update server couldn't be reached. Check your connection and try again.",
      errorInfo: { kind: "unreachable", phase: "check" },
      netError: true,
      checkedAt: expect.any(Number),
    });
  });

  it("stops showing checking when an error event fires before the check promise settles", async () => {
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockImplementation(() => new Promise(() => undefined));

    void module.checkForUpdatesNow(stateDir, { requestId: "manual-update-1" });
    await flushMicrotasks();
    expect(module.getUpdateStatus()).toMatchObject({ state: "checking" });

    updaterEvents.get("error")?.(new Error("net::ERR_SSL_PROTOCOL_ERROR"));

    expect(module.getUpdateStatus()).toMatchObject({
      state: "error",
      message: "Couldn't check for updates — the update server couldn't be reached. Check your connection and try again.",
      errorInfo: { kind: "unreachable", phase: "check" },
      netError: true,
      requestId: "manual-update-1",
    });
  });

  it("keeps non-net manual check errors verbatim", async () => {
    const { module, autoUpdater } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockRejectedValueOnce(new Error("boom"));

    await module.checkForUpdatesNow(stateDir);

    expect(module.getUpdateStatus()).toEqual({
      state: "error",
      message: "boom",
    });
  });

  it("nudges a restart after three consecutive net:: automatic-check failures", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("error")?.(new Error("net::ERR_FAILED"));
      return Promise.resolve();
    });

    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);
    // Below the threshold the suppressed automatic failure stays fully silent.
    expect(module.getUpdateStatus()).toMatchObject({ state: "idle" });

    await module.startAutoUpdates(stateDir);

    expect(module.getUpdateStatus()).toMatchObject({
      state: "idle",
      staleCheckNudge: true,
      checksFailing: true,
    });
  });

  it("does not nudge for non-net automatic-check failures", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("error")?.(new Error("HttpError: 500"));
      return Promise.resolve();
    });

    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);

    // No restart guidance: the network stack was never the problem. The generic
    // failing-checks flag still trips, because three failed checks in a row
    // leave the install just as stranded.
    expect(module.getUpdateStatus().staleCheckNudge).toBeUndefined();
    expect(module.getUpdateStatus()).toMatchObject({
      state: "idle",
      checksFailing: true,
    });
  });

  it("does not nudge when a non-net failure breaks the net:: streak", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();

    const netFail = () => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("error")?.(new Error("net::ERR_FAILED"));
      return Promise.resolve();
    };
    const httpFail = () => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("error")?.(new Error("HttpError: 500"));
      return Promise.resolve();
    };

    autoUpdater.checkForUpdates.mockImplementation(netFail);
    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);
    autoUpdater.checkForUpdates.mockImplementation(httpFail);
    await module.startAutoUpdates(stateDir);
    autoUpdater.checkForUpdates.mockImplementation(netFail);
    await module.startAutoUpdates(stateDir);

    // net, net, non-net, net → the streak resets on the non-net failure, so the
    // lone trailing net error stays below the threshold (#3526). Four failed
    // checks is still four failed checks, so the generic flag trips.
    expect(module.getUpdateStatus().staleCheckNudge).toBeUndefined();
    expect(module.getUpdateStatus()).toMatchObject({
      state: "idle",
      checksFailing: true,
    });
  });

  it("counts one failure when an automatic check both emits error and rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("error")?.(new Error("net::ERR_FAILED"));
      return Promise.reject(new Error("net::ERR_FAILED"));
    });

    // Two checks that each surface the failure twice must not reach the
    // threshold of three.
    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);
    expect(module.getUpdateStatus()).toMatchObject({ state: "idle" });

    await module.startAutoUpdates(stateDir);
    expect(module.getUpdateStatus()).toMatchObject({
      state: "idle",
      staleCheckNudge: true,
      checksFailing: true,
    });
  });

  it("surfaces the nudge when automatic checks reject without an error event", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("checking-for-update")?.();
      return Promise.reject(new Error("net::ERR_FAILED"));
    });

    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);
    // Restored to the pre-check status (not stuck on "checking"), and no nudge
    // below the threshold.
    expect(module.getUpdateStatus()).toMatchObject({ state: "idle" });

    await module.startAutoUpdates(stateDir);
    expect(module.getUpdateStatus()).toMatchObject({
      state: "idle",
      staleCheckNudge: true,
      checksFailing: true,
    });
  });

  it("stamps the nudge on getUpdateStatus even when no broadcast carried it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents, statusMessages } =
      await importAutoUpdater();
    // No checking-for-update: there is no prior status to restore, so nothing
    // is broadcast until the streak itself becomes news.
    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("error")?.(new Error("net::ERR_FAILED"));
      return Promise.resolve();
    });

    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);

    // One broadcast, from crossing the threshold, carrying the unchanged state.
    expect(statusMessages().map((message) => message.payload)).toEqual([
      expect.objectContaining({
        state: "idle",
        staleCheckNudge: true,
        checksFailing: true,
      }),
    ]);
    expect(module.getUpdateStatus()).toMatchObject({
      state: "idle",
      staleCheckNudge: true,
      checksFailing: true,
    });
  });

  it("clears the nudge once a check succeeds again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("error")?.(new Error("net::ERR_FAILED"));
      return Promise.resolve();
    });

    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);
    await module.startAutoUpdates(stateDir);
    expect(module.getUpdateStatus()).toMatchObject({
      state: "idle",
      staleCheckNudge: true,
      checksFailing: true,
    });

    autoUpdater.checkForUpdates.mockImplementation(() => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("update-not-available")?.();
      return Promise.resolve();
    });
    await module.startAutoUpdates(stateDir);

    expect(module.getUpdateStatus()).toMatchObject({ state: "not-available", checkedAt: expect.any(Number) });
  });

  it("logs settings failures during automatic checks and retries on later ticks", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const readUpdateSettings = vi
      .fn<() => Promise<UpdateSettings>>()
      .mockRejectedValueOnce(new Error("settings locked"))
      .mockResolvedValue({
        enabled: true,
        channel: "latest",
        nightlyAck: false,
        feature: null,
      });
    const { module, autoUpdater } = await importAutoUpdater(readUpdateSettings);

    await expect(module.startAutoUpdates(stateDir)).resolves.toBeUndefined();
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "auto-update check failed:",
      expect.any(Error),
    );
    // Fire only the automatic-check tick, not the unrelated 30-minute retirement
    // poll, by selecting the timer armed at the automatic-check interval.
    const readsBeforeRetry = readUpdateSettings.mock.calls.length;
    expect(latestInterval(setIntervalSpy).delay).toBe(30 * 60 * 1000);
    latestInterval(setIntervalSpy).callback();
    await flushMicrotasks();

    expect(readUpdateSettings.mock.calls.length).toBe(readsBeforeRetry + 1);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("restores automatic download behavior on every automatic retry after a manual check", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const { module, autoUpdater } = await importAutoUpdater();

    await module.startAutoUpdates(stateDir);
    const { delay } = latestInterval(setIntervalSpy);
    await module.checkForUpdatesNow(stateDir);
    expect(autoUpdater.autoDownload).toBe(false);

    await vi.advanceTimersByTimeAsync(delay);

    expect(autoUpdater.autoDownload).toBe(true);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it("waits for an in-flight manual check before a periodic automatic check restores autoDownload", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const manualCheck = deferred();
    const { module, autoUpdater } = await importAutoUpdater();
    autoUpdater.checkForUpdates
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(manualCheck.promise)
      .mockResolvedValueOnce(undefined);

    await module.startAutoUpdates(stateDir);
    const { delay } = latestInterval(setIntervalSpy);
    const manualPromise = module.checkForUpdatesNow(stateDir);
    await flushMicrotasks();
    expect(autoUpdater.autoDownload).toBe(false);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(delay);
    await flushMicrotasks();
    expect(autoUpdater.autoDownload).toBe(false);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);

    manualCheck.resolve();
    await manualPromise;
    await flushMicrotasks();

    expect(autoUpdater.autoDownload).toBe(true);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it("preserves concurrent settings changes while clearing the same retired feature pin", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const retirementLookup = deferred();
    let current: UpdateSettings = {
      enabled: false,
      channel: "latest",
      nightlyAck: false,
      feature: { pr: 2709 },
    };
    const readUpdateSettings = vi.fn(() => Promise.resolve(current));
    const reconcileFeaturePin = vi
      .fn<
        (
          settings: UpdateSettings,
        ) => Promise<{ settings: UpdateSettings; cleared: boolean }>
      >()
      .mockResolvedValueOnce({ settings: current, cleared: false })
      .mockImplementationOnce(async (snapshot) => {
        await retirementLookup.promise;
        return { settings: { ...snapshot, feature: null }, cleared: true };
      });
    const { module, updateUpdateSettings } = await importAutoUpdater(
      readUpdateSettings,
      { reconcileFeaturePin },
    );
    updateUpdateSettings.mockImplementation(
      async (
        _stateDir: string,
        update: (
          settings: UpdateSettings,
        ) => UpdateSettings | Promise<UpdateSettings>,
      ) => {
        current = await update(current);
        return current;
      },
    );

    await module.startAutoUpdates(stateDir);
    intervalWithDelay(setIntervalSpy, 30 * 60 * 1000)();
    await flushMicrotasks();
    current = {
      enabled: true,
      channel: "nightly",
      nightlyAck: true,
      feature: { pr: 2709 },
    };
    retirementLookup.resolve();
    await flushMicrotasks();

    expect(current).toEqual({
      enabled: true,
      channel: "nightly",
      nightlyAck: true,
      feature: null,
    });
  });

  it("does not clear a newly selected feature after an older pin retires", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const retirementLookup = deferred();
    let current: UpdateSettings = {
      enabled: false,
      channel: "latest",
      nightlyAck: false,
      feature: { pr: 2709 },
    };
    const readUpdateSettings = vi.fn(() => Promise.resolve(current));
    const reconcileFeaturePin = vi
      .fn<
        (
          settings: UpdateSettings,
        ) => Promise<{ settings: UpdateSettings; cleared: boolean }>
      >()
      .mockResolvedValueOnce({ settings: current, cleared: false })
      .mockImplementationOnce(async (snapshot) => {
        await retirementLookup.promise;
        return { settings: { ...snapshot, feature: null }, cleared: true };
      });
    const { module, updateUpdateSettings } = await importAutoUpdater(
      readUpdateSettings,
      { reconcileFeaturePin },
    );
    updateUpdateSettings.mockImplementation(
      async (
        _stateDir: string,
        update: (
          settings: UpdateSettings,
        ) => UpdateSettings | Promise<UpdateSettings>,
      ) => {
        current = await update(current);
        return current;
      },
    );

    await module.startAutoUpdates(stateDir);
    intervalWithDelay(setIntervalSpy, 30 * 60 * 1000)();
    await flushMicrotasks();
    current = {
      enabled: true,
      channel: "nightly",
      nightlyAck: true,
      feature: { pr: 2710 },
    };
    retirementLookup.resolve();
    await flushMicrotasks();

    expect(current).toEqual({
      enabled: true,
      channel: "nightly",
      nightlyAck: true,
      feature: { pr: 2710 },
    });
  });

  it("coalesces retirement ticks queued behind a long updater operation", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const automaticCheck = deferred();
    const settings: UpdateSettings = {
      enabled: true,
      channel: "latest",
      nightlyAck: false,
      feature: { pr: 2709 },
    };
    const reconcileFeaturePin = vi.fn((current: UpdateSettings) =>
      Promise.resolve({ settings: current, cleared: false }),
    );
    const { module, autoUpdater } = await importAutoUpdater(settings, {
      reconcileFeaturePin,
    });
    autoUpdater.checkForUpdates.mockReturnValueOnce(automaticCheck.promise);

    const startPromise = module.startAutoUpdates(stateDir);
    await flushMicrotasks();
    expect(reconcileFeaturePin).toHaveBeenCalledTimes(1);

    const runRetirementPoll = intervalWithDelay(setIntervalSpy, 30 * 60 * 1000);
    runRetirementPoll();
    runRetirementPoll();
    runRetirementPoll();
    await flushMicrotasks();
    expect(reconcileFeaturePin).toHaveBeenCalledTimes(1);

    automaticCheck.resolve();
    await startPromise;
    await flushMicrotasks();
    expect(reconcileFeaturePin).toHaveBeenCalledTimes(2);

    runRetirementPoll();
    await flushMicrotasks();
    expect(reconcileFeaturePin).toHaveBeenCalledTimes(3);
  });

  it("applies feature settings and owns its check after an in-flight automatic check", async () => {
    const automaticCheck = deferred();
    const featureSettings: UpdateSettings = {
      enabled: true,
      channel: "latest",
      nightlyAck: false,
      feature: { pr: 2709 },
    };
    const { module, autoUpdater, updaterEvents, writeUpdateSettings } =
      await importAutoUpdater();
    autoUpdater.checkForUpdates
      .mockReturnValueOnce(automaticCheck.promise)
      .mockImplementationOnce(() => {
        expect(writeUpdateSettings).toHaveBeenCalledWith(
          stateDir,
          { ...featureSettings, macDifferentialUpdates: false },
        );
        expect(autoUpdater.channel).toBe("pr2709");
        updaterEvents.get("update-available")?.({ version: "2.0.0-pr2709.1" });
        return Promise.resolve();
      });

    const startPromise = module.startAutoUpdates(stateDir);
    await flushMicrotasks();
    const featureCheck = module.checkForUpdatesNow(stateDir, {
      settings: featureSettings,
      requestId: "feature-2709",
    });
    await flushMicrotasks();

    updaterEvents.get("update-available")?.({ version: "1.9.0" });
    expect(module.getUpdateStatus()).toEqual({
      state: "downloading",
      version: "1.9.0",
      checkedAt: expect.any(Number),
    });

    automaticCheck.resolve();
    await Promise.all([startPromise, featureCheck]);

    expect(module.getUpdateStatus()).toEqual({
      state: "available",
      version: "2.0.0-pr2709.1",
      requestId: "feature-2709",
      checkedAt: expect.any(Number),
    });
  });

  it("keeps feature request ownership through downloaded escalation rebroadcasts", async () => {
    vi.useFakeTimers();
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockImplementationOnce(() => {
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0-pr2709.1" });
      return Promise.resolve();
    });

    await module.checkForUpdatesNow(stateDir, { requestId: "feature-2709" });
    await flushMicrotasks();

    expect(module.getUpdateStatus()).toEqual(
      expect.objectContaining({
        state: "downloaded",
        version: "2.0.0-pr2709.1",
        requestId: "feature-2709",
      }),
    );
  });

  it("reconciles the automatic scheduler when settings change at runtime", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    let current: UpdateSettings = {
      enabled: false,
      channel: "latest",
      nightlyAck: false,
      feature: null,
    };
    const readUpdateSettings = vi.fn(() => Promise.resolve(current));
    const { module, autoUpdater, writeUpdateSettings } =
      await importAutoUpdater(readUpdateSettings);
    writeUpdateSettings.mockImplementation(
      async (_stateDir: string, next: UpdateSettings) => {
        current = next;
      },
    );

    await module.startAutoUpdates(stateDir);
    // Two live timers: the retirement poll and the automatic-check timer.
    expect(setIntervalSpy).toHaveBeenCalledTimes(2);

    await module.setUpdateSettings(stateDir, { ...current, enabled: true });
    expect(setIntervalSpy.mock.calls.map(([, delay]) => delay)).toContain(
      15 * 60 * 1000,
    );

    await module.setUpdateSettings(stateDir, {
      ...current,
      channel: "nightly",
      nightlyAck: true,
    });
    expect(latestInterval(setIntervalSpy).delay).toBe(15 * 60 * 1000);

    await module.setUpdateSettings(stateDir, { ...current, enabled: false });
    expect(latestInterval(setIntervalSpy).delay).toBe(15 * 60 * 1000);
    // The cadence is one constant, so every reconcile above targets the interval
    // the timer already runs at: the schedule stays a single unbroken timer,
    // never torn down and re-armed. If a future per-channel cadence returns, this
    // is the assertion that would flip and force the re-arm path to be covered.
    expect(setIntervalSpy).toHaveBeenCalledTimes(2);
    expect(clearIntervalSpy).not.toHaveBeenCalled();

    // Discovery stays on when updates are disabled; only auto-download is off.
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(autoUpdater.autoDownload).toBe(false);
  });

  it("does not let a stale disabled check clear a concurrently enabled scheduler", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const disabledRead = deferred<UpdateSettings>();
    let current: UpdateSettings = {
      enabled: true,
      channel: "latest",
      nightlyAck: false,
      feature: null,
    };
    const readUpdateSettings = vi
      .fn<() => Promise<UpdateSettings>>()
      .mockResolvedValueOnce(current)
      .mockReturnValueOnce(disabledRead.promise)
      .mockImplementation(() => Promise.resolve(current));
    const { module, autoUpdater, writeUpdateSettings } =
      await importAutoUpdater(readUpdateSettings);
    writeUpdateSettings.mockImplementation(
      async (_stateDir: string, next: UpdateSettings) => {
        current = next;
      },
    );

    await module.startAutoUpdates(stateDir);
    intervalWithDelay(setIntervalSpy, 15 * 60 * 1000)();
    await flushMicrotasks();
    const enable = module.setUpdateSettings(stateDir, {
      ...current,
      enabled: true,
    });
    disabledRead.resolve({ ...current, enabled: false });
    await enable;
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it("coalesces automatic-check ticks while an automatic check is still running", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const slowCheck = deferred();
    const { module, autoUpdater } = await importAutoUpdater();
    autoUpdater.checkForUpdates
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(slowCheck.promise)
      .mockResolvedValueOnce(undefined);

    await module.startAutoUpdates(stateDir);
    const runAutoCheck = intervalWithDelay(setIntervalSpy, 15 * 60 * 1000);
    runAutoCheck();
    await flushMicrotasks();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);

    runAutoCheck();
    runAutoCheck();
    runAutoCheck();
    await flushMicrotasks();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);

    slowCheck.resolve();
    await flushMicrotasks();
    runAutoCheck();
    await flushMicrotasks();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it("unrefs the periodic timer when the runtime supports it", async () => {
    const unref = vi.fn();
    const setIntervalStub = vi.fn((_callback: () => void, _delay?: number) => ({
      unref,
    }));
    vi.stubGlobal("setInterval", setIntervalStub);
    const { module } = await importAutoUpdater();

    await module.startAutoUpdates(stateDir);

    expect(unref).toHaveBeenCalledTimes(2);
  });

  // Regression: electron-updater does NOT treat "already in the cache" as done.
  // A cache hit still runs the download task's completion path, which on macOS
  // copies the whole zip to update.zip and hands Squirrel a fresh install
  // request. With autoDownload left on, that repeated on every check for as
  // long as the user went without quitting.
  it("suspends auto-download while a build is already staged", async () => {
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    const autoDownloadPerCheck: boolean[] = [];
    autoUpdater.checkForUpdates.mockImplementation(() => {
      autoDownloadPerCheck.push(autoUpdater.autoDownload);
      updaterEvents.get("update-available")?.({ version: "2.1.0" });
      return Promise.resolve({
        isUpdateAvailable: true,
        updateInfo: { version: "2.1.0" },
      });
    });

    await module.startAutoUpdates(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    await module.startAutoUpdates(stateDir);

    expect(autoDownloadPerCheck).toEqual([true, false]);
    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
  });

  it("still auto-downloads a build newer than the staged one", async () => {
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockImplementation(() =>
      Promise.resolve({
        isUpdateAvailable: true,
        updateInfo: { version: "2.2.0" },
      }),
    );

    await module.startAutoUpdates(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    await module.startAutoUpdates(stateDir);

    // autoDownload was suspended for the staged 2.1.0, so the newer build has
    // to be fetched explicitly rather than silently skipped.
    expect(autoUpdater.autoDownload).toBe(false);
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  // Regression: the staged clock feeds the latest-channel 48h escalation rule.
  // Re-stamping it on every re-stage meant the clock was never more than one
  // check interval old, so that rule could never fire.
  it("keeps the original staged time when the same build is re-staged", async () => {
    vi.useFakeTimers();
    const stagedAt = new Date("2026-07-17T12:00:00.000Z").getTime();
    vi.setSystemTime(stagedAt);
    const { module, updaterEvents } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    expect(module.getUpdateStatus().stagedAt).toBe(stagedAt);

    vi.setSystemTime(stagedAt + 60 * 60 * 1000);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    expect(module.getUpdateStatus().stagedAt).toBe(stagedAt);

    // A genuinely different build does restart the clock.
    updaterEvents.get("update-downloaded")?.({ version: "2.2.0" });
    expect(module.getUpdateStatus().stagedAt).toBe(stagedAt + 60 * 60 * 1000);
  });

  it("re-arms the escalation timer only for a newly staged build", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const { module, updaterEvents } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    const afterFirst = setIntervalSpy.mock.calls.length;

    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    // Re-arming on a re-stage would push the next evaluation out by another 30
    // minutes every time a background check re-stages the same build, so the
    // loop would never get a turn.
    expect(setIntervalSpy.mock.calls.length).toBe(afterFirst);

    updaterEvents.get("update-downloaded")?.({ version: "2.2.0" });
    expect(setIntervalSpy.mock.calls.length).toBeGreaterThan(afterFirst);
  });

  it.each([false, true])("settles an automatic check without a terminal event (available %s)", async (available) => {
    const h = await importAutoUpdater({ enabled: false, channel: "nightly", nightlyAck: true, feature: null });
    h.autoUpdater.checkForUpdates.mockImplementation(async () => {
      h.updaterEvents.get("checking-for-update")?.();
      return { isUpdateAvailable: available, updateInfo: { version: "2.0.0-nightly.1" } };
    });
    await h.module.startAutoUpdates(stateDir);
    expect(h.module.getUpdateStatus().state).toBe(available ? "available" : "not-available");
  });

  it.each(["manual", "automatic", "return-home"] as const)("aborts a hung %s check before letting a queued retry run", async (kind) => {
    vi.useFakeTimers();
    const h = await importAutoUpdater();
    let requestAborted = false;
    let finishAborting!: () => void;
    const originalRequest = h.autoUpdater.httpExecutor.request;
    originalRequest.mockImplementation(async (_options, token) => {
      try {
        return await token!.createPromise<string>(() => {});
      } finally {
        requestAborted = true;
        await new Promise<void>((resolve) => { finishAborting = resolve; });
      }
    });
    h.autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
      h.updaterEvents.get("checking-for-update")?.();
      await h.autoUpdater.httpExecutor.request({});
    }).mockResolvedValue({ isUpdateAvailable: false, updateInfo: { version: "1.0.0" } });
    const first = kind === "manual" ? h.module.checkForUpdatesNow(stateDir, { requestId: "hung" })
      : kind === "automatic" ? h.module.startAutoUpdates(stateDir) : h.module.returnToHome(stateDir, "hung");
    await vi.advanceTimersByTimeAsync(0);
    const retry = h.module.checkForUpdatesNow(stateDir, { requestId: "retry" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requestAborted).toBe(true);
    if (kind === "automatic") {
      // A background check the user never asked for must not strand its timeout
      // in the UI; it stays "checking" until it settles, then restores quietly.
      expect(h.module.getUpdateStatus().state).toBe("checking");
    } else {
      expect(h.module.getUpdateStatus()).toMatchObject({ state: "error", message: expect.stringContaining("timed out") });
    }
    expect(h.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    finishAborting();
    await first;
    await retry;
    expect(h.autoUpdater.httpExecutor.request).toBe(originalRequest);
    expect(h.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(h.module.getUpdateStatus()).toMatchObject({ state: "not-available", requestId: "retry" });
  });

  it.each([true, false])("reports the updater's own error for a check only when it did not hit the deadline (deadline: %s)", async (deadline) => {
    vi.useFakeTimers();
    const h = await importAutoUpdater();
    const { setMainErrorSink, resetMainErrorCaptureForTests } = await import("./main-error-capture");
    const sink = vi.fn(); setMainErrorSink(sink);
    try {
      const feedError = () => Object.assign(new Error("Cannot parse releases feed"), { code: "ERR_UPDATER_INVALID_RELEASE_FEED" });
      h.autoUpdater.httpExecutor.request.mockImplementation(async (_options, token) => token!.createPromise<string>(() => {}));
      h.autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
        h.updaterEvents.get("checking-for-update")?.();
        try {
          if (!deadline) throw feedError();
          await h.autoUpdater.httpExecutor.request({});
        } catch {
          // electron-updater emits its wrapped error, then rejects the check.
          h.updaterEvents.get("error")?.(feedError());
          throw feedError();
        }
      });
      const checking = h.module.startAutoUpdates(stateDir);
      await vi.advanceTimersByTimeAsync(60_000);
      await checking;
      const reported = sink.mock.calls.filter(([capture]) => capture.category === "update");
      if (deadline) expect(reported).toHaveLength(0);
      else expect(reported.length).toBeGreaterThan(0);
    } finally { resetMainErrorCaptureForTests(); }
  });

  it("still reports install and staging failures while a timed-out check settles", async () => {
    vi.useFakeTimers();
    const h = await importAutoUpdater();
    const { setMainErrorSink, resetMainErrorCaptureForTests } = await import("./main-error-capture");
    const sink = vi.fn(); setMainErrorSink(sink);
    try {
      h.autoUpdater.httpExecutor.request.mockImplementation(async (_options, token) => token!.createPromise<string>(() => {}));
      h.autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
        h.updaterEvents.get("checking-for-update")?.();
        try {
          await h.autoUpdater.httpExecutor.request({});
        } catch (err) {
          // Unrelated install and staging errors land inside the settle window.
          h.module.reportUpdateFailure(new Error("native staging failed"), "install", "stage");
          h.module.reportUpdateFailure(new Error("install failed"), "install");
          h.module.reportUpdateFailure(new Error("cancelled check"), "check");
          h.module.reportUpdateFailure(new Error("cancelled return check"), "return");
          throw err;
        }
      });
      const checking = h.module.startAutoUpdates(stateDir);
      await vi.advanceTimersByTimeAsync(60_000);
      await checking;
      const reported = sink.mock.calls.filter(([capture]) => capture.category === "update");
      expect(reported.map(([capture]) => capture.reason)).toEqual(["stage", "install"]);
    } finally { resetMainErrorCaptureForTests(); }
  });

  it("clears the check deadline before an automatic download continues", async () => {
    vi.useFakeTimers();
    const h = await importAutoUpdater();
    const originalRequest = h.autoUpdater.httpExecutor.request;
    let finishDownload!: () => void;
    h.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true, updateInfo: { version: "2.0.0" },
      downloadPromise: new Promise<void>((resolve) => { finishDownload = resolve; }),
    });
    const checking = h.module.startAutoUpdates(stateDir);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.autoUpdater.httpExecutor.request).toBe(originalRequest);
    finishDownload();
    await checking;
  });

  // A check that starts a download returns its promise WITHOUT awaiting it
  // (AppUpdater marks that `noinspection ES6MissingAwait`). Every path that can
  // force a download therefore has to own it, or the download, the localhost
  // handoff to Squirrel and the native staging behind it outlive the operation
  // that started them — and the queue lets the next one run on top.
  const deferredDownload = () => {
    let finish!: () => void;
    const downloadPromise = new Promise<void>((resolve) => { finish = resolve; });
    return { finish, result: {
      isUpdateAvailable: true,
      updateInfo: { version: "2.0.0" },
      downloadPromise,
    } };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("owns a forced download on the automatic path with auto-download off", async () => {
    // The gate used to be `if (settings.enabled)`, but a stale staged build
    // forces a download precisely WHEN the preference is off — it has to be
    // superseded or quitting installs the channel the user left.
    const h = await importAutoUpdater({
      enabled: false, channel: "latest", nightlyAck: false, feature: null,
    });
    const { finish, result } = deferredDownload();
    h.autoUpdater.checkForUpdates.mockResolvedValue(result);

    let settled = false;
    const checking = h.module.startAutoUpdates(stateDir).then(() => { settled = true; });
    await settle();

    expect(h.autoUpdater.checkForUpdates).toHaveBeenCalled();
    expect(settled).toBe(false);

    finish();
    await checking;
    expect(settled).toBe(true);
  });

  it("holds a manual check open until a forced download finishes", async () => {
    const { module, autoUpdater } = await importAutoUpdater();
    const { finish, result } = deferredDownload();
    autoUpdater.checkForUpdates.mockResolvedValue(result);

    let settled = false;
    const checking = module.checkForUpdatesNow(stateDir).then(() => { settled = true; });
    await settle();
    expect(settled).toBe(false);

    finish();
    await checking;
    expect(settled).toBe(true);
  });

  it("holds return-home open until a forced download finishes", async () => {
    const { module, autoUpdater } = await importAutoUpdater();
    const { finish, result } = deferredDownload();
    autoUpdater.checkForUpdates.mockResolvedValue(result);

    let settled = false;
    const returning = module.returnToHome(stateDir).then(() => { settled = true; });
    await settle();
    expect(settled).toBe(false);

    finish();
    await returning;
    expect(settled).toBe(true);
  });

  it("blocks the next queued operation until a forced download finishes", async () => {
    // The point of owning the download: the queue must not hand the updater to
    // another operation while a handoff is still in flight.
    const { module, autoUpdater } = await importAutoUpdater();
    const { finish, result } = deferredDownload();
    autoUpdater.checkForUpdates
      .mockResolvedValueOnce(result)
      .mockResolvedValue({ isUpdateAvailable: false, updateInfo: { version: "2.0.0" } });

    const first = module.checkForUpdatesNow(stateDir, { requestId: "one" });
    await settle();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    const second = module.checkForUpdatesNow(stateDir, { requestId: "two" });
    await settle();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    finish();
    await Promise.all([first, second]);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  // Regression: electron-updater returns the in-flight promise when a check is
  // already running, so a second caller's events were consumed elsewhere and
  // nothing ever moved the status off "checking". Settings keys its spinner and
  // its disabled Check button off that state, so the page wedged silently.
  it("settles a manual check that resolves without emitting any event", async () => {
    const { module, autoUpdater, statusMessages } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: "1.0.0" },
    });

    await module.checkForUpdatesNow(stateDir, { requestId: "manual-update-1" });

    expect(module.getUpdateStatus().state).toBe("not-available");
    expect(statusMessages().at(-1)?.payload).toMatchObject({
      state: "not-available",
      checkedAt: expect.any(Number),
    });
  });

  it("downloads an event-less manual offer when automatic downloads are enabled when the feed has a build", async () => {
    const { module, autoUpdater } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: "2.5.0" },
    });

    await module.checkForUpdatesNow(stateDir, { requestId: "manual-update-1" });

    expect(module.getUpdateStatus()).toMatchObject({
      state: "downloading",
      version: "2.5.0",
    });
  });

  it("settles an event-less manual check back to the staged build", async () => {
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });

    autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: "2.1.0" },
    });
    await module.checkForUpdatesNow(stateDir, { requestId: "manual-update-2" });

    expect(module.getUpdateStatus()).toMatchObject({
      state: "downloaded",
      version: "2.1.0",
    });
  });

  // Regression: the sidebar's restart row keyed off `state`, which a routine
  // check drives through checking/available/not-available while the staged
  // build is untouched. The row blinked out of existence on every routine check.
  // Regression: stagedVersion/stagedChannel were module state, so a relaunch
  // that did NOT install came back knowing nothing about the build still armed
  // in the cache, and a channel switch after that restart could not be
  // recognised as stranding anything.
  it("remembers a staged build's provenance across a restart", async () => {
    const first = await importAutoUpdater({
      enabled: false,
      channel: "nightly",
      nightlyAck: true,
      feature: null,
    });
    await first.module.checkForUpdatesNow(stateDir);
    first.updaterEvents.get("update-downloaded")?.({
      version: "2.1.0-nightly.1",
      releaseNotes: "Run &lt;ao update&gt; safely\nImproved update reliability",
    });
    // The persist is fire-and-forget real I/O; flushing microtasks cannot land it.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(JSON.parse(readFileSync(nodePath.join(stateDir, "staged-update.json"), "utf8")))
      .toMatchObject({
        version: "2.1.0-nightly.1",
        releaseNotes: "Run <ao update> safely\nImproved update reliability",
      });

    // A fresh process: module state is gone, only the file survives.
    const second = await importAutoUpdaterKeepingStagedFile({
      enabled: false,
      channel: "nightly",
      nightlyAck: true,
      feature: null,
    });
    await second.module.startAutoUpdates(stateDir);
    expect(second.module.getUpdateStatus()).toMatchObject({
      releaseNotes: "Run <ao update> safely\nImproved update reliability",
      staged: { version: "2.1.0-nightly.1" },
    });

    // And the switch that follows is now recognised as stranding it.
    const autoDownloadAtCheck: boolean[] = [];
    second.autoUpdater.checkForUpdates.mockImplementation(() => {
      autoDownloadAtCheck.push(second.autoUpdater.autoDownload);
      return Promise.resolve({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
    });
    await second.module.checkForUpdatesNow(stateDir, {
      settings: { enabled: false, channel: "latest", nightlyAck: false, feature: null },
    });
    expect(autoDownloadAtCheck).toEqual([true]);
  });

  it("backfills notes when an older staged record rediscovers the same nightly", async () => {
    const version = "1.0.1-nightly.202608231517";
    const stagedAt = Date.now() - 60_000;
    writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({
      version,
      stagedAt,
      channel: "nightly",
    }));
    const resourcesPath = mkdtempSync(nodePath.join(os.tmpdir(), "ao-staged-nightly-notes-"));
    writeFileSync(
      nodePath.join(resourcesPath, "app-update.yml"),
      "provider: github\nowner: Untrivial-ai\nrepo: agent-orchestrator\n",
    );
    const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: resourcesPath });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify([{
          tag_name: `v${version}`,
          draft: false,
          prerelease: true,
          body: "<ul><li>Fixed the restart dialog</li><li>Improved update reliability</li></ul>",
          assets: [{ name: "nightly-linux.yml" }],
        }]), { status: 200 }),
      ),
    );

    try {
      const harness = await importAutoUpdaterKeepingStagedFile({
        enabled: false,
        channel: "nightly",
        nightlyAck: true,
        feature: null,
      });
      await harness.module.startAutoUpdates(stateDir);

      expect(harness.module.getUpdateStatus()).toMatchObject({
        releaseNotes: "- Fixed the restart dialog\n- Improved update reliability",
        staged: { version, stagedAt },
      });
      expect(harness.autoUpdater.downloadUpdate).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(JSON.parse(readFileSync(nodePath.join(stateDir, "staged-update.json"), "utf8")))
        .toMatchObject({
          version,
          stagedAt,
          releaseNotes: "- Fixed the restart dialog\n- Improved update reliability",
        });
    } finally {
      vi.unstubAllGlobals();
      if (originalResourcesPath) {
        Object.defineProperty(process, "resourcesPath", originalResourcesPath);
      } else {
        Reflect.deleteProperty(process, "resourcesPath");
      }
      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });

  it("keeps staged notes on the staged stamp when a later check offers a newer build", async () => {
    const { module, updaterEvents, statusMessages } = await importAutoUpdater();
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({
      version: "2.0.0",
      releaseNotes: "Staged release notes",
    });

    // The top-level notes follow `version`; the staged build keeps its own on
    // the stamp, so the restart dialog never pairs 2.0.0 with 2.1.0's notes.
    updaterEvents.get("update-available")?.({
      version: "2.1.0",
      releaseNotes: "Newer offered release notes",
    });
    expect(statusMessages().at(-1)?.payload).toMatchObject({
      state: "available",
      version: "2.1.0",
      releaseNotes: "Newer offered release notes",
      staged: { version: "2.0.0", releaseNotes: "Staged release notes" },
    });

    updaterEvents.get("checking-for-update")?.();
    expect(statusMessages().at(-1)?.payload).toMatchObject({
      state: "checking",
      releaseNotes: "Staged release notes",
      staged: { version: "2.0.0", releaseNotes: "Staged release notes" },
    });
    expect(module.getUpdateStatus()).toMatchObject({
      state: "checking",
      releaseNotes: "Staged release notes",
      staged: { version: "2.0.0", releaseNotes: "Staged release notes" },
    });
  });

  it("keeps staged records without release notes backward compatible", async () => {
    writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({
      version: "2.1.0",
      stagedAt: Date.now(),
      channel: "latest",
    }));

    const harness = await importAutoUpdaterKeepingStagedFile();
    await harness.module.startAutoUpdates(stateDir);

    expect(harness.module.getUpdateStatus()).toMatchObject({
      staged: { version: "2.1.0" },
    });
    expect(harness.module.getUpdateStatus()).not.toHaveProperty("releaseNotes");
  });

  it("drops persisted provenance once that build is the running version", async () => {
    const first = await importAutoUpdater();
    await first.module.checkForUpdatesNow(stateDir);
    // The harness reports app.getVersion() as 1.0.0.
    first.updaterEvents.get("update-downloaded")?.({ version: "1.0.0" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const second = await importAutoUpdaterKeepingStagedFile();
    await second.module.startAutoUpdates(stateDir);
    expect(second.module.getUpdateStatus().staged).toBeUndefined();
  });

  it("drops an older staged build from the running channel", async () => {
    writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({
      version: "0.12.13-nightly.202609070711",
      stagedAt: Date.now(),
      channel: "nightly",
    }));

    const harness = await importAutoUpdaterKeepingStagedFile(
      { enabled: false, channel: "nightly", nightlyAck: true, feature: null },
      { version: "0.12.13-nightly.202609070850" },
    );
    await harness.module.startAutoUpdates(stateDir);

    expect(harness.module.getUpdateStatus().staged).toBeUndefined();
  });

  it("drops an older staged build from another channel", async () => {
    writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({
      version: "0.12.10-nightly.1",
      stagedAt: Date.now(),
      channel: "nightly",
    }));

    const harness = await importAutoUpdaterKeepingStagedFile(
      { enabled: false, channel: "nightly", nightlyAck: true, feature: null },
      { version: "0.12.11" },
    );
    await harness.module.startAutoUpdates(stateDir);

    expect(harness.module.getUpdateStatus().staged).toBeUndefined();
    expect(harness.autoUpdater.autoInstallOnAppQuit).toBe(false);
    await expect(harness.module.quitAndInstallUpdate()).rejects.toThrow(/Check for updates/);
  });

  // Regression: electron-updater keeps its request open when a download stops
  // receiving bytes, so the last percentage stuck forever, the serialized
  // updater queue stayed occupied, and nothing offered a retry.
  it("cancels a download that stops advancing and offers a retry", async () => {
    vi.useFakeTimers();
    const { module, autoUpdater, updaterEvents, statusMessages } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
    const cancel = vi.fn();
    autoUpdater.downloadUpdate.mockImplementation((token: { cancel?: () => void } | undefined) => {
      if (token) token.cancel = cancel;
      return new Promise(() => undefined);
    });

    void module.downloadUpdateNow("manual-download-1");
    await flushMicrotasks();
    updaterEvents.get("download-progress")?.({ percent: 37 });
    expect(statusMessages().at(-1)?.payload).toMatchObject({ state: "downloading", percent: 37 });

    // Just short of the window: still considered alive.
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000 - 1);
    expect(cancel).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(statusMessages().at(-1)?.payload).toMatchObject({
      state: "error",
      message: "Download stopped responding. Try again.",
    });
  });

  it("keeps a slow but advancing download alive", async () => {
    vi.useFakeTimers();
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
    const cancel = vi.fn();
    autoUpdater.downloadUpdate.mockImplementation((token: { cancel?: () => void } | undefined) => {
      if (token) token.cancel = cancel;
      return new Promise(() => undefined);
    });

    void module.downloadUpdateNow();
    await flushMicrotasks();
    // Progress every 90 seconds for five minutes: slow, but never stalled.
    for (const percent of [10, 20, 30, 40]) {
      updaterEvents.get("download-progress")?.({ percent });
      await vi.advanceTimersByTimeAsync(90 * 1000);
    }
    expect(cancel).not.toHaveBeenCalled();
  });

  it("does not replace the stall message with a cancellation error", async () => {
    vi.useFakeTimers();
    const { module, autoUpdater, updaterEvents, statusMessages } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
    autoUpdater.downloadUpdate.mockImplementation((token: { cancel?: () => void } | undefined) => {
      if (token) token.cancel = () => undefined;
      return new Promise(() => undefined);
    });

    void module.downloadUpdateNow();
    await flushMicrotasks();
    updaterEvents.get("download-progress")?.({ percent: 12 });
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);

    // electron-updater surfaces our own cancellation as an error; the retry
    // wording already on screen is more useful than "cancelled".
    updaterEvents.get("error")?.(new Error("Cancelled"));
    expect(statusMessages().at(-1)?.payload).toMatchObject({
      message: "Download stopped responding. Try again.",
    });
  });

  it("stamps the staged build onto every status, including transient ones", async () => {
    vi.useFakeTimers();
    const stagedAt = new Date("2026-07-17T12:00:00.000Z").getTime();
    vi.setSystemTime(stagedAt);
    const { module, updaterEvents, statusMessages } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    updaterEvents.get("checking-for-update")?.();

    expect(statusMessages().at(-1)?.payload).toMatchObject({
      state: "checking",
      staged: { version: "2.1.0", stagedAt, escalated: false },
    });
  });

  // Regression: staging is not reversible. A completed download hands the build
  // to Squirrel and the resulting ShipIt waits for the app to exit, so clearing
  // autoInstallOnAppQuit afterwards does not disarm it. Switching nightly ->
  // stable used to install the NIGHTLY on the next quit while Settings said
  // "Restart to switch to Stable". The only way out is to stage the right build
  // over it, so the replacement download is forced.
  it("forces the replacement download when a channel switch strands a staged build", async () => {
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater({
      enabled: false,
      channel: "nightly",
      nightlyAck: true,
      feature: null,
    });

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0-nightly.1" });
    expect(module.getUpdateStatus().state).toBe("downloaded");

    const autoDownloadAtCheck: boolean[] = [];
    autoUpdater.checkForUpdates.mockImplementation(() => {
      autoDownloadAtCheck.push(autoUpdater.autoDownload);
      return Promise.resolve({
        isUpdateAvailable: true,
        updateInfo: { version: "2.0.0" },
      });
    });

    await module.checkForUpdatesNow(stateDir, {
      settings: { enabled: false, channel: "latest", nightlyAck: false, feature: null },
      requestId: "channel-update-1",
    });

    // Downloaded even though automatic updates are off.
    expect(autoDownloadAtCheck).toEqual([true]);
    // And the stranded build stops being advertised as ready to install.
    expect(module.getUpdateStatus().state).not.toBe("downloaded");
    expect(module.getUpdateStatus().staged).toBeUndefined();
  });

  it("leaves auto-download off for a manual check on the staged build's own channel", async () => {
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater({
      enabled: false,
      channel: "nightly",
      nightlyAck: true,
      feature: null,
    });

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0-nightly.1" });

    const autoDownloadAtCheck: boolean[] = [];
    autoUpdater.checkForUpdates.mockImplementation(() => {
      autoDownloadAtCheck.push(autoUpdater.autoDownload);
      return Promise.resolve({ isUpdateAvailable: false, updateInfo: { version: "2.1.0-nightly.1" } });
    });

    await module.checkForUpdatesNow(stateDir, {
      settings: { enabled: false, channel: "nightly", nightlyAck: true, feature: null },
      requestId: "manual-update-1",
    });

    expect(autoDownloadAtCheck).toEqual([false]);
    // Nothing was stranded, so the staged build survives the re-check.
    expect(module.getUpdateStatus().state).toBe("downloaded");
  });

  it("supersedes a pinned PR build when returning to the home channel", async () => {
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater({
      enabled: false,
      channel: "latest",
      nightlyAck: false,
      feature: { pr: 4729 },
    });

    await module.checkForUpdatesNow(stateDir);
    expect(autoUpdater.channel).toBe("pr4729");
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0-pr4729.1" });

    const autoDownloadAtCheck: boolean[] = [];
    autoUpdater.checkForUpdates.mockImplementation(() => {
      autoDownloadAtCheck.push(autoUpdater.autoDownload);
      return Promise.resolve({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
    });

    await module.returnToHome(stateDir, "feature-update-1");

    expect(autoUpdater.channel).toBe("latest");
    expect(autoDownloadAtCheck).toEqual([true]);
    expect(module.getUpdateStatus().staged).toBeUndefined();
  });

  it("keeps the escalation timer off once a stranded build is discarded", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const { module, updaterEvents } = await importAutoUpdater({
      enabled: false,
      channel: "nightly",
      nightlyAck: true,
      feature: null,
    });

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0-nightly.1" });
    const armed = setIntervalSpy.mock.results.length;
    expect(armed).toBeGreaterThan(0);

    await module.checkForUpdatesNow(stateDir, {
      settings: { enabled: false, channel: "latest", nightlyAck: false, feature: null },
    });

    // The discarded build must not keep an escalation loop alive nudging the
    // user to restart into a channel they left.
    expect(module.getUpdateStatus().staged).toBeUndefined();
    expect(module.getUpdateStatus().stagedAt).toBeUndefined();
  });
});

describe("returnToHome", () => {
  // stateDir comes from the per-test beforeEach above.

  it("clears only the feature pin, preserves home channel/prefs, and checks", async () => {
    const { module, autoUpdater, updateUpdateSettings } =
      await importAutoUpdater({
        enabled: true,
        channel: "nightly",
        nightlyAck: true,
        feature: { pr: 2270 },
      });

    await module.returnToHome(stateDir, "req-1");

    // The pin is cleared via a single read-modify-write; applying that updater
    // preserves every field except feature.
    expect(updateUpdateSettings).toHaveBeenCalledTimes(1);
    const clear = updateUpdateSettings.mock.calls[0]?.[1] as (
      c: UpdateSettings,
    ) => UpdateSettings;
    expect(
      clear({
        enabled: true,
        channel: "nightly",
        nightlyAck: true,
        feature: { pr: 2270 },
      }),
    ).toEqual({
      enabled: true,
      channel: "nightly",
      nightlyAck: true,
      feature: null,
    });
    // The feed resolves the home channel (not the pr<N> feed) and a check runs.
    expect(autoUpdater.channel).toBe("nightly");
    expect(autoUpdater.allowPrerelease).toBe(true);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("checks the home channel even when nothing is pinned", async () => {
    const { module, autoUpdater, updateUpdateSettings } =
      await importAutoUpdater({
        enabled: true,
        channel: "latest",
        nightlyAck: false,
        feature: null,
      });

    await module.returnToHome(stateDir);

    const clear = updateUpdateSettings.mock.calls[0]?.[1] as (
      c: UpdateSettings,
    ) => UpdateSettings;
    const current: UpdateSettings = {
      enabled: true,
      channel: "latest",
      nightlyAck: false,
      feature: null,
    };
    expect(clear(current)).toBe(current); // no pin -> unchanged
    expect(autoUpdater.channel).toBe("latest");
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("names a failed return-home check as a failed return (#5755)", async () => {
    const { module, autoUpdater } = await importAutoUpdater({
      enabled: true,
      channel: "latest",
      nightlyAck: false,
      feature: { pr: 7 },
    });
    autoUpdater.checkForUpdates.mockRejectedValueOnce(
      Object.assign(new Error("503 Service Unavailable\nHeaders: {}"), { name: "HttpError", statusCode: 503 }),
    );

    await module.returnToHome(stateDir, "req-return");

    expect(module.getUpdateStatus()).toMatchObject({
      state: "error",
      requestId: "req-return",
      message: "Couldn't return to your update channel — the update server isn't available right now. Try again in a few minutes.",
      errorInfo: { kind: "unavailable", phase: "return" },
    });
  });

  it("reports unsupported in dev (unpackaged) without touching settings", async () => {
    const { module, autoUpdater, updateUpdateSettings } =
      await importAutoUpdater(
        {
          enabled: true,
          channel: "latest",
          nightlyAck: false,
          feature: { pr: 2270 },
        },
        { isPackaged: false },
      );

    await module.returnToHome(stateDir, "req-2");

    expect(updateUpdateSettings).not.toHaveBeenCalled();
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });
});

// stubProcess swaps process.platform/execPath for one test. The install
// preflight reads both at call time, so no module re-import is needed after
// the swap, but the restore MUST run even when the assertion throws.
function stubProcess(platform: NodeJS.Platform, execPath: string): () => void {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const originalExecPath = Object.getOwnPropertyDescriptor(process, "execPath")!;
  Object.defineProperty(process, "platform", { value: platform });
  Object.defineProperty(process, "execPath", { value: execPath });
  return () => {
    Object.defineProperty(process, "platform", originalPlatform);
    Object.defineProperty(process, "execPath", originalExecPath);
  };
}

// Builds a real bundle-shaped tree so the writability checks run against the
// filesystem rather than a stub. Returns the exec path inside it.
function makeBundle(name = "Agent Orchestrator.app"): { root: string; bundle: string; execPath: string } {
  const root = mkdtempSync(nodePath.join(os.tmpdir(), "ao-updater-perm-"));
  const bundle = nodePath.join(root, name);
  mkdirSync(nodePath.join(bundle, "Contents", "MacOS"), { recursive: true });
  return {
    root,
    bundle,
    execPath: nodePath.join(bundle, "Contents", "MacOS", "agent-orchestrator"),
  };
}

const TRANSLOCATED_EXEC_PATH =
  "/private/var/folders/hg/vkmz93d1T/T/AppTranslocation/0AC4-11EE/d/Agent Orchestrator.app/Contents/MacOS/agent-orchestrator";

describe("quitAndInstallUpdate", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it.each(["missing", "inherited"])("blocks restart and install on quit with a %s AppImage", async (reason) => {
    const image = nodePath.join(stateDir, "Orchestrator.AppImage");
    const restore = stubProcess("linux", reason === "missing" ? "/tmp/.mount_ao/ao" : "/opt/ao/ao");
    writeFileSync(image, "", { mode: 0o755 });
    vi.stubEnv("APPIMAGE", image);
    try {
      const { module, appEvents, autoUpdater, updaterEvents } = await importAutoUpdater();
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
      expect(autoUpdater.autoInstallOnAppQuit).toBe(reason === "missing");
      if (reason === "missing") rmSync(image);
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/AppImage/);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      appEvents.emit("quit");
      expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      restore();
    }
  });

  it.skipIf(hostPlatform.value !== "linux").each(["removed", "not executable", "replaced", "truncated"])("protects the running image when the confirmed AppImage is %s during draft flush", async (fault) => {
    const image = nodePath.join(stateDir, "Orchestrator.AppImage");
    const installer = nodePath.join(stateDir, "new.AppImage");
    const restore = stubProcess("linux", "/tmp/.mount_ao/ao");
    writeFileSync(image, "old", { mode: 0o755 });
    writeFileSync(installer, "new", { mode: 0o755 });
    vi.stubEnv("APPIMAGE", image);
    try {
      const { module, appEvents, autoUpdater, updaterEvents } = await importAutoUpdater();
      await module.startAutoUpdates(stateDir);
      autoUpdater.installerPath = installer;
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
      const markerDir = nodePath.join(stateDir, "update-restart");
      writeFileSync(markerDir, "not a directory");
      await expect(module.quitAndInstallUpdate("2.0.0")).rejects.toThrow(/restart request/);
      expect(module.isUpdateRestartRequested()).toBe(false);
      rmSync(markerDir);
      const confirming = new Promise<void>((resolve) => appEvents.once("before-quit", resolve));
      const origin = fault === "removed" ? "remote" : "local";
      const handoff = module.quitAndInstallUpdate("2.0.0", origin);
      await confirming;
      autoUpdater.checkForUpdates.mockClear().mockImplementationOnce(async () => {
        rmSync(installer);
        return { isUpdateAvailable: true, updateInfo: { version: "3.0.0" } };
      });
      await module.checkForUpdatesNow(stateDir);
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
      expect(readFileSync(installer, "utf8")).toBe("new");
      const flag = nodePath.join(stateDir, "update-restart", "relaunch-flag.json");
      expect(existsSync(flag)).toBe(true);
      if (fault === "removed") rmSync(installer);
      else if (fault === "not executable") chmodSync(installer, 0o644);
      else if (fault === "truncated") writeFileSync(installer, "n");
      else {
        writeFileSync(installer + ".tmp", "bad", { mode: 0o755 });
        renameSync(installer + ".tmp", installer);
      }
      expect(module.installPendingAppImageUpdate()).toBe(false);
      await expect(handoff).rejects.toMatchObject({ code: origin === "remote" ? "REMOTE_APP_UPDATE_FAILED" : "UPDATE_NOT_READY" });
      expect(autoUpdater.downloadedUpdateHelper.clear).toHaveBeenCalledOnce();
      expect(existsSync(flag)).toBe(false);
      expect(module.isUpdateRestartRequested()).toBe(false);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      appEvents.emit("quit");
      expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
      expect(readFileSync(image, "utf8")).toBe("old");
    } finally {
      vi.unstubAllEnvs();
      restore();
    }
  });

  it.skipIf(hostPlatform.value !== "linux")("accepts a fresh same-version download for a read-only AppImage in a writable directory", async () => {
    const image = nodePath.join(stateDir, "Orchestrator.AppImage");
    const installer = nodePath.join(stateDir, "new.AppImage");
    const restore = stubProcess("linux", "/tmp/.mount_ao/ao");
    writeFileSync(image, "old", { mode: 0o555 });
    writeFileSync(installer, "first", { mode: 0o755 });
    vi.stubEnv("APPIMAGE", image);
    try {
      const { module, appEvents, autoUpdater, updaterEvents } = await importAutoUpdater();
      await module.startAutoUpdates(stateDir);
      autoUpdater.installerPath = installer;
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
      writeFileSync(installer + ".tmp", "second", { mode: 0o755 });
      renameSync(installer + ".tmp", installer);
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
      expect(module.getInstallBlocker()).toBeUndefined();
      appEvents.emit("quit");
      expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      restore();
    }
  });

  it.skipIf(hostPlatform.value !== "linux")("only swaps an AppImage once after a cancelled quit and a second restart request", async () => {
    const image = nodePath.join(stateDir, "Orchestrator.AppImage");
    const restore = stubProcess("linux", "/tmp/.mount_ao/ao");
    writeFileSync(image, "old", { mode: 0o755 });
    vi.stubEnv("APPIMAGE", image);
    try {
      const { module, appEvents, autoUpdater, updaterEvents } = await importAutoUpdater();
      await module.startAutoUpdates(stateDir);
      autoUpdater.installerPath = nodePath.join(stateDir, "new.AppImage");
      writeFileSync(autoUpdater.installerPath, "new", { mode: 0o755 });
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
      appEvents.once("before-quit", module.clearUpdateRestartRequest);
      autoUpdater.quitAndInstall.mockImplementationOnce(() => writeFileSync(image, "new"));
      await module.quitAndInstallUpdate("2.0.0");
      expect(readFileSync(image, "utf8")).toBe("old");
      expect(module.isUpdateRestartRequested()).toBe(false);
      const confirming = new Promise<void>((resolve) => appEvents.once("before-quit", resolve));
      const handoff = module.quitAndInstallUpdate("2.0.0");
      await confirming;
      updaterEvents.get("error")?.(new Error("background check failed during draft flush"));
      expect(module.isUpdateRestartRequested()).toBe(true);
      expect(module.installPendingAppImageUpdate()).toBe(true);
      await handoff;
      updaterEvents.get("error")?.(new Error("background check failed during teardown"));
      expect(module.isUpdateRestartRequested()).toBe(true);
      expect(module.installPendingAppImageUpdate()).toBe(true);
      appEvents.emit("quit");
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledOnce();
      expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
      expect(readFileSync(image, "utf8")).toBe("new");
    } finally {
      vi.unstubAllEnvs();
      restore();
    }
  });

  async function requestQuit(preserveAgents: () => boolean) {
    const requestShutdown = vi.fn(async (_port: number, _body: { stopAgents: boolean; appRunId: string }) => ({ ok: true, status: 202 }));
    await requestDesktopShutdown({
      keepAlive: false,
      appRunId: "run-1",
      status: { state: "ready", pid: 123, port: 3002 },
      preserveAgents,
      readRunInfo: async () => ({ pid: 123, port: 3002, startedAtMs: 0, owner: "app", appRunId: "run-1" }),
      requestShutdown,
    });
    expect(requestShutdown).toHaveBeenCalledOnce();
    return requestShutdown.mock.calls[0][1];
  }

  it.each(["darwin", "win32", "linux"] as const)("preserves agents during update quit and stops them after cancellation on %s", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    try {
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
      let shutdown: ReturnType<typeof requestQuit> | undefined;
      autoUpdater.quitAndInstall.mockImplementation(() => {
        shutdown = requestQuit(module.isUpdateRestartRequested);
      });
      await module.quitAndInstallUpdate();
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledOnce();
      expect(await shutdown).toEqual({ stopAgents: false, appRunId: "run-1" });
      module.clearUpdateRestartRequest();
      expect(await requestQuit(module.isUpdateRestartRequested)).toEqual({ stopAgents: true, appRunId: "run-1" });
      await module.quitAndInstallUpdate();
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(2);
      expect(await shutdown).toEqual({ stopAgents: false, appRunId: "run-1" });
    } finally { restore(); }
  });

  it.each(["win32", "linux"] as const)("stops agents on an ordinary quit after a synchronous install failure on %s", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    try {
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
      autoUpdater.quitAndInstall.mockImplementationOnce(() => { throw new Error("installer failed"); });
      await expect(module.quitAndInstallUpdate()).rejects.toThrow("installer failed");
      expect(await requestQuit(module.isUpdateRestartRequested)).toEqual({ stopAgents: true, appRunId: "run-1" });
    } finally { restore(); }
  });

  it.each(["win32", "linux"] as const)("stops agents on an ordinary quit after an asynchronous install failure on %s", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    try {
      const { module, updaterEvents } = await importAutoUpdater();
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
      const failed = vi.fn();
      module.setUpdateRestartFailureHandler(failed);
      await module.quitAndInstallUpdate();
      updaterEvents.get("error")?.(new Error("installer failed"));
      expect(failed).toHaveBeenCalledOnce();
      expect(await requestQuit(module.isUpdateRestartRequested)).toEqual({ stopAgents: true, appRunId: "run-1" });
    } finally { restore(); }
  });

  it("keeps native staging ready when Finder renamed the running app", async () => {
    const bundle = makeBundle("Agent Orchestrator 2.app");
    const restore = stubProcess("darwin", bundle.execPath);
    vi.spyOn(os, "homedir").mockReturnValue(bundle.root);
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const shipIt = nodePath.join(bundle.root, "Library", "Caches", "dev.agent-orchestrator.desktop.ShipIt");
    const extracted = nodePath.join(shipIt, "update.fixture", "Agent Orchestrator.app", "Contents");
    mkdirSync(extracted, { recursive: true });
    writeFileSync(nodePath.join(shipIt, "ShipItState.plist"), "fixture");
    writeFileSync(nodePath.join(extracted, "Info.plist"), "fixture");
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater, startMacUpdateProgress } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await module.startAutoUpdates(stateDir);
      const periodicCheck = intervalWithDelay(setIntervalSpy, 15 * 60 * 1000);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      nativeAutoUpdater.emit("update-downloaded");
      expect(module.getUpdateStatus().staged?.ready).toBeUndefined();

      periodicCheck();
      await vi.waitFor(() => expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2));
      expect(module.getUpdateStatus().staged?.ready).toBeUndefined();
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();

      startMacUpdateProgress.mockResolvedValueOnce({ assertAlive: vi.fn(), fail: vi.fn(async () => undefined) });
      await module.quitAndInstallUpdate("2.1.0");
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    } finally {
      restore();
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it("drops an in-process macOS stage whose native files disappeared and checks again", async () => {
    const bundle = makeBundle();
    const restore = stubProcess("darwin", bundle.execPath);
    vi.spyOn(os, "homedir").mockReturnValue(bundle.root);
    const shipIt = nodePath.join(bundle.root, "Library", "Caches", "dev.agent-orchestrator.desktop.ShipIt");
    const extracted = nodePath.join(shipIt, "update.fixture", "Agent Orchestrator.app", "Contents");
    try {
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      expect(module.getUpdateStatus().staged?.ready).toBe(false);
      mkdirSync(extracted, { recursive: true });
      writeFileSync(nodePath.join(shipIt, "ShipItState.plist"), "fixture");
      writeFileSync(nodePath.join(extracted, "Info.plist"), "fixture");
      expect(module.getUpdateStatus().staged?.ready).toBeUndefined();

      rmSync(shipIt, { recursive: true });
      expect(module.getUpdateStatus().staged?.ready).toBe(false);
      autoUpdater.checkForUpdates.mockImplementation(async () => ({
        isUpdateAvailable: true,
        updateInfo: { version: "2.2.0" },
        downloadPromise: autoUpdater.autoDownload ? Promise.resolve() : undefined,
      }));

      await expect(module.quitAndInstallUpdate("2.1.0")).rejects.toThrow(/staged update files are missing/);
      await flushMicrotasks();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(autoUpdater.autoDownload).toBe(true);
      expect(module.getUpdateStatus().staged).toBeUndefined();
    } finally {
      restore();
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it("releases a pending install when native staging disappears before the helper responds", async () => {
    const bundle = makeBundle();
    const restore = stubProcess("darwin", bundle.execPath);
    vi.spyOn(os, "homedir").mockReturnValue(bundle.root);
    const shipIt = nodePath.join(bundle.root, "Library", "Caches", "dev.agent-orchestrator.desktop.ShipIt");
    const extracted = nodePath.join(shipIt, "update.fixture", "Agent Orchestrator.app", "Contents");
    mkdirSync(extracted, { recursive: true });
    writeFileSync(nodePath.join(shipIt, "ShipItState.plist"), "fixture");
    writeFileSync(nodePath.join(extracted, "Info.plist"), "fixture");
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater, startMacUpdateProgress } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      nativeAutoUpdater.emit("update-downloaded");
      const progress = { assertAlive: vi.fn(), fail: vi.fn(async () => undefined) };
      const handshake = deferred<typeof progress>();
      startMacUpdateProgress.mockReturnValueOnce(handshake.promise);
      const install = module.quitAndInstallUpdate("2.1.0");
      const abandoned = expect(install).rejects.toThrow(/staged update files are missing/);
      await vi.waitFor(() => expect(startMacUpdateProgress).toHaveBeenCalledOnce());

      rmSync(shipIt, { recursive: true });
      await expect(module.quitAndInstallUpdate("2.1.0")).rejects.toThrow(/staged update files are missing/);
      await abandoned;
      await flushMicrotasks();
      // Startup check + pre-restart freshness check + recovery check after staging loss.
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      expect(module.getUpdateStatus().staged).toBeUndefined();

      handshake.resolve(progress);
      await flushMicrotasks();
      expect(progress.assertAlive).not.toHaveBeenCalled();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally {
      restore();
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it("releases a pending install on the next periodic check without another click", async () => {
    const bundle = makeBundle();
    const restore = stubProcess("darwin", bundle.execPath);
    vi.spyOn(os, "homedir").mockReturnValue(bundle.root);
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const shipIt = nodePath.join(bundle.root, "Library", "Caches", "dev.agent-orchestrator.desktop.ShipIt");
    const extracted = nodePath.join(shipIt, "update.fixture", "Agent Orchestrator.app", "Contents");
    mkdirSync(extracted, { recursive: true });
    writeFileSync(nodePath.join(shipIt, "ShipItState.plist"), "fixture");
    writeFileSync(nodePath.join(extracted, "Info.plist"), "fixture");
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater, startMacUpdateProgress } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await module.startAutoUpdates(stateDir);
      const periodicCheck = intervalWithDelay(setIntervalSpy, 15 * 60 * 1000);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      nativeAutoUpdater.emit("update-downloaded");
      const handshake = deferred<Awaited<ReturnType<typeof startMacUpdateProgress>>>();
      startMacUpdateProgress.mockReturnValueOnce(handshake.promise);
      const install = module.quitAndInstallUpdate("2.1.0");
      const abandoned = expect(install).rejects.toThrow(/staged update files are missing/);
      await vi.waitFor(() => expect(startMacUpdateProgress).toHaveBeenCalledOnce());

      periodicCheck();
      await flushMicrotasks();
      // Startup check + pre-restart freshness check; periodic check stays queued while helper waits.
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
      rmSync(shipIt, { recursive: true });
      periodicCheck();
      await abandoned;
      await vi.waitFor(() => expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3));
      expect(module.getUpdateStatus().staged).toBeUndefined();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();

      handshake.resolve({ assertAlive: vi.fn(), fail: vi.fn(async () => undefined) });
      await flushMicrotasks();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally {
      restore();
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it("clears a retained restart request when its native staging disappears", async () => {
    const bundle = makeBundle();
    const restore = stubProcess("darwin", bundle.execPath);
    vi.spyOn(os, "homedir").mockReturnValue(bundle.root);
    const shipIt = nodePath.join(bundle.root, "Library", "Caches", "dev.agent-orchestrator.desktop.ShipIt");
    const extracted = nodePath.join(shipIt, "update.fixture", "Agent Orchestrator.app", "Contents");
    mkdirSync(extracted, { recursive: true });
    writeFileSync(nodePath.join(shipIt, "ShipItState.plist"), "fixture");
    writeFileSync(nodePath.join(extracted, "Info.plist"), "fixture");
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater, startMacUpdateProgress } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      nativeAutoUpdater.emit("update-downloaded");
      const progress = { assertAlive: vi.fn(), fail: vi.fn(async () => undefined) };
      startMacUpdateProgress.mockResolvedValueOnce(progress);
      const restoreWindow = vi.fn();
      module.setUpdateRestartFailureHandler(restoreWindow);
      await module.quitAndInstallUpdate("2.1.0");
      expect(module.isUpdateRestartRequested()).toBe(true);
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);

      rmSync(shipIt, { recursive: true });
      await expect(module.quitAndInstallUpdate("2.1.0")).rejects.toThrow(/staged update files are missing/);
      expect(module.isUpdateRestartRequested()).toBe(false);
      expect(progress.fail).toHaveBeenCalledWith(expect.stringContaining("staged update files are missing"));
      expect(restoreWindow).toHaveBeenCalledOnce();
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    } finally {
      restore();
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it("requires new confirmation before downloading a changed remembered target", async () => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "2.1.0", stagedAt: Date.now(), channel: "latest" }));
      const { module, autoUpdater, updaterEvents, startMacUpdateProgress } = await importAutoUpdater({ enabled: false, channel: "latest", nightlyAck: false, feature: null });
      await module.startAutoUpdates(stateDir);
      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.2.0", releaseNotes: "New release B" } });
      autoUpdater.downloadUpdate.mockImplementation(async () => {
        updaterEvents.get("update-downloaded")?.({ version: "2.2.0" });
        return [];
      });
      await expect(module.quitAndInstallUpdate("2.1.0")).resolves.toEqual({
        state: "confirmation-required", version: "2.2.0", releaseNotes: "New release B",
      });
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
      expect(startMacUpdateProgress).not.toHaveBeenCalled();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      await module.quitAndInstallUpdate("2.2.0");
      expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    } finally { restore(); }
  });

  it("does not install a newer build already staged after the dialog opened", async () => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      const { module, autoUpdater, updaterEvents, startMacUpdateProgress } = await importAutoUpdater();
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.2.0", releaseNotes: "Staged release B" });
      await expect(module.quitAndInstallUpdate("2.1.0")).resolves.toMatchObject({ state: "confirmation-required", version: "2.2.0", releaseNotes: "Staged release B" });
      expect(startMacUpdateProgress).not.toHaveBeenCalled();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      await module.quitAndInstallUpdate("2.2.0");
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    } finally { restore(); }
  });

  it.each([
    ["darwin", "nightly", "0.15.11-nightly.202612190800", "0.15.11-nightly.202612191000"],
    ["darwin", "latest", "2.1.0", "2.2.0"],
    ["win32", "nightly", "0.15.11-nightly.202612190800", "0.15.11-nightly.202612191000"],
    ["linux", "latest", "2.1.0", "2.2.0"],
  ] as const)("downloads and installs the latest %s build on direct restart (%s)", async (platform, channel, staged, latest) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    const resourcesPath = mkdtempSync(nodePath.join(os.tmpdir(), "ao-restart-latest-"));
    writeFileSync(nodePath.join(resourcesPath, "app-update.yml"), "provider: github\nowner: Untrivial-ai\nrepo: agent-orchestrator\n");
    const origResources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: resourcesPath });
    const manifest = platform === "darwin" ? "nightly-mac.yml" : platform === "linux" ? "nightly-linux.yml" : "nightly.yml";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([
      { tag_name: `v${latest}`, draft: false, prerelease: true, assets: [{ name: manifest }] },
      { tag_name: `v${staged}`, draft: false, prerelease: true, assets: [{ name: manifest }] },
    ]), { status: 200 })));
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater } = await importAutoUpdater(
        { enabled: false, channel, nightlyAck: channel === "nightly", feature: null },
        { nativeReadyManually: platform === "darwin", version: channel === "nightly" ? "0.15.11-nightly.202612180800" : "1.0.0" },
      );
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: staged });
      if (platform === "darwin") nativeAutoUpdater.emit("update-downloaded");

      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: latest } });
      autoUpdater.downloadUpdate.mockImplementation(async () => { updaterEvents.get("update-downloaded")?.({ version: latest }); return []; });

      const install = module.quitAndInstallUpdate();
      if (platform === "darwin") {
        await vi.waitFor(() => expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1));
        expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
        nativeAutoUpdater.emit("update-downloaded");
      }
      await install;
      expect(module.getUpdateStatus().staged?.version).toBe(latest);
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      if (origResources) Object.defineProperty(process, "resourcesPath", origResources);
      else delete (process as { resourcesPath?: string }).resourcesPath;
      rmSync(resourcesPath, { recursive: true, force: true });
      restore();
    }
  });

  it.each(["darwin", "win32"] as const)("confirms a newer build at restart before downloading on %s and refuses offline revert", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater } = await importAutoUpdater(
        { enabled: false, channel: "latest", nightlyAck: false, feature: null },
        { nativeReadyManually: platform === "darwin" },
      );
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0", releaseNotes: "Old A" });
      if (platform === "darwin") nativeAutoUpdater.emit("update-downloaded");

      autoUpdater.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: "2.2.0", releaseNotes: "New B" } });
      await expect(module.quitAndInstallUpdate("2.1.0")).resolves.toEqual({ state: "confirmation-required", version: "2.2.0", releaseNotes: "New B" });
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();

      autoUpdater.checkForUpdates.mockRejectedValueOnce(releasesFeedTimeout());
      await expect(module.quitAndInstallUpdate("2.2.0")).rejects.toThrow(/timed out/i);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();

      autoUpdater.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: "2.2.0", releaseNotes: "New B" } });
      autoUpdater.downloadUpdate.mockImplementation(async () => { updaterEvents.get("update-downloaded")?.({ version: "2.2.0", releaseNotes: "New B" }); return []; });
      const confirmed = module.quitAndInstallUpdate("2.2.0");
      if (platform === "darwin") {
        await vi.waitFor(() => expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1));
        nativeAutoUpdater.emit("update-downloaded");
      }
      await confirmed;
      expect(module.getUpdateStatus().staged?.version).toBe("2.2.0");
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    } finally { restore(); }
  });

  it.each(["same", "lagging", "offline"] as const)("reuses a same-channel staged build when pre-restart check is %s", async (outcome) => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater, statusMessages, telemetryMessages } = await importAutoUpdater(
        { enabled: false, channel: "nightly", nightlyAck: true, feature: null },
        { nativeReadyManually: true, version: "0.15.11-nightly.202612180800" },
      );
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "0.15.11-nightly.202612191000" });
      nativeAutoUpdater.emit("update-downloaded");

      if (outcome === "offline") {
        const offline = new Error("net::ERR_INTERNET_DISCONNECTED");
        autoUpdater.checkForUpdates.mockImplementation(() => {
          updaterEvents.get("checking-for-update")?.();
          updaterEvents.get("error")?.(offline);
          return Promise.reject(offline);
        });
      } else {
        const version = outcome === "same" ? "0.15.11-nightly.202612191000" : "0.15.11-nightly.202612190800";
        autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version } });
      }
      await module.quitAndInstallUpdate("0.15.11-nightly.202612191000");
      expect(statusMessages().map((m) => m.payload)).toContainEqual(
        expect.objectContaining({
          state: "checking",
          staged: expect.objectContaining({ version: "0.15.11-nightly.202612191000" }),
        }),
      );
      if (outcome === "offline") {
        expect(
          telemetryMessages()
            .map((m) => m.payload)
            .filter((p) => (p as { event?: string }).event === "ao.updates.failed"),
        ).toEqual([
          expect.objectContaining({ event: "ao.updates.failed", phase: "check", trigger: "manual" }),
        ]);
      }
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
      expect(module.getUpdateStatus().state).toBe("downloaded");
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    } finally { restore(); }
  });

  it.each(["discovery", "feature-reconcile", "discovery-then-check"] as const)(
    "bounds pre-restart freshness to one 10s deadline on %s and emits telemetry on fallback",
    async (mode) => {
      const restore = stubProcess("darwin", "/usr/bin/node");
      const resourcesPath = mkdtempSync(nodePath.join(os.tmpdir(), "ao-restart-deadline-"));
      writeFileSync(nodePath.join(resourcesPath, "app-update.yml"), "provider: github\nowner: Untrivial-ai\nrepo: agent-orchestrator\n");
      const origResources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
      Object.defineProperty(process, "resourcesPath", { configurable: true, value: resourcesPath });
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const staged = mode === "feature-reconcile" ? "0.15.11-pr42.202612191000" : "0.15.11-nightly.202612191000";
      const settings: UpdateSettings = mode === "feature-reconcile"
        ? { enabled: false, channel: "latest", nightlyAck: false, feature: { pr: 42 } }
        : { enabled: false, channel: "nightly", nightlyAck: true, feature: null };
      let hangReconcile = false;
      vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200 })));
      try {
        const { module, autoUpdater, updaterEvents, nativeAutoUpdater, statusMessages, telemetryMessages } = await importAutoUpdater(
          settings,
          {
            nativeReadyManually: true,
            version: "0.15.11-nightly.202612180800",
            ...(mode === "feature-reconcile"
              ? {
                  reconcileFeaturePin: (current: UpdateSettings) =>
                    hangReconcile ? new Promise(() => undefined) : Promise.resolve({ settings: current, cleared: false }),
                }
              : {}),
          },
        );
        await module.startAutoUpdates(stateDir);
        updaterEvents.get("update-downloaded")?.({ version: staged });
        nativeAutoUpdater.emit("update-downloaded");
        autoUpdater.checkForUpdates.mockClear();

        vi.useFakeTimers();
        if (mode === "discovery") {
          vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
        } else if (mode === "feature-reconcile") {
          hangReconcile = true;
        } else {
          vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => {
            setTimeout(() => resolve(new Response(JSON.stringify([
              { tag_name: `v${staged}`, draft: false, prerelease: true, assets: [{ name: "nightly-mac.yml" }] },
            ]), { status: 200 })), 6_000);
          })));
          autoUpdater.httpExecutor.request.mockImplementationOnce(
            async (_opts, token) => token!.createPromise<string>(() => {}),
          );
          autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
            await autoUpdater.httpExecutor.request({});
            return { isUpdateAvailable: false, updateInfo: { version: staged } };
          });
        }

        const install = module.quitAndInstallUpdate();
        await vi.advanceTimersByTimeAsync(9_999);
        expect(statusMessages().map((m) => m.payload)).toContainEqual(
          expect.objectContaining({ state: "checking", staged: expect.objectContaining({ version: staged }) }),
        );
        expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        await install;
        if (mode !== "discovery-then-check") expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
        expect(
          telemetryMessages()
            .map((m) => m.payload)
            .filter((p) => (p as { event?: string }).event === "ao.updates.failed"),
        ).toEqual([
          expect.objectContaining({ event: "ao.updates.failed", phase: "check", trigger: "manual" }),
        ]);
        expect(module.getUpdateStatus().state).toBe("downloaded");
        expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        if (origResources) Object.defineProperty(process, "resourcesPath", origResources);
        else delete (process as { resourcesPath?: string }).resourcesPath;
        rmSync(resourcesPath, { recursive: true, force: true });
        restore();
      }
    },
  );

  it.each(["darwin", "win32"] as const)("replaces a stale-channel staged build after confirmation on %s", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater } = await importAutoUpdater(
        { enabled: false, channel: "nightly", nightlyAck: true, feature: null },
        { nativeReadyManually: platform === "darwin", version: "1.0.0" },
      );
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0-nightly.1" });
      if (platform === "darwin") nativeAutoUpdater.emit("update-downloaded");

      await module.setUpdateSettings(stateDir, { enabled: false, channel: "latest", nightlyAck: false, feature: null });
      autoUpdater.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
      await expect(module.quitAndInstallUpdate("2.1.0-nightly.1")).resolves.toMatchObject({ state: "confirmation-required", version: "2.0.0" });
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/Check for updates/);

      // Re-confirming the discarded old-channel build re-checks and asks for confirmation again.
      autoUpdater.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
      await expect(module.quitAndInstallUpdate("2.1.0-nightly.1")).resolves.toMatchObject({ state: "confirmation-required", version: "2.0.0" });
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();

      // A transient failure when confirming 2.0.0 keeps 2.0.0 retryable.
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      autoUpdater.checkForUpdates.mockRejectedValueOnce(releasesFeedTimeout());
      await expect(module.quitAndInstallUpdate("2.0.0")).rejects.toThrow(/timed out/i);

      autoUpdater.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
      autoUpdater.downloadUpdate.mockImplementation(async () => { updaterEvents.get("update-downloaded")?.({ version: "2.0.0" }); return []; });
      const install = module.quitAndInstallUpdate("2.0.0");
      if (platform === "darwin") {
        await vi.waitFor(() => expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1));
        nativeAutoUpdater.emit("update-downloaded");
      }
      await install;
      expect(module.getUpdateStatus().staged?.version).toBe("2.0.0");
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    } finally { restore(); }
  });

  it("rejects an older lagging offer for a remembered build and invalidates non-darwin fallback after download failure", async () => {
    const restore = stubProcess("win32", "/usr/bin/node");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "2.2.0", stagedAt: Date.now(), channel: "latest" }));
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater({ enabled: false, channel: "latest", nightlyAck: false, feature: null });
      await module.startAutoUpdates(stateDir);

      autoUpdater.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: "2.1.0" } });
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/no longer available/);
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();

      updaterEvents.get("update-downloaded")?.({ version: "2.2.0" });
      autoUpdater.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: "2.3.0" } });
      autoUpdater.downloadUpdate.mockRejectedValueOnce(new Error("download failed"));
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/download failed|Couldn't install/);

      // Failed download cleared electron-updater's installer cache; offline restart must not reuse 2.2.0.
      autoUpdater.checkForUpdates.mockRejectedValueOnce(new Error("net::ERR_INTERNET_DISCONNECTED"));
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/couldn't be reached|Couldn't install/i);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  it("disables autoDownload synchronously when update-available offers a version older than a remembered macOS build", async () => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "2.2.0", stagedAt: Date.now(), channel: "latest" }));
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater(
        { enabled: false, channel: "latest", nightlyAck: false, feature: null },
        { nativeReadyManually: true },
      );
      await module.startAutoUpdates(stateDir);

      const downloads: string[] = [];
      const observed: Array<{ offered: string; before: boolean; after: boolean }> = [];
      for (const offered of ["2.1.0", "2.2.0"]) {
        autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
          const before = autoUpdater.autoDownload;
          updaterEvents.get("update-available")?.({ version: offered });
          const after = autoUpdater.autoDownload;
          observed.push({ offered, before, after });
          if (autoUpdater.autoDownload) {
            downloads.push(offered);
            return { isUpdateAvailable: true, updateInfo: { version: offered }, downloadPromise: Promise.resolve([offered]) };
          }
          return { isUpdateAvailable: true, updateInfo: { version: offered } };
        });
        await module.checkForUpdatesNow(stateDir);
      }

      expect(observed).toEqual([
        { offered: "2.1.0", before: true, after: false },
        { offered: "2.2.0", before: true, after: true },
      ]);
      expect(downloads).toEqual(["2.2.0"]);
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
      expect(module.getUpdateStatus().state).toBe("downloaded");
      expect(module.getUpdateStatus().staged?.version).toBe("2.2.0");
    } finally { restore(); }
  });

  it("defers the startup automatic check on macOS while ShipIt has an in-flight restart install", async () => {
    vi.useFakeTimers();
    const restore = stubProcess("darwin", "/Applications/Agent Orchestrator.app/Contents/MacOS/Agent Orchestrator");
    try {
      const { module, autoUpdater, hasInFlightMacUpdateRestart } = await importAutoUpdater(
        { enabled: true, channel: "latest", nightlyAck: false, feature: null },
        { nativeReadyManually: true },
      );
      hasInFlightMacUpdateRestart.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);

      await module.startAutoUpdates(stateDir);
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();

      // Reconciling the periodic schedule via a settings change must not cancel the 15s deferred check.
      await module.setUpdateSettings(stateDir, { enabled: true, channel: "latest", nightlyAck: false, feature: null });

      await vi.advanceTimersByTimeAsync(15_000);
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(15_000);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      restore();
    }
  });

  it.each(["darwin", "win32"] as const)("refuses install when a queued channel change invalidates the staged build on %s", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater } = await importAutoUpdater(
        { enabled: false, channel: "nightly", nightlyAck: true, feature: null },
        { nativeReadyManually: platform === "darwin" },
      );
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0-nightly.1" });
      if (platform === "darwin") nativeAutoUpdater.emit("update-downloaded");

      const channelSwitch = deferred<void>();
      if (platform === "darwin") {
        autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
          const queued = module.setUpdateSettings(stateDir, { enabled: false, channel: "latest", nightlyAck: false, feature: null });
          void queued.then(() => channelSwitch.resolve());
          return { isUpdateAvailable: true, updateInfo: { version: "2.1.0-nightly.1" } };
        });
      } else {
        autoUpdater.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: "2.1.0-nightly.2" } });
        autoUpdater.downloadUpdate.mockImplementationOnce(async () => {
          const queued = module.setUpdateSettings(stateDir, { enabled: false, channel: "latest", nightlyAck: false, feature: null });
          updaterEvents.get("update-downloaded")?.({ version: "2.1.0-nightly.2" });
          void queued.then(() => channelSwitch.resolve());
          return [];
        });
      }
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/no longer ready/);
      await channelSwitch.promise;
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  it("returns a new remembered target for confirmation despite an earlier native error", async () => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "2.1.0", stagedAt: Date.now(), channel: "latest" }));
      const { module, autoUpdater, nativeAutoUpdater, startMacUpdateProgress } = await importAutoUpdater({ enabled: false, channel: "latest", nightlyAck: false, feature: null });
      await module.startAutoUpdates(stateDir);
      nativeAutoUpdater.emit("error", new Error("earlier signature rejected"));
      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.2.0" } });
      await expect(module.quitAndInstallUpdate("2.1.0")).resolves.toMatchObject({ state: "confirmation-required", version: "2.2.0" });
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
      expect(startMacUpdateProgress).not.toHaveBeenCalled();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  it("requires confirmation again if the feed changes a second time", async () => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "2.1.0", stagedAt: Date.now(), channel: "latest" }));
      const { module, autoUpdater } = await importAutoUpdater({ enabled: false, channel: "latest", nightlyAck: false, feature: null });
      await module.startAutoUpdates(stateDir);
      for (const [confirmed, offered] of [["2.1.0", "2.2.0"], ["2.2.0", "2.3.0"]]) {
        autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: offered } });
        await expect(module.quitAndInstallUpdate(confirmed)).resolves.toMatchObject({ state: "confirmation-required", version: offered });
      }
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  it("prepares a remembered macOS update again before requesting restart", async () => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "2.1.0", stagedAt: Date.now(), channel: "latest" }));
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await module.startAutoUpdates(stateDir);
      const downloaded = deferred();
      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.1.0" } });
      autoUpdater.downloadUpdate.mockImplementation(async () => {
        updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
        await downloaded.promise;
      });
      const install = module.quitAndInstallUpdate();
      module.clearUpdateRestartRequest();
      const duplicate = module.quitAndInstallUpdate();
      await flushMicrotasks();
      expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
      const afterDownloadedEvent = module.quitAndInstallUpdate();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      downloaded.resolve();
      await flushMicrotasks();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      nativeAutoUpdater.emit("update-downloaded");
      await Promise.all([install, duplicate, afterDownloadedEvent]);
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
    } finally {
      restore();
    }
  });

  it.each(["no longer available", "download failed"])("keeps AO open when restart preparation is %s", async (failure) => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "2.1.0", stagedAt: Date.now(), channel: "latest" }));
      const { module, autoUpdater } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await module.startAutoUpdates(stateDir);
      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: failure === "download failed", updateInfo: { version: "2.1.0" } });
      autoUpdater.downloadUpdate.mockRejectedValue(new Error("download failed"));
      await expect(module.quitAndInstallUpdate()).rejects.toThrow();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      expect(module.getUpdateStatus().state).toBe("error");
    } finally {
      restore();
    }
  });

  it("rejects a translocated installation without quitting", async () => {
    const restore = stubProcess("darwin", TRANSLOCATED_EXEC_PATH);
    try {
      const { module, autoUpdater } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/Applications/);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  it.each(["bundle", "parent"])("rejects an unwritable %s without quitting", async (location) => {
    const { root, bundle, execPath } = makeBundle();
    chmodSync(location === "bundle" ? bundle : root, 0o555);
    const restore = stubProcess("darwin", execPath);
    try {
      const { module, autoUpdater } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/writ/);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally {
      restore(); chmodSync(root, 0o755); chmodSync(bundle, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not quit without a staged update even in a writable app", async () => {
    const { root, execPath } = makeBundle();
    const restore = stubProcess("darwin", execPath);
    try {
      const { module, autoUpdater } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/Check for updates/);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally { restore(); rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["error", "timeout"])("does not quit when native preparation ends with %s", async (outcome) => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    vi.useFakeTimers();
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater, startMacUpdateProgress } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      // A static, non-growing staging signal makes the inactivity watchdog trip
      // deterministically once the verification grace has passed, instead of
      // reading this machine's real ShipIt cache.
      module.__setStagingProbesForTesting({ readStagingBytes: () => 1 });
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      const install = module.quitAndInstallUpdate();
      const assertion = expect(install).rejects.toThrow();
      await flushMicrotasks();
      if (outcome === "error") nativeAutoUpdater.emit("error", new Error("signature rejected"));
      else await vi.advanceTimersByTimeAsync(180_000);
      await assertion;
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      expect(startMacUpdateProgress).not.toHaveBeenCalled();
      expect(nativeAutoUpdater.listenerCount("update-downloaded")).toBe(1);
      expect(nativeAutoUpdater.listenerCount("error")).toBe(1);
    } finally { vi.useRealTimers(); restore(); }
  });

  it("recovers a remembered native transfer on late success without another download", async () => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    vi.useFakeTimers();
    try {
      writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "2.1.0", stagedAt: Date.now(), channel: "latest" }));
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      module.__setStagingProbesForTesting({ readStagingBytes: () => 1 });
      await module.startAutoUpdates(stateDir);
      const transfer = deferred();
      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.1.0" } });
      autoUpdater.downloadUpdate.mockImplementation(() => {
        updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
        return transfer.promise;
      });
      const assertion = expect(module.quitAndInstallUpdate()).rejects.toThrow(/Relaunch Orchestrator/);
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(180_000);
      await assertion;
      nativeAutoUpdater.emit("update-downloaded");
      transfer.resolve();
      await flushMicrotasks();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      await module.quitAndInstallUpdate("2.1.0");
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); restore(); }
  });

  it("abandons an install on native failure while the progress helper is starting", async () => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater, startMacUpdateProgress } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      nativeAutoUpdater.emit("update-downloaded");
      const progress = { assertAlive: vi.fn(), fail: vi.fn(async () => undefined) };
      const handshake = deferred<typeof progress>();
      startMacUpdateProgress.mockReturnValueOnce(handshake.promise);
      const install = module.quitAndInstallUpdate("2.1.0");
      const assertion = expect(install).rejects.toThrow("signature rejected");
      await vi.waitFor(() => expect(startMacUpdateProgress).toHaveBeenCalledOnce());
      nativeAutoUpdater.emit("error", new Error("signature rejected"));
      await assertion;
      handshake.resolve(progress);
      await flushMicrotasks();
      expect(progress.fail).toHaveBeenCalledWith(expect.stringContaining("cancelled"));
      expect(progress.assertAlive).not.toHaveBeenCalled();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      expect(module.isUpdateRestartRequested()).toBe(false);
    } finally { restore(); }
  });

  it("ignores duplicate downloads during native preparation and accepts a later replacement", async () => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await module.startAutoUpdates(stateDir);
      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
      autoUpdater.downloadUpdate
        .mockImplementationOnce(async () => { updaterEvents.get("update-downloaded")?.({ version: "2.1.0" }); })
        .mockImplementationOnce(async () => { updaterEvents.get("update-downloaded")?.({ version: "2.2.0" }); });
      const first = module.downloadUpdateNow();
      await flushMicrotasks();
      const second = module.downloadUpdateNow();
      await flushMicrotasks();
      expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
      nativeAutoUpdater.emit("update-downloaded");
      await first;
      await second;
      expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
      autoUpdater.autoDownload = false;
      updaterEvents.get("update-available")?.({ version: "2.2.0" });
      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.2.0" } });
      const replacement = module.downloadUpdateNow();
      await flushMicrotasks();
      expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(2);
      const install = module.quitAndInstallUpdate();
      await flushMicrotasks();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      nativeAutoUpdater.emit("update-downloaded");
      await Promise.all([replacement, install]);
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    } finally { restore(); }
  });

  it("serializes a stale-channel replacement even when automatic downloads are disabled", async () => {
    writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "2.1.0", stagedAt: Date.now(), channel: "nightly" }));
    const { module, autoUpdater } = await importAutoUpdater({ enabled: false, channel: "latest", nightlyAck: false, feature: null });
    const transfer = deferred();
    autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.1.0" }, downloadPromise: transfer.promise, cancellationToken: new CancellationToken() });
    const first = module.startAutoUpdates(stateDir);
    await vi.waitFor(() => expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1));
    expect(autoUpdater.autoDownload).toBe(true);
    const second = module.checkForUpdatesNow(stateDir);
    await flushMicrotasks();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    transfer.resolve();
    await Promise.all([first, second]);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it.each(["check", "return-home"])("keeps provider-owned downloads serialized during %s", async (operation) => {
    const { module, autoUpdater } = await importAutoUpdater();
    await module.startAutoUpdates(stateDir);
    const transfer = deferred();
    autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.1.0" }, downloadPromise: transfer.promise, cancellationToken: new CancellationToken() });
    const before = autoUpdater.checkForUpdates.mock.calls.length;
    const first = operation === "check" ? module.checkForUpdatesNow(stateDir) : module.returnToHome(stateDir);
    await flushMicrotasks();
    const second = module.checkForUpdatesNow(stateDir);
    await flushMicrotasks();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(before + 1);
    transfer.resolve();
    await Promise.all([first, second]);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(before + 2);
  });

  it("recovers the window and helper when the native quit handoff fails asynchronously", async () => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      const { module, updaterEvents, nativeAutoUpdater, startMacUpdateProgress } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      nativeAutoUpdater.emit("update-downloaded");
      const failed = vi.fn();
      module.setUpdateRestartFailureHandler(failed);
      await module.quitAndInstallUpdate();
      expect(module.isUpdateRestartRequested()).toBe(true);
      nativeAutoUpdater.emit("error", new Error("could not persist the installer request"));
      expect(module.isUpdateRestartRequested()).toBe(false);
      expect(failed).toHaveBeenCalledOnce();
      const progress = await startMacUpdateProgress.mock.results[0].value;
      expect(progress.fail).toHaveBeenCalledWith("could not persist the installer request");
    } finally { restore(); }
  });

  it("rewrites a raw native failure that ends a requested restart (#5755)", async () => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      const { module, updaterEvents, nativeAutoUpdater, startMacUpdateProgress } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      nativeAutoUpdater.emit("update-downloaded");
      module.setUpdateRestartFailureHandler(vi.fn());
      await module.quitAndInstallUpdate();
      nativeAutoUpdater.emit("error", new Error("The request timed out."));
      const expected = "Couldn't install the update — the update server timed out. Try again in a few minutes.";
      const progress = await startMacUpdateProgress.mock.results[0].value;
      expect(progress.fail).toHaveBeenCalledWith(expected);
      expect(module.getUpdateStatus()).toMatchObject({ state: "error", message: expected, errorInfo: { kind: "timeout", phase: "install" } });
    } finally { restore(); }
  });

  it("rewrites a raw native failure that rejects the install while the progress helper is starting (#5755)", async () => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater, startMacUpdateProgress } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      nativeAutoUpdater.emit("update-downloaded");
      const progress = { assertAlive: vi.fn(), fail: vi.fn(async () => undefined) };
      const handshake = deferred<typeof progress>();
      startMacUpdateProgress.mockReturnValueOnce(handshake.promise);
      const expected = "Couldn't install the update — the update server timed out. Try again in a few minutes.";
      const assertion = expect(module.quitAndInstallUpdate("2.1.0")).rejects.toThrow(expected);
      await vi.waitFor(() => expect(startMacUpdateProgress).toHaveBeenCalledOnce());
      nativeAutoUpdater.emit("error", new Error("The request timed out."));
      await assertion;
      expect(module.getUpdateStatus()).toMatchObject({ state: "error", message: expected, errorInfo: { kind: "timeout", phase: "install" } });
      handshake.resolve(progress);
      await flushMicrotasks();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  it("requires a visible helper before quitting an already native-ready update", async () => {
    const restore = stubProcess("darwin", "/usr/bin/node");
    try {
      const { module, autoUpdater, updaterEvents, nativeAutoUpdater, startMacUpdateProgress } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await module.startAutoUpdates(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
      nativeAutoUpdater.emit("update-downloaded");
      startMacUpdateProgress.mockRejectedValueOnce(new Error("helper unavailable"));
      await expect(module.quitAndInstallUpdate()).rejects.toThrow("helper unavailable");
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  it.each(["win32", "linux"] as const)("rejects an install without a staged build on %s", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    try {
      const { module, autoUpdater } = await importAutoUpdater();
      await module.checkForUpdatesNow(stateDir);
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/not ready/);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      expect(await requestQuit(module.isUpdateRestartRequested)).toEqual({ stopAgents: true, appRunId: "run-1" });
    } finally { restore(); }
  });

  it.each(["win32", "linux"] as const)("re-downloads a remembered build before install on %s", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    try {
      writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "2.1.0", stagedAt: Date.now(), channel: "latest" }));
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
      await module.startAutoUpdates(stateDir);
      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.1.0" } });
      autoUpdater.downloadUpdate.mockImplementation(async () => {
        updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
        return [];
      });
      await module.quitAndInstallUpdate();
      expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    } finally { restore(); }
  });

  it.each(["darwin", "win32", "linux"] as const)("rejects a remembered-build install with one sentence, not the feed dump, on %s (#5755)", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "2.1.0", stagedAt: Date.now(), channel: "latest" }));
      const { module, autoUpdater } = await importAutoUpdater();
      await module.startAutoUpdates(stateDir);
      const err = releasesFeedTimeout();
      autoUpdater.checkForUpdates.mockRejectedValue(err);

      const rejection = await module.quitAndInstallUpdate().then(() => undefined, (error: unknown) => error);

      expect(rejection).toBeInstanceOf(Error);
      expect((rejection as Error).message).toBe(
        "Couldn't install the update — the update server timed out. Try again in a few minutes.",
      );
      expect(consoleError).toHaveBeenCalledWith("failed to prepare update for restart:", err);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  // The re-download runs as a check, but Settings must not call a failed
  // restart a failed check while the dialog calls it a failed install.
  it.each(["win32", "linux"] as const)("tells Settings a remembered-build restart failed as an install on %s (#5755)", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "2.1.0", stagedAt: Date.now(), channel: "latest" }));
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
      await module.startAutoUpdates(stateDir);
      const err = releasesFeedTimeout();
      autoUpdater.checkForUpdates.mockImplementation(() => {
        updaterEvents.get("error")?.(err);
        return Promise.reject(err);
      });

      await expect(module.quitAndInstallUpdate()).rejects.toThrow(
        "Couldn't install the update — the update server timed out. Try again in a few minutes.",
      );
      expect(module.getUpdateStatus()).toMatchObject({
        state: "error",
        message: "Couldn't install the update — the update server timed out. Try again in a few minutes.",
      });
    } finally { restore(); }
  });

  it.each(["win32", "linux"] as const)("throws when a remembered build is no longer available on %s", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    try {
      writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "2.1.0", stagedAt: Date.now(), channel: "latest" }));
      const { module, autoUpdater } = await importAutoUpdater();
      await module.startAutoUpdates(stateDir);
      autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: false, updateInfo: { version: "2.1.0" } });
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/no longer available/);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  it("never blocks off macOS, even for translocation-looking paths", async () => {
    const restore = stubProcess("win32", TRANSLOCATED_EXEC_PATH);
    try {
      const { module, autoUpdater, dialog, updaterEvents } = await importAutoUpdater(undefined, { nativeReadyManually: true });

      await module.checkForUpdatesNow(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
      await module.quitAndInstallUpdate();

      expect(dialog.showMessageBox).not.toHaveBeenCalled();
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
    } finally {
      restore();
    }
  });

  it("does nothing when the app is not packaged", async () => {
    const restore = stubProcess("darwin", TRANSLOCATED_EXEC_PATH);
    try {
      const { module, autoUpdater, dialog } = await importAutoUpdater({
        enabled: true,
        channel: "latest",
        nightlyAck: false,
        feature: null,
      }, { isPackaged: false });

      module.quitAndInstallUpdate();

      expect(dialog.showMessageBox).not.toHaveBeenCalled();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });
});

// The other half of #3527: the button was guarded but install-on-quit was not,
// so quitting stayed a silent dead end. Every check path must reflect the same
// verdict the button does.
describe("install-on-quit policy", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("disables install-on-quit when the location cannot be installed to", async () => {
    const restore = stubProcess("darwin", TRANSLOCATED_EXEC_PATH);
    try {
      const { module, autoUpdater } = await importAutoUpdater();

      await module.startAutoUpdates("/tmp/ao-state");

      expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
    } finally {
      restore();
    }
  });

  // Regression: dropping a stale staged build stopped AO advertising it, but
  // the build itself stayed in the cache with install-on-quit armed. On Windows
  // and Linux BaseUpdater.addQuitHandler re-reads autoInstallOnAppQuit at quit
  // time, so quitting before the replacement landed installed the channel the
  // user had just left.
  it.each(["darwin", "win32", "linux"] as const)("blocks explicit install while a stale build awaits replacement on %s", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    try {
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater({
        enabled: false,
        channel: "nightly",
        nightlyAck: true,
        feature: null,
      });
      await module.checkForUpdatesNow(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0-nightly.1" });
      expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
      await module.checkForUpdatesNow(stateDir, {
        settings: { enabled: false, channel: "latest", nightlyAck: false, feature: null },
      });
      expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(/Check for updates/);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("re-enables install-on-quit once the replacement is staged", async () => {
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater({
      enabled: false,
      channel: "nightly",
      nightlyAck: true,
      feature: null,
    });

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0-nightly.1" });
    await module.checkForUpdatesNow(stateDir, {
      settings: { enabled: false, channel: "latest", nightlyAck: false, feature: null },
    });
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);

    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
  });

  it("keeps install-on-quit off for an uninstallable location even once replaced", async () => {
    const restore = stubProcess("darwin", TRANSLOCATED_EXEC_PATH);
    try {
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater({
        enabled: false,
        channel: "nightly",
        nightlyAck: true,
        feature: null,
      });

      await module.checkForUpdatesNow(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.1.0-nightly.1" });
      await module.checkForUpdatesNow(stateDir, {
        settings: { enabled: false, channel: "latest", nightlyAck: false, feature: null },
      });
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });

      // The location blocker outranks the replacement: nothing installs from a
      // translocated bundle whatever is staged.
      expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
    } finally {
      restore();
    }
  });

  it("leaves install-on-quit on for an installable location", async () => {
    const { root, execPath } = makeBundle();
    const restore = stubProcess("darwin", execPath);
    try {
      const { module, autoUpdater } = await importAutoUpdater();

      await module.startAutoUpdates("/tmp/ao-state");

      expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("channel downgrade safety", () => {
  const nightly = { enabled: false, channel: "nightly", nightlyAck: true, feature: null } as const;
  const stable = { enabled: false, channel: "latest", nightlyAck: false, feature: null } as const;
  const running = "0.12.11-nightly.202609051608";

  function serveVersion(harness: Awaited<ReturnType<typeof importAutoUpdater>>, version: string, installed = running) {
    harness.autoUpdater.checkForUpdates.mockImplementation(async () => {
      const available = semver.gt(version, installed) ||
        (harness.autoUpdater.allowDowngrade && semver.lt(version, installed));
      harness.updaterEvents.get(available ? "update-available" : "update-not-available")?.({ version });
      return { isUpdateAvailable: available, updateInfo: { version } };
    });
  }

  it.each([
    { settings: nightly, installed: "0.13.0", offered: "0.13.1-nightly.202609221741" },
    { settings: stable, installed: "0.13.1-nightly.202609221741", offered: "0.13.1" },
  ])("allows $installed to switch to newer $offered", async ({ settings, installed, offered }) => {
    const h = await importAutoUpdater(settings, { version: installed });
    serveVersion(h, offered, installed);
    await h.module.startAutoUpdates(stateDir);
    expect(h.module.getUpdateStatus()).toMatchObject({ state: "available", version: offered });
    expect(h.autoUpdater.allowDowngrade).toBe(false);
  });

  it("waits when Nightly is older than installed Stable", async () => {
    const h = await importAutoUpdater(nightly, { version: "0.13.0" });
    serveVersion(h, "0.13.0-nightly.202609141844", "0.13.0");
    await h.module.startAutoUpdates(stateDir);
    expect(h.module.getUpdateStatus().state).toBe("unsupported");
    expect(h.autoUpdater.allowDowngrade).toBe(false);
  });

  it.each([false, true])("waits for a newer Stable on startup and later checks (automatic download %s)", async (enabled) => {
    const h = await importAutoUpdater({ ...stable, enabled }, { version: running });
    serveVersion(h, "0.12.10");
    await h.module.startAutoUpdates(stateDir);
    expect(h.module.getUpdateStatus()).toMatchObject({ state: "unsupported", message: expect.stringContaining("older than the installed build") });
    expect(h.autoUpdater.autoDownload).toBe(enabled);
    await h.module.checkForUpdatesNow(stateDir);
    expect(h.module.getUpdateStatus().state).toBe("unsupported");
    expect(h.autoUpdater.allowDowngrade).toBe(false);
    expect(h.autoUpdater.downloadUpdate).not.toHaveBeenCalled();
  });

  it("retains a saved channel switch after its first check fails", async () => {
    const h = await importAutoUpdater(nightly, { version: running });
    h.writeUpdateSettings.mockImplementation(async (_dir, settings) => {
      h.readUpdateSettings.mockResolvedValue(settings);
    });
    h.autoUpdater.checkForUpdates.mockRejectedValueOnce(new Error("network unavailable"));
    await h.module.checkForUpdatesNow(stateDir, { settings: stable });
    expect(h.module.getUpdateStatus().state).toBe("error");
    serveVersion(h, "0.12.10");
    await h.module.checkForUpdatesNow(stateDir);
    expect(h.module.getUpdateStatus()).toMatchObject({ state: "unsupported", checkedAt: expect.any(Number) });
    expect(h.module.getUpdateStatus().checkError).toBeUndefined();
    await h.module.startAutoUpdates(stateDir);
    expect(h.module.getUpdateStatus().state).toBe("unsupported");
  });

  it("stops allowing downgrades after relaunching into the selected Stable channel", async () => {
    const h = await importAutoUpdater(stable, { version: "0.12.10" });
    serveVersion(h, "0.12.9", "0.12.10");
    await h.module.startAutoUpdates(stateDir);
    expect(h.module.getUpdateStatus().state).toBe("not-available");
    expect(h.autoUpdater.allowDowngrade).toBe(false);
  });

  it.each([
    { settings: stable, installed: "0.12.11", offered: "0.12.10" },
    { settings: { ...stable, feature: { pr: 4900 } }, installed: "0.12.11-pr4900.2", offered: "0.12.11-pr4900.1" },
  ])("rejects routine older releases on $installed", async ({ settings, installed, offered }) => {
    const h = await importAutoUpdater(settings, { version: installed });
    serveVersion(h, offered, installed);
    await h.module.startAutoUpdates(stateDir);
    expect(h.module.getUpdateStatus().state).toBe("not-available");
    await h.module.checkForUpdatesNow(stateDir);
    expect(h.module.getUpdateStatus().state).toBe("not-available");
  });

  it("does not redownload a staged candidate after rejecting an older manifest", async () => {
    const h = await importAutoUpdater({ ...nightly, enabled: true }, { version: running });
    await h.module.checkForUpdatesNow(stateDir);
    h.updaterEvents.get("update-downloaded")?.({ version: "0.12.11-nightly.202609061608" });
    serveVersion(h, "0.12.11-nightly.202609041608");
    await h.module.startAutoUpdates(stateDir);
    expect(h.autoUpdater.autoDownload).toBe(false);
    expect(h.autoUpdater.downloadUpdate).not.toHaveBeenCalled();
    expect(h.module.getUpdateStatus()).toMatchObject({ state: "downloaded", version: "0.12.11-nightly.202609061608" });
  });

  it.each([
    { settings: stable, installed: "0.12.10", offered: "0.12.11" },
    { settings: nightly, installed: running, offered: "0.12.11-nightly.202609061608" },
  ])("offers newer releases on $installed without downgrade permission", async ({ settings, installed, offered }) => {
    const h = await importAutoUpdater(settings, { version: installed });
    serveVersion(h, offered, installed);
    await h.module.startAutoUpdates(stateDir);
    expect(h.module.getUpdateStatus()).toMatchObject({ state: "available", version: offered });
    await h.module.checkForUpdatesNow(stateDir);
    expect(h.module.getUpdateStatus()).toMatchObject({ state: "available", version: offered });
    expect(h.autoUpdater.allowDowngrade).toBe(false);
  });

  it("keeps an explicit channel switch pending until its release is newer", async () => {
    const h = await importAutoUpdater(stable, { version: running });
    serveVersion(h, "0.12.10");
    await h.module.setUpdateSettings(stateDir, stable);
    await h.module.checkForUpdatesNow(stateDir, { settings: stable });
    expect(h.module.getUpdateStatus().state).toBe("unsupported");
    expect(h.autoUpdater.allowDowngrade).toBe(false);
  });

  it("returns an installed feature build home after its pin is retired", async () => {
    const installed = "0.12.11-pr4900.2";
    const h = await importAutoUpdater(stable, { version: installed });
    serveVersion(h, "0.12.10", installed);
    await h.module.startAutoUpdates(stateDir);
    expect(h.module.getUpdateStatus().state).toBe("unsupported");
  });

  it("waits for a newer home release when returning from nightly", async () => {
    const h = await importAutoUpdater(stable, { version: running });
    serveVersion(h, "0.12.10");
    await h.module.returnToHome(stateDir);
    expect(h.module.getUpdateStatus().state).toBe("unsupported");
  });

  it("does not permit a same-channel settings check to downgrade nightly", async () => {
    const h = await importAutoUpdater(nightly, { version: running });
    serveVersion(h, "0.12.11-nightly.202609041608");
    await h.module.checkForUpdatesNow(stateDir, { settings: nightly });
    expect(h.module.getUpdateStatus().state).toBe("not-available");
  });

  it("silently saves Stable with automatic downloads on for a first-run stable install", async () => {
    const h = await importAutoUpdater(stable, { version: "0.13.0" });
    await h.module.ensureUpdatePrefs(stateDir);
    expect(h.dialog.showMessageBox).not.toHaveBeenCalled();
    expect(h.writeUpdateSettings).toHaveBeenCalledWith(stateDir, { ...stable, enabled: true });
  });

  it("silently keeps a first-run nightly install on Nightly with automatic downloads on", async () => {
    const h = await importAutoUpdater(stable, { version: running });
    await h.module.ensureUpdatePrefs(stateDir);
    expect(h.dialog.showMessageBox).not.toHaveBeenCalled();
    expect(h.writeUpdateSettings).toHaveBeenCalledWith(stateDir, { ...nightly, enabled: true });
  });

  it("preserves existing explicit stable preferences on a nightly install", async () => {
    const h = await importAutoUpdater(stable, { version: running });
    writeFileSync(nodePath.join(stateDir, "update-settings.json"), JSON.stringify(stable));
    await h.module.ensureUpdatePrefs(stateDir);
    expect(h.dialog.showMessageBox).not.toHaveBeenCalled();
    expect(h.writeUpdateSettings).not.toHaveBeenCalled();
  });
});

// #4254: macOS auto-update failed at ShipIt's code-signature validation and
// then failed identically on every retry. MacUpdater re-emits native Squirrel
// failures onto electron-updater's "error" event, and
// DownloadedUpdateHelper.validateDownloadedPath re-serves an
// already-downloaded file on existence alone for the lifetime of the process,
// so the retry never re-downloads and never re-verifies.
describe("staged install rejection", () => {
  const rejection = new Error(
    "Code signature at URL file:///Users/x/Library/Caches/dev.agent-orchestrator.desktop.ShipIt/" +
      "update.M9ZvE0X/Agent%20Orchestrator.app/ did not pass validation: " +
      "code failed to satisfy specified code requirement(s)",
  );

  it("keeps the verified download on a first failure and re-stages instead", async () => {
    // Squirrel verifies the copy it extracted, in-process, before ShipIt exists.
    // A rejection therefore indicts the EXTRACTION, not the zip — which
    // electron-updater already checked against the feed sha512. Observed on a
    // real failure: the cached zip was byte-identical to the feed and the next
    // attempt extracted it cleanly. Purging here would force a 176 MB
    // re-download to fix a bad untar.
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents, statusMessages } =
      await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    updaterEvents.get("error")?.(rejection);

    expect(autoUpdater.downloadedUpdateHelper.clear).not.toHaveBeenCalled();
    // Still disarmed: that copy cannot install, and leaving it staged would
    // promise a restart that fails. This also re-enables auto-download, which
    // is what drives the re-extraction.
    expect(module.getUpdateStatus().staged).toBeUndefined();
    expect(statusMessages().at(-1)?.payload).toMatchObject({
      state: "error",
      message: expect.stringContaining("prepare it again"),
    });
    consoleErrorSpy.mockRestore();
  });

  it("discards the download once the same build fails a second time", async () => {
    // A re-extraction failing too is the first real evidence the bytes are
    // suspect, so now the zip goes.
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents, statusMessages } =
      await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    updaterEvents.get("error")?.(rejection);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    updaterEvents.get("error")?.(rejection);

    // Deferred, not fired and forgotten: the clear is queued on the operation
    // chain, so it has not run at the instant the rejection is handled.
    expect(autoUpdater.downloadedUpdateHelper.clear).not.toHaveBeenCalled();
    expect(statusMessages().at(-1)?.payload).toMatchObject({
      state: "error",
      message: expect.stringContaining("stopped retrying on its own"),
    });

    // ...and the next operation cannot begin until it has. Awaiting one drains
    // the queue behind the cleanup, which is the property that stops a download
    // starting into a pending directory that is still being emptied.
    await module.checkForUpdatesNow(stateDir);
    expect(autoUpdater.downloadedUpdateHelper.clear).toHaveBeenCalledTimes(1);
    consoleErrorSpy.mockRestore();
  });

  // Disarming a rejected build re-enables auto-download, which is what buys the
  // cheap re-preparation. Unbounded, that is also a loop: fetch 176 MB, fail
  // verification, discard, fetch again, on every check for as long as the app
  // runs. These three cover the bound and both of its resets.
  const failTwice = (
    updaterEvents: Map<string, (...args: unknown[]) => unknown>,
  ) => {
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    updaterEvents.get("error")?.(rejection);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    updaterEvents.get("error")?.(rejection);
  };

  it("stops automatically re-downloading a build that failed twice", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    failTwice(updaterEvents);

    await module.startAutoUpdates(stateDir);

    expect(autoUpdater.autoDownload).toBe(false);
    consoleErrorSpy.mockRestore();
  });

  it("gives a different build its own recovery attempts", async () => {
    // The budget answers "has THIS target exhausted its retries". Something
    // newer must not inherit the previous build's exhaustion.
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    failTwice(updaterEvents);
    updaterEvents.get("update-available")?.({ version: "2.2.0" });

    await module.startAutoUpdates(stateDir);

    expect(autoUpdater.autoDownload).toBe(true);
    consoleErrorSpy.mockRestore();
  });

  // Squirrel's checkForUpdatesCommand is a RACCommand that does not allow
  // concurrent execution, so a second native handoff while one is staging is
  // REFUSED with RACCommandErrorDomain/1 rather than queued — and Electron puts
  // that code and domain on the JS Error. It is not an update failure, and its
  // native wording ("The command is disabled and cannot be executed") is
  // meaningless to a user.
  const nativeBusyError = Object.assign(
    new Error("The command is disabled and cannot be executed"),
    { code: 1, domain: "RACCommandErrorDomain" },
  );

  it("does not report a refused native handoff as an update failure", async () => {
    const consoleInfoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    const { module, updaterEvents, statusMessages } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    const beforeRefusal = statusMessages().at(-1)?.payload;

    updaterEvents.get("error")?.(nativeBusyError);

    expect(statusMessages().at(-1)?.payload).toEqual(beforeRefusal);
    expect(module.getUpdateStatus().state).not.toBe("error");
    consoleInfoSpy.mockRestore();
  });

  it("settles a manual check whose native handoff was refused", async () => {
    // The manual path broadcasts "checking" before it starts, so swallowing the
    // rejection outright would wedge the Settings spinner.
    const consoleInfoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    const { module, autoUpdater } = await importAutoUpdater();
    autoUpdater.checkForUpdates.mockRejectedValue(nativeBusyError);

    await module.checkForUpdatesNow(stateDir, { requestId: "manual-1" });

    expect(module.getUpdateStatus().state).toBe("not-available");
    consoleInfoSpy.mockRestore();
  });

  it("restores the budget when the user checks again", async () => {
    // The exhausted message tells the user to check for updates again, so that
    // has to actually do something.
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    failTwice(updaterEvents);
    await module.checkForUpdatesNow(stateDir);

    await module.startAutoUpdates(stateDir);

    expect(autoUpdater.autoDownload).toBe(true);
    consoleErrorSpy.mockRestore();
  });

  it("keeps the actionable message when one rejection is delivered twice", async () => {
    // MacUpdater re-emits every native Squirrel error onto electron-updater's
    // own "error" event, and the operation promise can reject with that same
    // error. Handling the first delivery disarms the staged build, so without a
    // dedupe the second misses the branch, falls through to generic handling,
    // and replaces the actionable message with the raw signature dump.
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const consoleDebugSpy = vi
      .spyOn(console, "debug")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents, statusMessages } =
      await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    updaterEvents.get("error")?.(rejection);
    const afterFirstDelivery = statusMessages().at(-1)?.payload;

    updaterEvents.get("error")?.(rejection);

    expect(statusMessages().at(-1)?.payload).toEqual(afterFirstDelivery);
    expect(statusMessages().at(-1)?.payload).toMatchObject({
      state: "error",
      message: expect.stringContaining("prepare it again"),
    });
    // The repeat must not be miscounted as a genuine second failure, which
    // would discard a download that has only actually failed once.
    expect(autoUpdater.downloadedUpdateHelper.clear).not.toHaveBeenCalled();
    consoleDebugSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it("does not carry a previous build's failure over to a new one", async () => {
    // The count answers "has THIS build failed before". A newer build that
    // fails once must still get its cheap retry.
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    updaterEvents.get("error")?.(rejection);
    updaterEvents.get("update-downloaded")?.({ version: "2.2.0" });
    updaterEvents.get("error")?.(rejection);

    expect(autoUpdater.downloadedUpdateHelper.clear).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it("surfaces the failure even on an automatic check", async () => {
    // The automatic path suppresses one-off failures so the UI does not flash
    // an error nobody asked for. That suppression must not swallow this class:
    // an install the user cannot retry out of is exactly what has to be shown.
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });

    autoUpdater.checkForUpdates.mockImplementationOnce(() => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("error")?.(rejection);
      return Promise.resolve();
    });
    await module.startAutoUpdates(stateDir);

    expect(module.getUpdateStatus().state).toBe("error");
    expect(module.getUpdateStatus().staged).toBeUndefined();
    consoleErrorSpy.mockRestore();
  });

  // The 2026-09-05 v0.12.10 report carries the OTHER Security-framework
  // wording for the same "the staged copy is not installable" outcome. Both
  // reach us through the same SQRLCodeSignature.m prefix, and both have to
  // clear the cache. Reproduced locally against the published nightly, driving
  // SecStaticCodeCheckValidityWithErrors with the flags Electron's patched
  // Squirrel.Mac actually uses (nested | strict | all-architectures): this
  // string is errSecCSUnsigned, which a staged bundle reports when its root
  // executable OR a nested helper-app/framework binary is missing or unsigned.
  // Seal damage and sealed-resource damage give different codes. No retry of
  // the same staged bytes can fix any of them.
  it("also handles the 'not signed at all' wording", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, updaterEvents } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    updaterEvents.get("error")?.(
      new Error(
        "Code signature at URL file:///Users/graycup/Library/Caches/" +
          "dev.agent-orchestrator.desktop.ShipIt/update.lmaIGgc/Agent%20Orchestrator.app/ " +
          "did not pass validation: code object is not signed at all",
      ),
    );

    expect(module.getUpdateStatus().staged).toBeUndefined();
    expect(module.getUpdateStatus().state).toBe("error");
    consoleErrorSpy.mockRestore();
  });

  // The other failure Squirrel raises for the same outcome
  // (SQRLCodeSignature.m:116, CouldNotCreateStaticCode): the staged bundle is
  // damaged badly enough that a code object cannot even be constructed.
  it("also handles 'failed to get static code for bundle'", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, updaterEvents } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    updaterEvents.get("error")?.(
      new Error(
        "Failed to get static code for bundle file:///Users/x/Library/Caches/" +
          "dev.agent-orchestrator.desktop.ShipIt/update.M9ZvE0X/Agent%20Orchestrator.app/",
      ),
    );

    expect(module.getUpdateStatus().staged).toBeUndefined();
    expect(module.getUpdateStatus().state).toBe("error");
    consoleErrorSpy.mockRestore();
  });

  // Merely mentioning the staging path must NOT trip this. The staging path
  // literally contains "ShipIt", so a pattern loose enough to match the path
  // would fire on unrelated failures that a re-download cannot fix.
  it("ignores an unrelated error that only mentions the ShipIt path", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    updaterEvents.get("error")?.(
      new Error(
        "EACCES: permission denied, open '/Users/x/Library/Caches/" +
          "dev.agent-orchestrator.desktop.ShipIt/ShipItState.plist'",
      ),
    );

    expect(autoUpdater.downloadedUpdateHelper.clear).not.toHaveBeenCalled();
    expect(module.getUpdateStatus().staged).toBeDefined();
    consoleErrorSpy.mockRestore();
  });

  it("leaves an ordinary download failure alone", async () => {
    // Same "error" event, nothing staged to reject: the existing suppress-and-
    // restore behaviour has to survive untouched.
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("error")?.(new Error("net::ERR_CONNECTION_RESET"));

    expect(autoUpdater.downloadedUpdateHelper.clear).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });
});

// #3288 workstream 0: scripts/e2e-mac-update.mjs waits on this listener to know
// an update actually STAGED. It was deleted by an unrelated refactor in #3012
// and the macOS update-hop e2e job silently stopped being runnable, which is
// how #4254 reached users with no update-hop coverage at all.
describe("e2e staging sentinel", () => {
  const originalSentinel = process.env.AO_E2E_UPDATE_SENTINEL;
  afterEach(() => {
    if (originalSentinel === undefined) delete process.env.AO_E2E_UPDATE_SENTINEL;
    else process.env.AO_E2E_UPDATE_SENTINEL = originalSentinel;
  });

  it("writes the sentinel from the NATIVE updater's update-downloaded", async () => {
    const sentinel = nodePath.join(stateDir, "sentinel.json");
    process.env.AO_E2E_UPDATE_SENTINEL = sentinel;
    const { module, nativeUpdaterEvents, updaterEvents } =
      await importAutoUpdater(undefined, { nativeReadyManually: true });

    await module.checkForUpdatesNow(stateDir);
    // electron-updater's own update-downloaded fires BEFORE Squirrel is told to
    // fetch, so keying the harness off it would stage nothing. It must not
    // write the sentinel.
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    expect(existsSync(sentinel)).toBe(false);

    nativeUpdaterEvents.get("update-downloaded")?.({}, "notes", "2.1.0");
    expect(JSON.parse(readFileSync(sentinel, "utf8"))).toEqual({
      stagedAt: expect.any(Number),
      releaseName: "2.1.0",
    });
  });

  it("registers no sentinel writer when the env var is unset", async () => {
    delete process.env.AO_E2E_UPDATE_SENTINEL;
    const sentinel = nodePath.join(stateDir, "sentinel.json");
    const { module, nativeUpdaterEvents } = await importAutoUpdater();
    await module.checkForUpdatesNow(stateDir);
    // The sentinel was never wired at import (env unset), so a native
    // update-downloaded writes nothing even if the env var is set afterwards.
    // (Other native handlers, e.g. the macOS restart handler, may exist.)
    process.env.AO_E2E_UPDATE_SENTINEL = sentinel;
    nativeUpdaterEvents.get("update-downloaded")?.({}, "notes", "2.1.0");
    delete process.env.AO_E2E_UPDATE_SENTINEL;
    expect(existsSync(sentinel)).toBe(false);
  });
});

// The AO shell is a BaseWindow hosting the UI in a WebContentsView (#3750), and
// BrowserWindow.getAllWindows() only ever returns BrowserWindow instances. The
// updater walked that registry to push status, so from 2026-08-09 it matched
// nothing and every push was dropped. `invoke` still answered its own sender, so
// updates:getStatus kept working and it read as a caching bug: "Last checked"
// was correct when Settings was reopened and never moved while it was open.
describe("renderer delivery does not depend on the window registry", () => {
  it("pushes status and telemetry through the shell sink, never through BrowserWindow", async () => {
    const { module, autoUpdater, updaterEvents, rendererSend, BrowserWindow, statusMessages, telemetryMessages } =
      await importAutoUpdater();

    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    updaterEvents.get("error")?.(new Error("net::ERR_CONNECTION_RESET"));

    // The registry is empty here exactly as it is in the packaged app, so any
    // code that reaches for it delivers nothing.
    expect(BrowserWindow.getAllWindows).not.toHaveBeenCalled();
    expect(statusMessages().length).toBeGreaterThan(0);
    expect(telemetryMessages().length).toBeGreaterThan(0);
    expect(rendererSend).toHaveBeenCalledWith("updates:status", expect.anything());
    expect(rendererSend).toHaveBeenCalledWith("updates:telemetry", expect.anything());
    expect(autoUpdater.checkForUpdates).toHaveBeenCalled();
  });

  it("resolves the sink per send, so a recreated shell still receives pushes", async () => {
    // Caching the first WebContents would silently stop delivery after the
    // window is recreated - the same class of failure, one step later.
    const { module, updaterEvents } = await importAutoUpdater();
    const first: unknown[] = [];
    const second: unknown[] = [];
    let current = first;
    module.setRendererSink(() => ({ send: (_c: string, p: unknown) => current.push(p) }));

    await module.checkForUpdatesNow(stateDir);
    expect(first.length).toBeGreaterThan(0);

    current = second;
    updaterEvents.get("update-downloaded")?.({ version: "2.1.0" });
    expect(second.length).toBeGreaterThan(0);
  });

  it("does not throw when no sink is installed yet", async () => {
    const { module } = await importAutoUpdater();
    module.setRendererSink(() => null);
    await expect(module.checkForUpdatesNow(stateDir)).resolves.toBeUndefined();
  });
});

describe("live download-to-install flow", () => {
  it("publishes starting immediately and refuses duplicate download requests", async () => {
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    await module.checkForUpdatesNow(stateDir);
    autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } });
    updaterEvents.get("update-available")?.({ version: "2.0.0" });
    let finish!: () => void;
    autoUpdater.downloadUpdate.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const download = module.downloadUpdateNow();
    expect(module.getUpdateStatus()).toMatchObject({ state: "downloading" });
    expect(module.getUpdateStatus().percent).toBeUndefined();
    await module.downloadUpdateNow();
    await vi.waitFor(() => expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1));
    updaterEvents.get("download-progress")?.({ percent: 42.8, transferred: 428, total: 1000 });
    expect(module.getUpdateStatus()).toMatchObject({ state: "downloading", percent: 42, transferred: 428, total: 1000 });
    finish();
    await download;
  });

  it("does not offer installation at 100% or before native macOS readiness", async () => {
    const restore = stubProcess("darwin", process.execPath);
    try {
      const { module, updaterEvents, nativeUpdaterEvents, autoUpdater } = await importAutoUpdater(undefined, { nativeReadyManually: true });
      await module.checkForUpdatesNow(stateDir);
      updaterEvents.get("download-progress")?.({ percent: 100, transferred: 1000, total: 1000 });
      expect(module.getUpdateStatus().state).toBe("preparing");
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
      expect(module.getUpdateStatus()).toMatchObject({ state: "preparing", staged: { ready: false } });
      const install = module.quitAndInstallUpdate();
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      nativeUpdaterEvents.get("update-downloaded")?.({}, "notes", "2.0.0");
      expect(module.getUpdateStatus().state).toBe("downloaded");
      await install;
      expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    } finally { restore(); }
  });

  it("never advances the successful check timestamp for a failure", async () => {
    const { module, updaterEvents } = await importAutoUpdater();
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-not-available")?.();
    const checkedAt = module.getUpdateStatus().checkedAt;
    updaterEvents.get("error")?.(new Error("offline"));
    expect(module.getUpdateStatus()).toMatchObject({ state: "error", checkedAt });
  });
});

it("recovers a timed-out native preparation when its native success arrives late", async () => {
  vi.useFakeTimers();
  const restore = stubProcess("darwin", process.execPath);
  try {
    const { module, updaterEvents, nativeUpdaterEvents, autoUpdater } = await importAutoUpdater(undefined, { nativeReadyManually: true });
    module.__setStagingProbesForTesting({ readStagingBytes: () => 1 });
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(module.getUpdateStatus()).toMatchObject({ state: "error", staged: { ready: false } });
    expect(module.getUpdateStatus().message).toContain("Relaunch Orchestrator");
    await expect(module.quitAndInstallUpdate()).rejects.toThrow(/Relaunch Orchestrator/);
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    nativeUpdaterEvents.get("update-downloaded")?.({}, "notes", "2.0.0");
    expect(module.getUpdateStatus().state).toBe("downloaded");
    await module.quitAndInstallUpdate("2.0.0");
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
    const records = readFileSync(nodePath.join(stateDir, "logs", "updater.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "native-preparation-started", version: "2.0.0", initialBytes: 1, runningVersion: "1.0.0" }),
      expect.objectContaining({ event: "native-preparation-sample", bytes: 1, elapsedMs: 10_000 }),
      expect.objectContaining({ event: "native-preparation-watchdog", reason: "inactivity", elapsedMs: 180_000, inactiveMs: 180_000 }),
      expect.objectContaining({ event: "operation-blocked", requestedOperation: "manual-install" }),
      expect.objectContaining({ event: "native-update-downloaded", accepted: true, preparationBlocked: true }),
    ]));
  } finally { restore(); vi.useRealTimers(); }
});

it.each(["plateau", "no-signal", "growing"])("excludes a 16-minute suspend from native preparation deadlines (%s)", async signal => {
  vi.useFakeTimers();
  const restore = stubProcess("darwin", process.execPath);
  try {
    const { module, updaterEvents, nativeAutoUpdater, powerMonitor, autoUpdater } = await importAutoUpdater(undefined, { nativeReadyManually: true });
    module.__setStagingProbesForTesting({ readStagingBytes: () => signal === "no-signal" ? undefined : signal === "growing" ? Date.now() : 1 });
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    await vi.advanceTimersByTimeAsync(2_000);
    powerMonitor.emit("suspend");
    // Timers do not run during real sleep. Move wall time forward, then fire
    // resume and the first overdue watchdog tick, nine seconds before success.
    vi.setSystemTime(Date.now() + 16 * 60_000);
    powerMonitor.emit("resume");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(module.getUpdateStatus().state).toBe("preparing");
    await vi.advanceTimersByTimeAsync(1_000);
    nativeAutoUpdater.emit("update-downloaded", {}, "notes", "2.0.0");
    expect(module.getUpdateStatus().state).toBe("downloaded");
    await module.quitAndInstallUpdate("2.0.0");
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
  } finally { restore(); vi.useRealTimers(); }
});

it("still times out active work after resume", async () => {
  vi.useFakeTimers();
  const restore = stubProcess("darwin", process.execPath);
  try {
    const { module, updaterEvents, powerMonitor } = await importAutoUpdater(undefined, { nativeReadyManually: true });
    const probe = vi.fn(() => 1);
    module.__setStagingProbesForTesting({ readStagingBytes: probe });
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    await vi.advanceTimersByTimeAsync(170_000);
    powerMonitor.emit("suspend");
    // As on a sleeping Mac, wall time passes without executing JS timers.
    vi.setSystemTime(Date.now() + 16 * 60_000);
    powerMonitor.emit("resume");
    powerMonitor.emit("resume"); // Repeated notifications cannot extend the budget.
    await vi.advanceTimersByTimeAsync(80_000);
    expect(module.getUpdateStatus().state).toBe("preparing");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(module.getUpdateStatus().state).toBe("error");
  } finally { restore(); vi.useRealTimers(); }
});

it.each(["no-events", "missing-suspend", "missing-resume"])("survives a 16-minute timer gap with %s", async events => {
  vi.useFakeTimers();
  const restore = stubProcess("darwin", process.execPath);
  try {
    const { module, updaterEvents, nativeAutoUpdater, powerMonitor, autoUpdater } = await importAutoUpdater(undefined, { nativeReadyManually: true });
    module.__setStagingProbesForTesting({ readStagingBytes: () => 1 });
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    await vi.advanceTimersByTimeAsync(2_000);
    if (events === "missing-resume") powerMonitor.emit("suspend");
    vi.setSystemTime(Date.now() + 16 * 60_000);
    if (events === "missing-suspend") powerMonitor.emit("resume");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(module.getUpdateStatus().state).toBe("preparing");
    await vi.advanceTimersByTimeAsync(1_000);
    nativeAutoUpdater.emit("update-downloaded", {}, "notes", "2.0.0");
    await module.quitAndInstallUpdate("2.0.0");
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledOnce();
    const records = readFileSync(nodePath.join(stateDir, "logs", "updater.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(records).toContainEqual(expect.objectContaining(events === "missing-resume"
      ? { event: "native-preparation-resumed", source: "watchdog-tick" }
      : { event: "native-preparation-clock-gap", excludedMs: 16 * 60_000 }));
  } finally { restore(); vi.useRealTimers(); }
});

it.each(["stale-suspend", "no-events", "backwards-clock"])("keeps real stalls bounded with %s", async events => {
  vi.useFakeTimers();
  const restore = stubProcess("darwin", process.execPath);
  try {
    const { module, updaterEvents, powerMonitor } = await importAutoUpdater(undefined, { nativeReadyManually: true });
    module.__setStagingProbesForTesting({ readStagingBytes: () => 1 });
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    if (events === "stale-suspend") powerMonitor.emit("suspend");
    else vi.setSystemTime(Date.now() + (events === "backwards-clock" ? -1 : 1) * 16 * 60_000);
    await vi.advanceTimersByTimeAsync(190_000);
    expect(module.getUpdateStatus().state).toBe("error");
  } finally { restore(); vi.useRealTimers(); }
});

it.each([true, false])("retains the absolute active-time cap across repeated suspends (power events: %s)", async powerEvents => {
  vi.useFakeTimers();
  const restore = stubProcess("darwin", process.execPath);
  try {
    const { module, updaterEvents, powerMonitor } = await importAutoUpdater(undefined, { nativeReadyManually: true });
    let bytes = 0;
    module.__setStagingProbesForTesting({ readStagingBytes: () => ++bytes });
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    for (let sleep = 0; sleep < 2; sleep++) {
      await vi.advanceTimersByTimeAsync(7 * 60_000);
      if (powerEvents) powerMonitor.emit("suspend");
      vi.setSystemTime(Date.now() + 16 * 60_000);
      if (powerEvents) powerMonitor.emit("resume");
      expect(module.getUpdateStatus().state).toBe("preparing");
    }
    await vi.advanceTimersByTimeAsync(50_000);
    expect(module.getUpdateStatus().state).toBe("preparing");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(module.getUpdateStatus().state).toBe("error");
  } finally { restore(); vi.useRealTimers(); }
});

it.each(["wrong-version", "native-error", "channel-change"])("does not recover a timeout after %s", async invalidation => {
  vi.useFakeTimers();
  const restore = stubProcess("darwin", process.execPath);
  try {
    const { module, updaterEvents, nativeAutoUpdater, autoUpdater } = await importAutoUpdater(undefined, { nativeReadyManually: true });
    module.__setStagingProbesForTesting({ readStagingBytes: () => 1 });
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    await vi.advanceTimersByTimeAsync(180_000);
    if (invalidation === "native-error") nativeAutoUpdater.emit("error", new Error("codesign rejected"));
    if (invalidation === "channel-change") module.configureFeed({ channel: "nightly", feature: null });
    nativeAutoUpdater.emit("update-downloaded", {}, "notes", invalidation === "wrong-version" ? "3.0.0" : "2.0.0");
    expect(module.getUpdateStatus().state).toBe("error");
    await expect(module.quitAndInstallUpdate()).rejects.toThrow();
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  } finally { restore(); vi.useRealTimers(); }
});

it("persists the original native verification error before rewriting its user message", async () => {
  const restore = stubProcess("darwin", process.execPath);
  try {
    const { module, updaterEvents, nativeUpdaterEvents } = await importAutoUpdater(undefined, { nativeReadyManually: true });
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    nativeUpdaterEvents.get("error")?.(Object.assign(new Error("codesign: designated requirement rejected"), { code: -1 }));
    const records = readFileSync(nodePath.join(stateDir, "logs", "updater.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "native-error", targetVersion: "2.0.0", userMessage: expect.stringContaining("Couldn't finish preparing"), error: expect.objectContaining({ message: "codesign: designated requirement rejected", code: "-1" }) }),
    ]));
    expect(records.some(record => record.event === "native-preparation-watchdog")).toBe(false);
  } finally { restore(); }
});

it.each(["no-signal-cap", "absolute-cap"])("records the %s watchdog branch", async reason => {
  vi.useFakeTimers();
  const restore = stubProcess("darwin", process.execPath);
  try {
    const { module, updaterEvents } = await importAutoUpdater(undefined, { nativeReadyManually: true });
    const startedAt = Date.now();
    module.__setStagingProbesForTesting({ readStagingBytes: () => reason === "no-signal-cap" ? undefined : Date.now() - startedAt });
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    await vi.advanceTimersByTimeAsync((reason === "no-signal-cap" ? 6 : 15) * 60_000);
    expect(module.getUpdateStatus()).toMatchObject({ state: "error", staged: { ready: false } });
    const records = readFileSync(nodePath.join(stateDir, "logs", "updater.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(records).toEqual(expect.arrayContaining([expect.objectContaining({ event: "native-preparation-watchdog", reason })]));
  } finally { restore(); vi.useRealTimers(); }
});

it("gives the signature-verification plateau a grace before calling a stall", async () => {
  vi.useFakeTimers();
  const restore = stubProcess("darwin", process.execPath);
  try {
    const { module, updaterEvents } = await importAutoUpdater(undefined, { nativeReadyManually: true });
    // Bytes appear then hold steady, as they do once ditto finishes extracting
    // and ShipIt runs its read-only signature check.
    module.__setStagingProbesForTesting({ readStagingBytes: () => 1 });
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    // Past the 90s inactivity window but still inside the verification grace:
    // the plateau alone must not be treated as a stall yet.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(module.getUpdateStatus().state).not.toBe("error");
    // Past the grace with the plateau unbroken: now it is a stall.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(module.getUpdateStatus()).toMatchObject({ state: "error", staged: { ready: false } });
  } finally { restore(); vi.useRealTimers(); }
});

it("keeps a slow stage alive past the no-signal cap once staging bytes start growing", async () => {
  vi.useFakeTimers();
  const restore = stubProcess("darwin", process.execPath);
  try {
    const start = Date.now();
    const { module, updaterEvents } = await importAutoUpdater(undefined, { nativeReadyManually: true });
    // The staging dir is created a bit after preparation begins (Squirrel stages
    // only once electron-updater has already emitted update-downloaded), then it
    // grows steadily on a slow disk.
    module.__setStagingProbesForTesting({
      readStagingBytes: () => {
        const elapsed = Date.now() - start;
        if (elapsed < 60_000) return undefined;
        return Math.floor(elapsed / 1000);
      },
    });
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    // Well past STAGE_NO_SIGNAL_CAP_MS (6 min): a run that never picked up the
    // growth signal would have been failed here; steady growth keeps it going.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(module.getUpdateStatus().state).not.toBe("error");
  } finally { restore(); vi.useRealTimers(); }
});

it("sizes the staging disk requirement from the downloaded archive", async () => {
  const restore = stubProcess("darwin", process.execPath);
  try {
    const required: number[] = [];
    const { module, updaterEvents } = await importAutoUpdater(undefined, { nativeReadyManually: true });
    module.__setStagingProbesForTesting({
      stagingDiskIsFull: (bytes: number) => { required.push(bytes); return false; },
    });
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({
      version: "2.0.0",
      files: [{ url: "AO.zip", size: 300 * 1024 * 1024 }],
    });
    // A 300 MiB archive needs a few times its size to unpack and swap, still
    // well under the 2 GiB cap a flat floor would have demanded.
    expect(required.at(-1)).toBe(3 * 300 * 1024 * 1024);
  } finally { restore(); }
});

it("falls back to the 2 GiB cap when the archive size is unknown", async () => {
  const restore = stubProcess("darwin", process.execPath);
  try {
    const required: number[] = [];
    const { module, updaterEvents } = await importAutoUpdater(undefined, { nativeReadyManually: true });
    module.__setStagingProbesForTesting({
      stagingDiskIsFull: (bytes: number) => { required.push(bytes); return false; },
    });
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
    expect(required.at(-1)).toBe(2 * 1024 * 1024 * 1024);
  } finally { restore(); }
});

describe("disk preflight refusal (#6607)", () => {
  const DISK_MESSAGE = "Not enough disk space to install the update. Free up space, then try again.";
  // Answers a check by announcing `version` the way electron-updater does.
  const offer = (
    autoUpdater: AutoUpdaterMock,
    updaterEvents: Map<string, UpdaterEventHandler>,
    version: string,
    releaseNotes?: string,
  ) => {
    autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
      updaterEvents.get("checking-for-update")?.();
      updaterEvents.get("update-available")?.({ version, releaseNotes });
      return { isUpdateAvailable: true, updateInfo: { version, releaseNotes } };
    });
  };

  it("keeps checking after a refusal and names the newer build without downloading it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const restore = stubProcess("darwin", process.execPath);
    try {
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
      module.__setStagingProbesForTesting({ stagingDiskIsFull: () => true });
      await module.checkForUpdatesNow(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
      expect(module.getUpdateStatus()).toMatchObject({ state: "error", message: DISK_MESSAGE, staged: { version: "2.0.0", ready: false } });
      expect(autoUpdater.autoInstallOnAppQuit).toBe(false);

      vi.setSystemTime(Date.now() + 60 * 60_000);
      offer(autoUpdater, updaterEvents, "2.1.0");
      await expect(module.checkForUpdatesNow(stateDir)).resolves.toBeUndefined();

      // The check reached the feed, so it counts as a check and names 2.1.0.
      const status = module.getUpdateStatus();
      expect(status).toMatchObject({ state: "error", message: DISK_MESSAGE, version: "2.1.0" });
      expect(status.checkedAt).toBe(Date.now());
      // Downloading onto a disk that cannot stage it would only fail again.
      expect(autoUpdater.autoDownload).toBe(false);
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
      await module.downloadUpdateNow();
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled();
      expect(module.getUpdateStatus()).toMatchObject({ state: "error", message: DISK_MESSAGE });
    } finally { restore(); vi.useRealTimers(); }
  });

  it("stages again in the same process once space is freed", async () => {
    const restore = stubProcess("darwin", process.execPath);
    try {
      let diskFull = true;
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
      module.__setStagingProbesForTesting({ stagingDiskIsFull: () => diskFull });
      await module.checkForUpdatesNow(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
      expect(module.getUpdateStatus().state).toBe("error");

      diskFull = false;
      autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
        // The refused build never reached Squirrel, so the re-check must fetch
        // it again (a cache hit) to hand it over.
        expect(autoUpdater.autoDownload).toBe(true);
        updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
        return { isUpdateAvailable: true, updateInfo: { version: "2.0.0" } };
      });
      await module.checkForUpdatesNow(stateDir);
      expect(module.getUpdateStatus()).toMatchObject({ state: "downloaded", version: "2.0.0" });
      expect(module.getUpdateStatus().staged?.ready).toBeUndefined();
      expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
    } finally { restore(); }
  });

  it("keeps the refusal when the automatic nightly check falls back to API discovery", async () => {
    const restore = stubProcess("darwin", process.execPath);
    const resourcesPath = mkdtempSync(nodePath.join(os.tmpdir(), "ao-nightly-disk-"));
    writeFileSync(
      nodePath.join(resourcesPath, "app-update.yml"),
      "provider: github\nowner: Untrivial-ai\nrepo: agent-orchestrator\n",
    );
    const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: resourcesPath });
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(
      JSON.stringify([{
        tag_name: "v1.0.1-nightly.202608231517",
        draft: false,
        prerelease: true,
        assets: [{ name: "nightly-mac.yml" }],
      }]),
      { status: 200 },
    )));
    try {
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater({
        enabled: true,
        channel: "nightly",
        nightlyAck: true,
        feature: null,
      });
      module.__setStagingProbesForTesting({ stagingDiskIsFull: () => true });
      await module.checkForUpdatesNow(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "1.0.1-nightly.202608231350" });
      expect(module.getUpdateStatus()).toMatchObject({ state: "error", message: DISK_MESSAGE });

      // The manifest fetch stalls, so only discovery knows about the newer build.
      autoUpdater.checkForUpdates.mockRejectedValue(new Error("request timed out"));
      await module.startAutoUpdates(stateDir);

      // Offering Download here would only be refused by the same preflight.
      expect(module.getUpdateStatus()).toMatchObject({
        state: "error",
        message: DISK_MESSAGE,
        version: "1.0.1-nightly.202608231517",
      });
    } finally {
      if (originalResourcesPath) Object.defineProperty(process, "resourcesPath", originalResourcesPath);
      else Reflect.deleteProperty(process, "resourcesPath");
      rmSync(resourcesPath, { recursive: true, force: true });
      restore();
    }
  });

  it("still refuses an explicit restart while the disk is full", async () => {
    const restore = stubProcess("darwin", process.execPath);
    try {
      const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
      module.__setStagingProbesForTesting({ stagingDiskIsFull: () => true });
      await module.checkForUpdatesNow(stateDir);
      updaterEvents.get("update-downloaded")?.({ version: "2.0.0" });
      await expect(module.quitAndInstallUpdate()).rejects.toThrow(DISK_MESSAGE);
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally { restore(); }
  });
});

describe("release notes while a newer build replaces a staged one (#6607)", () => {
  it("shows the downloading build's notes and keeps the staged notes on the stamp", async () => {
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0", releaseNotes: "Notes for 2.0.0" });
    expect(module.getUpdateStatus()).toMatchObject({ releaseNotes: "Notes for 2.0.0", staged: { releaseNotes: "Notes for 2.0.0" } });

    let notesWhileDownloading: unknown;
    let stagedNotesWhileDownloading: unknown;
    autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
      updaterEvents.get("update-available")?.({ version: "2.1.0", releaseNotes: "Notes for 2.1.0" });
      return { isUpdateAvailable: true, updateInfo: { version: "2.1.0", releaseNotes: "Notes for 2.1.0" } };
    });
    autoUpdater.downloadUpdate.mockImplementationOnce(async () => {
      updaterEvents.get("download-progress")?.({ percent: 40, transferred: 40, total: 100 });
      const status = module.getUpdateStatus();
      expect(status).toMatchObject({ state: "downloading", version: "2.1.0" });
      notesWhileDownloading = status.releaseNotes;
      stagedNotesWhileDownloading = status.staged?.releaseNotes;
    });
    await module.checkForUpdatesNow(stateDir);

    expect(autoUpdater.downloadUpdate).toHaveBeenCalled();
    expect(notesWhileDownloading).toBe("Notes for 2.1.0");
    // The restart dialog still pairs the staged build with its own changelog.
    expect(stagedNotesWhileDownloading).toBe("Notes for 2.0.0");
  });

  it("never shows the staged build's notes for a newer build with none of its own", async () => {
    const { module, autoUpdater, updaterEvents } = await importAutoUpdater();
    await module.checkForUpdatesNow(stateDir);
    updaterEvents.get("update-downloaded")?.({ version: "2.0.0", releaseNotes: "Notes for 2.0.0" });

    let notesWhileDownloading: unknown = "unset";
    autoUpdater.checkForUpdates.mockImplementationOnce(async () => {
      updaterEvents.get("update-available")?.({ version: "2.1.0" });
      return { isUpdateAvailable: true, updateInfo: { version: "2.1.0" } };
    });
    autoUpdater.downloadUpdate.mockImplementationOnce(async () => {
      updaterEvents.get("download-progress")?.({ percent: 40, transferred: 40, total: 100 });
      notesWhileDownloading = module.getUpdateStatus().releaseNotes;
    });
    await module.checkForUpdatesNow(stateDir);
    expect(notesWhileDownloading).toBeUndefined();
  });
});


it("keeps expected update outages out of handled captures and reports genuine faults", async () => {
  const { module } = await importAutoUpdater();
  const { setMainErrorSink, resetMainErrorCaptureForTests } = await import("./main-error-capture");
  const sink = vi.fn(); setMainErrorSink(sink);
  try {
    for (const error of [new Error("ETIMEDOUT"), new Error("ENOTFOUND"), ...[429, 404, 503].map(statusCode => Object.assign(new Error("updater request failed"), { statusCode }))]) module.reportUpdateFailure(error, "check");
    expect(sink).not.toHaveBeenCalled();
    module.reportUpdateFailure(Object.assign(new Error("private signature details"), { code: "ERR_UPDATER_INVALID_SIGNATURE" }), "install", "stage");
    expect(sink).toHaveBeenCalledWith(expect.objectContaining({ category: "update", reason: "stage", detail: "kind:invalid-signature" }));
    module.reportUpdateFailure(new Error("unexpected staging failure"), "install");
    expect(sink).toHaveBeenCalledTimes(2);
    expect(sink).toHaveBeenLastCalledWith(expect.objectContaining({ detail: "kind:other" }));
    module.reportUpdateFailure(Object.assign(new Error("updater request failed"), { statusCode: 403 }), "check");
    expect(sink).toHaveBeenLastCalledWith(expect.objectContaining({ category: "update", reason: "check", detail: "code:403:http_error" }));
    // The deadline error rethrown after a timed-out check is a timeout.
    module.reportUpdateFailure(new Error("Update check timed out. The update service did not respond in time. Try again."), "check");
    expect(sink).toHaveBeenCalledTimes(3);
  } finally { resetMainErrorCaptureForTests(); }
});

// Release Candidate channel (Developer Mode only). Fixtures mirror the GitHub
// releases API as observed on 2026-12-08: published RCs (v0.15.8-rc.1 through
// v0.15.10-rc.1) are prereleases WITHOUT rc*.yml manifests, Stable and Nightly
// releases carry latest*.yml / nightly*.yml.
describe("release candidate channel", () => {
  const rc = { enabled: false, channel: "rc", nightlyAck: false, feature: null, macDifferentialUpdates: true } as const;
  const stable = { enabled: false, channel: "latest", nightlyAck: false, feature: null } as const;
  const suffix = (platform: NodeJS.Platform) => (platform === "darwin" ? "-mac" : platform === "linux" ? "-linux" : "");
  const aliasAssets = [
    "agent-orchestrator-darwin-arm64.zip", "agent-orchestrator-darwin-x64.zip", "Orchestrator-darwin-arm64.dmg",
    "Orchestrator-darwin-x64.dmg", "agent-orchestrator-win32-x64.exe", "agent-orchestrator-linux-x64.AppImage",
  ].map((name) => ({ name }));
  const release = (tag: string, prerelease: boolean, manifests: string[], extra: Partial<{ draft: boolean; body: string }> = {}) => ({
    tag_name: tag, draft: false, prerelease, body: `notes for ${tag}`,
    assets: [...aliasAssets, ...manifests.flatMap((feed) => ["", "-mac", "-linux"].map((s) => ({ name: `${feed}${s}.yml` })))],
    ...extra,
  });
  // Today's live shape: newest first, RCs without manifests among nightlies.
  const liveFeed = [
    release("v0.15.11-nightly.202612071539", true, ["nightly"]),
    release("v0.15.11-pr4900.1", true, ["pr4900"]),
    release("v0.15.10", false, ["latest"]),
    release("v0.15.10-rc.1", true, []),
    release("v0.15.9", false, ["latest"]),
    release("v0.15.9-rc.1", true, []),
  ];

  let resourcesPath = "";
  let originalResourcesPath: PropertyDescriptor | undefined;
  beforeEach(() => {
    resourcesPath = mkdtempSync(nodePath.join(os.tmpdir(), "ao-rc-feed-"));
    writeFileSync(nodePath.join(resourcesPath, "app-update.yml"), "provider: github\nowner: Untrivial-ai\nrepo: agent-orchestrator\n");
    originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: resourcesPath });
  });
  afterEach(() => {
    if (originalResourcesPath) Object.defineProperty(process, "resourcesPath", originalResourcesPath);
    else Reflect.deleteProperty(process, "resourcesPath");
    rmSync(resourcesPath, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const serveReleases = (releases: unknown[]) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(releases), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };
  const feedCalls = (h: Awaited<ReturnType<typeof importAutoUpdater>>) =>
    h.autoUpdater.setFeedURL.mock.calls.map(([options]) => options as Record<string, unknown>);
  const providerName = (options: Record<string, unknown>) =>
    options.provider === "custom" ? (options.updateProvider as { name: string }).name : options.provider;

  async function rcHarness(version: string, settings: UpdateSettings = { ...rc }) {
    const h = await importAutoUpdater(settings, { version });
    h.writeUpdateSettings.mockImplementation(async (_dir, next) => { h.readUpdateSettings.mockResolvedValue(next); });
    await h.module.setMacDifferentialUpdates(stateDir, true);
    return h;
  }

  it("removes remembered staged stamps after automatic RC discovery keeps failing", async () => {
    writeFileSync(nodePath.join(stateDir, "staged-update.json"), JSON.stringify({ version: "0.15.11-rc.1", stagedAt: Date.now(), channel: "rc" }));
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("net::ERR_CONNECTION_RESET")));
    const h = await rcHarness("0.15.10");
    await h.module.startAutoUpdates(stateDir);
    await h.module.checkForUpdatesNow(stateDir);
    expect(h.module.getUpdateStatus().staged?.version).toBe("0.15.11-rc.1");
    await h.module.startAutoUpdates(stateDir);
    await h.module.startAutoUpdates(stateDir);
    expect(h.module.getUpdateStatus().staged).toBeUndefined();
    await expect(h.module.quitAndInstallUpdate()).rejects.toThrow(/Check for updates/);
  });

  it("reports failed RC discovery separately from a successful empty release list", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const h = await rcHarness("0.15.10");
    for (const [response, kind] of [
      [() => Promise.reject(new Error("net::ERR_CONNECTION_RESET")), "unreachable"],
      [() => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }) })), "unreachable"],
      [() => Promise.resolve(new Response("unavailable", { status: 503 })), "unavailable"],
      [() => Promise.resolve(Response.json({ message: "invalid list" })), "unreadable-feed"],
      [() => Promise.resolve(new Response("{invalid json")), "unreadable-feed"],
      [() => Promise.resolve({ status: 200, ok: true, json: async () => { throw new TypeError("terminated", { cause: new Error("ECONNRESET") }); } }), "unreachable"],
    ] as const) {
      fetchMock.mockImplementation(response);
      await h.module.checkForUpdatesNow(stateDir, { requestId: "rc-check" });
      expect(h.module.getUpdateStatus()).toMatchObject({ state: "error", requestId: "rc-check", errorInfo: { kind, phase: "check" } });
      expect(h.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    }
    expect(h.module.getUpdateStatus()).toMatchObject({ errorInfo: { kind: "unreachable", phase: "check" } });
    fetchMock.mockRejectedValue(new Error("net::ERR_CONNECTION_RESET"));
    await h.module.startAutoUpdates(stateDir);
    await h.module.startAutoUpdates(stateDir);
    await h.module.startAutoUpdates(stateDir);
    expect(h.module.getUpdateStatus()).toMatchObject({ checksFailing: true });
    fetchMock.mockImplementation(async () => Response.json([]));
    await h.module.checkForUpdatesNow(stateDir);
    expect(h.module.getUpdateStatus()).toMatchObject({ state: "not-available" });
    expect(feedCalls(h).map(providerName)).not.toContain("github");
  });

  it.each(["darwin", "win32", "linux"] as const)("selects only strict vX.Y.Z-rc.N releases carrying the %s RC manifest", async (platform) => {
    const { releaseFeedChannel } = (await importAutoUpdater()).module;
    const s = suffix(platform);
    const withManifest = (tag: string, prerelease = true, feed = "rc", draft = false) =>
      ({ tag_name: tag, draft, prerelease, assets: [{ name: `${feed}${s}.yml` }] });
    expect(releaseFeedChannel(withManifest("v0.15.10-rc.1"), "rc", s)).toBe("rc");
    expect(releaseFeedChannel(withManifest("v0.15.10", false, "latest"), "rc", s)).toBe("latest");
    // Today's published RCs: no manifest, not an installable update.
    for (const live of liveFeed) {
      expect(releaseFeedChannel(live, "rc", s)).toBe(live.prerelease ? undefined : "latest");
    }
    for (const rejected of [
      withManifest("v0.15.10-rc.1", true, "rc", true), // draft
      withManifest("v0.15.10-rc.1", false), // not a prerelease
      withManifest("v0.15.10-rc"), // no RC number
      withManifest("v0.15.10-rc.1.1"),
      withManifest("v0.15.10-rc.1+build.5"),
      withManifest("0.15.10-rc.1"), // no v prefix
      withManifest("v0.15.10-rcx.1"),
      withManifest("v0.15.11-nightly.202612071539", true, "nightly"),
      withManifest("v0.15.11-nightly.202612071539"), // nightly tag with an rc manifest
      withManifest("v0.15.11-pr4900.1", true, "pr4900"),
      withManifest("v0.15.10-rc.1", true, "nightly"), // wrong manifest
      withManifest("v0.15.10", true, "latest"), // stable-shaped prerelease
      { ...withManifest("v0.15.10-rc.1"), assets: [{ name: `rc${s === "-mac" ? "-linux" : "-mac"}.yml` }] }, // other platform only
    ]) {
      expect(releaseFeedChannel(rejected, "rc", s), rejected.tag_name).toBeUndefined();
    }
    // Isolation the other way: Nightly and feature channels never take RCs.
    expect(releaseFeedChannel(withManifest("v0.15.10-rc.1"), "nightly", s)).toBeUndefined();
    expect(releaseFeedChannel(withManifest("v0.15.10-rc.1"), "pr4900", s)).toBeUndefined();
  });

  describe.each(["darwin", "win32", "linux"] as const)("published Stable gate on %s", (platform) => {
    const s = suffix(platform);
    const other = s === "-mac" ? "-linux" : "-mac";
    const r = (tag: string, prerelease: boolean, manifests: string[]) =>
      ({ tag_name: tag, draft: false, prerelease, assets: manifests.map((name) => ({ name })) });

    it("never selects an RC already promoted to Stable, even when that Stable lacks this platform's manifest", async () => {
      const { selectFeedRelease } = (await importAutoUpdater()).module;
      for (const stableManifests of [[`latest${s}.yml`], [`latest${other}.yml`], []]) {
        const picked = selectFeedRelease([r("v0.15.10", false, stableManifests), r("v0.15.10-rc.1", true, [`rc${s}.yml`])], "rc", s);
        expect(picked?.release.tag_name, JSON.stringify(stableManifests)).toBe(stableManifests[0] === `latest${s}.yml` ? "v0.15.10" : undefined);
      }
      // Any higher Stable also retires older-base RCs.
      expect(selectFeedRelease([r("v0.16.0", false, []), r("v0.15.11-rc.2", true, [`rc${s}.yml`])], "rc", s)).toBeUndefined();
      // Drafts and prerelease-shaped tags never count as published Stable.
      expect(selectFeedRelease([{ ...r("v0.15.10", false, []), draft: true }, r("v0.15.10-rc.1", true, [`rc${s}.yml`])], "rc", s)?.release.tag_name).toBe("v0.15.10-rc.1");
    });

    it("selects an eligible next-base RC over the current Stable", async () => {
      const { selectFeedRelease } = (await importAutoUpdater()).module;
      const picked = selectFeedRelease([
        r("v0.15.10", false, [`latest${s}.yml`]),
        r("v0.15.10-rc.1", true, [`rc${s}.yml`]),
        r("v0.15.11-rc.1", true, [`rc${s}.yml`]),
      ], "rc", s);
      expect(picked).toMatchObject({ release: { tag_name: "v0.15.11-rc.1" }, feedChannel: "rc" });
    });

    it("skips an RC missing this platform's manifest", async () => {
      const { selectFeedRelease } = (await importAutoUpdater()).module;
      const releases = [r("v0.15.10", false, [`latest${s}.yml`]), r("v0.15.11-rc.1", true, [`rc${other}.yml`])];
      expect(selectFeedRelease(releases, "rc", s)?.release.tag_name).toBe("v0.15.10");
      expect(selectFeedRelease(releases.slice(1), "rc", s)).toBeUndefined();
    });

    it("leaves Nightly selection untouched by the Stable gate", async () => {
      const { selectFeedRelease } = (await importAutoUpdater()).module;
      expect(selectFeedRelease([r("v0.15.10", false, []), r("v0.15.10-nightly.202612010000", true, [`nightly${s}.yml`])], "nightly", s)
        ?.release.tag_name).toBe("v0.15.10-nightly.202612010000");
    });

    it("offers 0.15.9 nothing when the only RC was promoted to a Stable without this platform's manifest", async () => {
      const restore = stubProcess(platform, "/usr/bin/node");
      try {
        serveReleases([r("v0.15.10", false, [`latest${other}.yml`]), r("v0.15.10-rc.1", true, [`rc${s}.yml`])]);
        const h = await rcHarness("0.15.9");
        await h.module.checkForUpdatesNow(stateDir);
        expect(feedCalls(h).every((options) => options.provider !== "generic")).toBe(true);
        expect(h.autoUpdater.downloadUpdate).not.toHaveBeenCalled();
        expect(h.module.getUpdateStatus().state).toBe("not-available");
      } finally {
        restore();
      }
    });

    it("offers 0.15.9 the next-base RC end to end", async () => {
      const restore = stubProcess(platform, "/usr/bin/node");
      try {
        serveReleases([r("v0.15.10", false, [`latest${s}.yml`]), r("v0.15.10-rc.1", true, [`rc${s}.yml`]), r("v0.15.11-rc.1", true, [`rc${s}.yml`])]);
        const h = await rcHarness("0.15.9");
        let feedAtCheck: Record<string, unknown> | undefined;
        h.autoUpdater.checkForUpdates.mockImplementation(async () => { feedAtCheck = feedCalls(h).at(-1); return undefined; });
        await h.module.checkForUpdatesNow(stateDir);
        expect(feedAtCheck).toMatchObject({ provider: "generic", channel: "rc", url: expect.stringMatching(/\/download\/v0\.15\.11-rc\.1$/) });
        expect(h.autoUpdater.allowDowngrade).toBe(false);
      } finally {
        restore();
      }
    });
  });

  it.each(["darwin", "win32", "linux"] as const)("offers nothing on %s against today's live feed, which has no RC manifests", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    try {
      serveReleases(liveFeed);
      const h = await rcHarness("0.15.10");
      await h.module.checkForUpdatesNow(stateDir);
      const calls = feedCalls(h);
      expect(calls.every((options) => options.provider !== "generic")).toBe(true);
      expect(providerName(calls.at(-1)!)).toBe("NoReleaseCandidateProvider");
      expect(h.autoUpdater.channel).toBe("rc");
      expect(h.autoUpdater.allowDowngrade).toBe(false);
      expect(h.autoUpdater.downloadUpdate).not.toHaveBeenCalled();
      expect(h.module.getUpdateStatus().state).toBe("not-available");
    } finally {
      restore();
    }
  });

  it.each(["darwin", "win32", "linux"] as const)("resolves the newest RC on %s past newer Nightly and feature builds", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    try {
      serveReleases([
        release("v0.15.12-nightly.202612080000", true, ["nightly"]),
        release("v0.15.12-pr4901.3", true, ["pr4901"]),
        release("v0.15.11-rc.2", true, ["rc"]),
        release("v0.15.11-rc.1", true, ["rc"]),
        release("v0.15.10", false, ["latest"]),
      ]);
      const h = await rcHarness("0.15.10");
      let feedAtCheck: Record<string, unknown> | undefined;
      let channelAtCheck = "";
      h.autoUpdater.checkForUpdates.mockImplementation(async () => {
        feedAtCheck = feedCalls(h).at(-1);
        channelAtCheck = h.autoUpdater.channel;
        return undefined;
      });
      await h.module.checkForUpdatesNow(stateDir);
      expect(feedAtCheck).toEqual({
        provider: "generic",
        url: "https://github.com/Untrivial-ai/agent-orchestrator/releases/download/v0.15.11-rc.2",
        channel: "rc",
        useMultipleRangeRequest: false,
      });
      expect(channelAtCheck).toBe("rc");
      // Later background checks start from the strict RC provider again.
      expect(providerName(feedCalls(h).at(-1)!)).toBe("NoReleaseCandidateProvider");
    } finally {
      restore();
    }
  });

  it("prefers a Stable that promoted the same-base RC, without downgrade permission", async () => {
    serveReleases([release("v0.15.10", false, ["latest"]), release("v0.15.10-rc.1", true, ["rc"])]);
    const h = await rcHarness("0.15.9");
    let feedAtCheck: Record<string, unknown> | undefined;
    let channelAtCheck = "";
    let downgradeAtCheck = true;
    h.autoUpdater.checkForUpdates.mockImplementation(async () => {
      feedAtCheck = feedCalls(h).at(-1);
      channelAtCheck = h.autoUpdater.channel;
      downgradeAtCheck = h.autoUpdater.allowDowngrade;
      return undefined;
    });
    await h.module.checkForUpdatesNow(stateDir);
    expect(feedAtCheck).toMatchObject({ provider: "generic", channel: "latest", url: expect.stringMatching(/\/download\/v0\.15\.10$/) });
    expect(channelAtCheck).toBe("latest");
    expect(downgradeAtCheck).toBe(false);
    expect(h.autoUpdater.channel).toBe("rc");
  });

  it.each([
    { running: "0.15.10-rc.1", newest: "v0.15.10-rc.1" },
    { running: "0.15.10-rc.2", newest: "v0.15.10-rc.1" },
    { running: "0.15.11-nightly.202612071539", newest: "v0.15.10-rc.1" },
  ])("never points $running at an RC that is not newer ($newest)", async ({ running, newest }) => {
    serveReleases([release(newest, true, ["rc"])]);
    const h = await rcHarness(running);
    await h.module.checkForUpdatesNow(stateDir);
    expect(feedCalls(h).every((options) => options.provider !== "generic")).toBe(true);
    expect(h.autoUpdater.downloadUpdate).not.toHaveBeenCalled();
  });

  it("keeps a promoted Stable staged under RC instead of discarding it as another channel", async () => {
    serveReleases([]);
    const h = await rcHarness("0.15.9");
    await h.module.checkForUpdatesNow(stateDir);
    // Staged while the check pointed the generic feed at the promoted Stable.
    h.autoUpdater.channel = "latest";
    h.updaterEvents.get("update-downloaded")?.({ version: "0.15.10" });
    h.autoUpdater.channel = "rc";
    await h.module.checkForUpdatesNow(stateDir);
    expect(h.module.getUpdateStatus()).toMatchObject({ staged: { version: "0.15.10" } });
    expect(h.autoUpdater.autoInstallOnAppQuit).toBe(true);
  });

  it("records a promoted Stable downloaded after the check as Stable, so leaving RC keeps it", async () => {
    serveReleases([release("v0.15.10", false, ["latest"]), release("v0.15.10-rc.1", true, ["rc"])]);
    const h = await rcHarness("0.15.9");
    h.updateUpdateSettings.mockImplementation(async (_dir, update) => {
      const next = await update(await h.readUpdateSettings());
      const coerced = next.channel === "rc" && next.macDifferentialUpdates !== true ? { ...next, channel: "latest" as const } : next;
      await h.writeUpdateSettings(_dir, coerced);
      return coerced;
    });
    h.autoUpdater.checkForUpdates.mockImplementation(async () => {
      h.updaterEvents.get("update-available")?.({ version: "0.15.10" });
      return { isUpdateAvailable: true, updateInfo: { version: "0.15.10" } };
    });
    await h.module.checkForUpdatesNow(stateDir);
    expect(h.autoUpdater.channel).toBe("rc");
    // The manual Download action completes from the cached Stable offer.
    h.updaterEvents.get("update-downloaded")?.({ version: "0.15.10" });
    await h.module.setMacDifferentialUpdates(stateDir, false);
    expect(h.module.getUpdateStatus()).toMatchObject({ staged: { version: "0.15.10" } });
    expect(h.autoUpdater.autoInstallOnAppQuit).toBe(true);
  });

  describe("an offer that is available but not downloaded when Developer Mode turns off", () => {
    async function offered(feed: unknown[], version: string) {
      serveReleases(feed);
      const h = await rcHarness("0.15.9");
      h.updateUpdateSettings.mockImplementation(async (_dir, update) => {
        const next = await update(await h.readUpdateSettings());
        const coerced = next.channel === "rc" && next.macDifferentialUpdates !== true ? { ...next, channel: "latest" as const } : next;
        await h.writeUpdateSettings(_dir, coerced);
        return coerced;
      });
      h.autoUpdater.checkForUpdates.mockImplementation(async () => {
        h.updaterEvents.get("update-available")?.({ version });
        return { isUpdateAvailable: true, updateInfo: { version } };
      });
      await h.module.checkForUpdatesNow(stateDir);
      expect(h.module.getUpdateStatus()).toMatchObject({ state: "available", version });
      await h.module.setMacDifferentialUpdates(stateDir, false);
      return h;
    }

    it("withdraws an RC offer, refuses to download it and refuses a late completion", async () => {
      const h = await offered([release("v0.15.11-rc.1", true, ["rc"])], "0.15.11-rc.1");
      expect(h.module.getUpdateStatus().state).toBe("idle");
      await h.module.downloadUpdateNow("req-1");
      expect(h.autoUpdater.downloadUpdate).not.toHaveBeenCalled();
      expect(h.module.getUpdateStatus()).toMatchObject({ state: "error", message: expect.stringContaining("channel you left") });
      h.updaterEvents.get("update-downloaded")?.({ version: "0.15.11-rc.1" });
      expect(h.module.getUpdateStatus().staged).toBeUndefined();
      expect(h.autoUpdater.autoInstallOnAppQuit).toBe(false);
    });

    it("keeps a promoted Stable offer available and downloadable", async () => {
      const h = await offered([release("v0.15.10", false, ["latest"]), release("v0.15.10-rc.1", true, ["rc"])], "0.15.10");
      expect(h.module.getUpdateStatus()).toMatchObject({ state: "available", version: "0.15.10" });
      await h.module.downloadUpdateNow("req-2");
      expect(h.autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
      h.updaterEvents.get("update-downloaded")?.({ version: "0.15.10" });
      expect(h.module.getUpdateStatus()).toMatchObject({ staged: { version: "0.15.10" } });
    });
  });

  describe("returning a tester to their previous channel once their RC ships as Stable", () => {
    const shipped = [
      release("v0.15.11-nightly.202612090000", true, ["nightly"]),
      release("v0.15.10", false, ["latest"]),
      release("v0.15.10-rc.1", true, ["rc"]),
    ];

    it("remembers the channel a user left for RC and keeps it while on RC", async () => {
      serveReleases([]);
      const h = await rcHarness("0.15.9", { enabled: true, channel: "nightly", nightlyAck: true, feature: null, macDifferentialUpdates: true });
      await h.module.checkForUpdatesNow(stateDir, { settings: { ...rc, enabled: true } });
      expect(await h.readUpdateSettings()).toMatchObject({ channel: "rc", rcReturnChannel: "nightly" });
      // A later save on RC (another RC selection, the automatic switch) keeps it.
      await h.module.setUpdateSettings(stateDir, { ...rc, enabled: false });
      expect(await h.readUpdateSettings()).toMatchObject({ channel: "rc", rcReturnChannel: "nightly" });
      // Leaving RC by hand forgets it.
      await h.module.setUpdateSettings(stateDir, { ...stable, macDifferentialUpdates: true });
      expect((await h.readUpdateSettings()).rcReturnChannel).toBeUndefined();
    });

    it("moves a Nightly user running the promoted RC back to Nightly and downloads the usual Nightly update", async () => {
      serveReleases(shipped);
      const h = await rcHarness("0.15.10-rc.1", { ...rc, enabled: true, rcReturnChannel: "nightly" } as UpdateSettings);
      let feedAtCheck: Record<string, unknown> | undefined;
      let channelAtCheck = "";
      let autoDownloadAtCheck = false;
      h.autoUpdater.checkForUpdates.mockImplementation(async () => {
        feedAtCheck = feedCalls(h).at(-1);
        channelAtCheck = h.autoUpdater.channel;
        autoDownloadAtCheck = h.autoUpdater.autoDownload;
        return undefined;
      });
      await h.module.startAutoUpdates(stateDir);
      expect(await h.readUpdateSettings()).toMatchObject({ channel: "nightly", nightlyAck: true });
      expect((await h.readUpdateSettings()).rcReturnChannel).toBeUndefined();
      expect(channelAtCheck).toBe("nightly");
      expect(feedAtCheck).toMatchObject({ provider: "generic", channel: "nightly", url: expect.stringMatching(/v0\.15\.11-nightly\.202612090000$/) });
      expect(autoDownloadAtCheck).toBe(true);
      expect(h.autoUpdater.allowDowngrade).toBe(false);
    });

    it("returns to Stable when no previous channel was recorded", async () => {
      serveReleases(shipped);
      const h = await rcHarness("0.15.10-rc.1");
      await h.module.checkForUpdatesNow(stateDir);
      expect(await h.readUpdateSettings()).toMatchObject({ channel: "latest", nightlyAck: false });
      expect(h.autoUpdater.channel).toBe("latest");
    });

    it.each([
      ["its RC has not shipped yet", "0.15.10-rc.1", [release("v0.15.9", false, ["latest"]), release("v0.15.10-rc.1", true, ["rc"])]],
      ["it runs a Nightly, not an RC", "0.15.11-nightly.202612070000", shipped],
      ["it runs the Stable, not an RC", "0.15.10", shipped],
      ["only a draft Stable exists", "0.15.10-rc.1", [{ ...release("v0.15.10", false, ["latest"]), draft: true }]],
    ])("stays on RC while %s", async (_name, running, releases) => {
      serveReleases(releases);
      const h = await rcHarness(running, { ...rc, rcReturnChannel: "nightly" } as UpdateSettings);
      await h.module.checkForUpdatesNow(stateDir);
      expect(await h.readUpdateSettings()).toMatchObject({ channel: "rc", rcReturnChannel: "nightly" });
    });

    it("stays on RC when the releases list cannot be fetched, and returns on a later check", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("rate limited", { status: 403 })));
      const h = await rcHarness("0.15.10-rc.1", { ...rc, rcReturnChannel: "nightly" } as UpdateSettings);
      await h.module.checkForUpdatesNow(stateDir);
      expect((await h.readUpdateSettings()).channel).toBe("rc");
      serveReleases(shipped);
      await h.module.checkForUpdatesNow(stateDir);
      expect((await h.readUpdateSettings()).channel).toBe("nightly");
    });

    it("replaces a staged Stable from the RC channel with the Nightly after returning", async () => {
      serveReleases([release("v0.15.10-rc.1", true, ["rc"])]);
      const h = await rcHarness("0.15.10-rc.1", { ...rc, rcReturnChannel: "nightly" } as UpdateSettings);
      await h.module.checkForUpdatesNow(stateDir);
      expect((await h.readUpdateSettings()).channel).toBe("rc");
      // The promoted Stable downloads on the RC channel, then the next check returns.
      h.autoUpdater.channel = "latest";
      h.updaterEvents.get("update-downloaded")?.({ version: "0.15.10" });
      h.autoUpdater.channel = "rc";
      expect(h.module.getUpdateStatus().staged).toMatchObject({ version: "0.15.10" });
      serveReleases(shipped);
      await h.module.checkForUpdatesNow(stateDir);
      expect((await h.readUpdateSettings()).channel).toBe("nightly");
      expect(h.autoUpdater.channel).toBe("nightly");
      expect(h.module.getUpdateStatus().staged).toBeUndefined();
    });
  });

  it("returns to Stable from a newer RC without downgrading", async () => {
    serveReleases([]);
    const h = await rcHarness("0.15.11-rc.1");
    h.autoUpdater.checkForUpdates.mockImplementation(async () => {
      const available = h.autoUpdater.allowDowngrade && semver.lt("0.15.10", "0.15.11-rc.1");
      h.updaterEvents.get(available ? "update-available" : "update-not-available")?.({ version: "0.15.10" });
      return { isUpdateAvailable: available, updateInfo: { version: "0.15.10" } };
    });
    await h.module.checkForUpdatesNow(stateDir, { settings: { ...stable, macDifferentialUpdates: true } });
    expect(h.autoUpdater.channel).toBe("latest");
    expect(h.autoUpdater.allowDowngrade).toBe(false);
    expect(h.module.getUpdateStatus()).toMatchObject({ state: "unsupported", message: expect.stringContaining("older than the installed build") });
    expect(h.autoUpdater.downloadUpdate).not.toHaveBeenCalled();
  });

  it.each(["darwin", "win32", "linux"] as const)("disarms a staged RC on %s when switching to Stable", async (platform) => {
    const restore = stubProcess(platform, "/usr/bin/node");
    try {
      serveReleases([]);
      const h = await rcHarness("0.15.10");
      await h.module.checkForUpdatesNow(stateDir);
      h.updaterEvents.get("update-downloaded")?.({ version: "0.15.11-rc.1" });
      expect(h.autoUpdater.autoInstallOnAppQuit).toBe(true);
      await h.module.checkForUpdatesNow(stateDir, { settings: { ...stable, macDifferentialUpdates: true } });
      expect(h.autoUpdater.autoInstallOnAppQuit).toBe(false);
      expect(h.module.getUpdateStatus().staged).toBeUndefined();
      await expect(h.module.quitAndInstallUpdate()).rejects.toThrow(/Check for updates/);
      expect(h.autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  // The download finishes while the switch is still queued behind it. Refusing
  // in "update-downloaded" is what stops MacUpdater's Squirrel handoff.
  it.each([
    { how: "switching to Stable", leave: (h: Awaited<ReturnType<typeof importAutoUpdater>>) => h.module.setUpdateSettings(stateDir, { ...stable, macDifferentialUpdates: true }) },
    { how: "turning Developer Mode off", leave: (h: Awaited<ReturnType<typeof importAutoUpdater>>) => h.module.setMacDifferentialUpdates(stateDir, false) },
  ])("refuses an RC download that completes after $how", async ({ leave }) => {
    for (const platform of ["darwin", "win32", "linux"] as const) {
      const restore = stubProcess(platform, "/usr/bin/node");
      try {
        serveReleases([release("v0.15.11-rc.1", true, ["rc"])]);
        const h = await rcHarness("0.15.10");
        // The real store drops RC to Stable once Developer Mode is off.
        h.updateUpdateSettings.mockImplementation(async (_dir, update) => {
          const next = await update(await h.readUpdateSettings());
          const coerced = next.channel === "rc" && next.macDifferentialUpdates !== true ? { ...next, channel: "latest" as const } : next;
          await h.writeUpdateSettings(_dir, coerced);
          return coerced;
        });
        const download = deferred();
        h.autoUpdater.checkForUpdates.mockImplementation(async () => {
          h.updaterEvents.get("update-available")?.({ version: "0.15.11-rc.1" });
          return { isUpdateAvailable: true, updateInfo: { version: "0.15.11-rc.1" }, downloadPromise: download.promise };
        });
        const check = h.module.checkForUpdatesNow(stateDir);
        await flushMicrotasks();
        const left = leave(h);
        h.updaterEvents.get("update-downloaded")?.({ version: "0.15.11-rc.1" });
        expect(h.autoUpdater.autoInstallOnAppQuit, platform).toBe(false);
        expect(h.module.getUpdateStatus().staged, platform).toBeUndefined();
        download.resolve();
        await check;
        await left;
        expect(h.autoUpdater.channel, platform).toBe("latest");
        expect(h.autoUpdater.autoInstallOnAppQuit, platform).toBe(false);
        await expect(h.module.quitAndInstallUpdate()).rejects.toThrow(/Check for updates/);
      } finally {
        restore();
      }
    }
  });

  it("drops a staged RC and the RC feed when Developer Mode is turned off", async () => {
    serveReleases([]);
    const h = await rcHarness("0.15.10");
    h.updateUpdateSettings.mockImplementation(async (_dir, update) => {
      const next = await update(await h.readUpdateSettings());
      const coerced = next.channel === "rc" && next.macDifferentialUpdates !== true ? { ...next, channel: "latest" as const } : next;
      await h.writeUpdateSettings(_dir, coerced);
      return coerced;
    });
    await h.module.checkForUpdatesNow(stateDir);
    h.updaterEvents.get("update-downloaded")?.({ version: "0.15.11-rc.1" });
    await h.module.setMacDifferentialUpdates(stateDir, false);
    expect(await h.readUpdateSettings()).toMatchObject({ channel: "latest", macDifferentialUpdates: false });
    expect(h.autoUpdater.channel).toBe("latest");
    expect(providerName(feedCalls(h).at(-1)!)).toBe("StableGitHubProvider");
    expect(h.autoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(h.module.getUpdateStatus().staged).toBeUndefined();
  });

  it("leaves Stable and Nightly downloads untouched by turning Developer Mode off", async () => {
    serveReleases([]);
    const h = await importAutoUpdater({ ...stable, enabled: false }, { version: "0.15.9" });
    await h.module.checkForUpdatesNow(stateDir);
    h.updaterEvents.get("update-downloaded")?.({ version: "0.15.10" });
    await h.module.setMacDifferentialUpdates(stateDir, false);
    expect(h.module.getUpdateStatus()).toMatchObject({ staged: { version: "0.15.10" } });
    expect(h.autoUpdater.autoInstallOnAppQuit).toBe(true);
  });
});
