import { AppImageUpdater, autoUpdater as stockAutoUpdater } from "electron-updater";
import { NoReleaseCandidateProvider, StableGitHubProvider } from "./stable-github-provider";
import { MacDifferentialV2Updater } from "./mac-differential-v2-updater";
import { VerifiedNsisUpdater } from "./verified-nsis-updater";
import macV2TrustedKeys from "../../scripts/mac-differential-v2-trust.json";
import macDifferentialRollout from "../../scripts/mac-differential-rollout.json";
import { CancellationToken } from "builder-util-runtime";
import { app, powerMonitor, autoUpdater as nativeAutoUpdater } from "electron";
import { localOnly } from "./local-only";
import { hasInFlightMacUpdateRestart, startMacUpdateProgress } from "./mac-update-progress";
import { appImageMessage, getAppImageInstallBlocker, watchAppImageRelaunch } from "./linux-update-relaunch";
import { markUpdateRelaunch, type RelaunchMarker } from "./update-relaunch-flag";
import { createUpdateDiagnostics } from "./update-diagnostics";
import { accessSync, constants as fsConstants, existsSync, lstatSync, readFileSync, readdirSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import semver from "semver";
import { AO_BUNDLE_ID } from "./stale-app-copies";
import type { RequestOptions } from "node:http";
import {
  readUpdateSettings,
  macDifferentialUpdatesEnabled,
  updateUpdateSettings,
  writeUpdateSettings,
  UPDATE_SETTINGS_FILE_NAME,
  type UpdateChannel,
  type UpdateSettings,
  type UpdateStatus,
  type UpdateInstallResult,
} from "./update-settings";
import { reconcileFeaturePin } from "./feature-builds";
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import { captureMainError, type MainErrorReason } from "./main-error-capture";
import { evaluateEscalation } from "./escalation-evaluator";
import {
  boundPlainReleaseNotes,
  isNetErrorMessage,
  normalizeReleaseNotes,
  updateFailureOutcome,
  updateFailureCategory,
  type UpdateOutcome,
  type UpdatePhase,
  type UpdateTrigger,
} from "../shared/update-telemetry";
import {
  describeUpdateFailure,
  isManifest404Error,
  looksLikeRawUpdateError,
  updateErrorText,
  userFacingUpdateError,
  type UpdateErrorPhase,
  type UpdateFailure,
} from "../shared/update-error-message";

// Current AO uses the stock full-ZIP path. A future compatible build explicitly
// selects the v2 subclass; old clients never learn its metadata or map URLs.
const autoUpdater = process.platform === "darwin" && macDifferentialRollout.enabled === true
  ? new MacDifferentialV2Updater({ trustedKeys: macV2TrustedKeys })
  : process.platform === "win32" ? new VerifiedNsisUpdater() : stockAutoUpdater;

const FAIL_CLOSED_UPDATE_SETTINGS: UpdateSettings = {
  enabled: false,
  channel: "latest",
  nightlyAck: false,
  feature: null,
  macDifferentialUpdates: false,
};
let lastAppliedUpdateSettings: UpdateSettings = FAIL_CLOSED_UPDATE_SETTINGS;
let developerModeHydrated = false;
let developerModeRequested = false;
let differentialEligible = false;
let pendingTargetBytes: number | undefined;
let offeredUpdateVersion: string | undefined;
let offeredMacFiles: Array<{ url: string; size?: number }> = [];

function selectMacTargetBytes(arm64: boolean): void {
  const hasArm64 = offeredMacFiles.some(file => file.url.includes("arm64"));
  const file = offeredMacFiles.find(file =>
    /\.zip(?:$|[?#])/i.test(file.url) && file.url.includes("arm64") === (arm64 && hasArm64));
  pendingTargetBytes = typeof file?.size === "number" && Number.isFinite(file.size) && file.size >= 0
    ? file.size : undefined;
}
let transferObservation = {
  eligible: false,
  attemptedDifferential: false,
  fallback: false,
  transferred: undefined as number | undefined,
};
let updaterLoggerWired = false;

// electron-updater defaults this flag to false on macOS. Override it before
// any renderer or settings hydration can race an update operation.
if (process.platform === "darwin") autoUpdater.disableDifferentialDownload = true;
// The AppImage differential downloader needs blockMapSize in the feed, which
// scripts/feed.mjs deliberately never publishes, so every Linux attempt fails
// with a NaN RangeError before falling back to a full download. Skip it.
if (process.platform === "linux") autoUpdater.disableDifferentialDownload = true;

export function applyUpdaterPolicy(
  settings: UpdateSettings,
  platform: NodeJS.Platform = process.platform,
): void {
  lastAppliedUpdateSettings = settings;
  // Keep this gate closed until the dependency and older-client feed isolation
  // contracts pass. This repository never generates macOS release sidecars.
  const eligible = macDifferentialRollout.enabled === true && developerModeHydrated && macDifferentialUpdatesEnabled({ platform, settings });
  differentialEligible = eligible;
  if (platform === "darwin") autoUpdater.disableDifferentialDownload = !eligible;
  console.info("[auto-updater] mac differential policy", {
    eligible,
    platform,
    channel: settings.channel,
    featurePinned: settings.feature !== null,
    developerMode: settings.macDifferentialUpdates === true,
  });
}

// This observes the pinned dependency's phase messages, never its raw URLs,
// paths, HTTP headers or error stacks. Unknown messages cannot leak credentials.
function wireUpdaterLogger(): void {
  if (updaterLoggerWired || process.platform !== "darwin" || macDifferentialRollout.enabled !== true) return;
  updaterLoggerWired = true;
  const base = autoUpdater.logger ?? console;
  const observe = (level: "info" | "warn" | "error" | "debug", first: unknown) => {
    const message = typeof first === "string" ? first : "";
    if (message === "Checked for macOS Rosetta environment (isRosetta=true)" ||
        message === "Checked 'uname -a': arm64=true") {
      selectMacTargetBytes(true);
    }
    if (message.startsWith("Download block maps") || message.startsWith("Differential download:")) {
      transferObservation.attemptedDifferential = true;
      base.info("[auto-updater] differential transfer attempted");
    } else if (/(?:fall(?:ing)? back|fallback) to full download/i.test(message)) {
      transferObservation.fallback = true;
      base.warn("[auto-updater] differential transfer fell back to full download");
    } else if (level === "warn" || level === "error") {
      base[level](`[auto-updater] ${updateFailureCategory(message)}`);
    }
  };
  autoUpdater.logger = {
    info: (first: unknown) => observe("info", first),
    warn: (first: unknown) => observe("warn", first),
    error: (first: unknown) => observe("error", first),
    debug: (first: unknown) => observe("debug", first),
  };
}

/**
 * The channel an RC tester goes back to once the RC they run has shipped as
 * Stable: a published vX.Y.Z at or above the running vX.Y.Z-rc.N. Undefined
 * while they should stay on RC. Only the running build counts; someone on the
 * RC channel who never installed an RC has nothing to finish.
 */
export function promotedRcReturnChannel(
  settings: Pick<UpdateSettings, "channel" | "feature" | "rcReturnChannel">,
  runningVersion: string,
  releases: GitHubReleaseSummary[],
): "latest" | "nightly" | undefined {
  if (settings.channel !== "rc" || settings.feature) return undefined;
  if (semver.valid(runningVersion) === null || semver.prerelease(runningVersion)?.[0] !== "rc") return undefined;
  const shipped = releases.some((release) =>
    !release.draft && !release.prerelease && STABLE_TAG.test(release.tag_name) && semver.gt(release.tag_name, runningVersion));
  return shipped ? settings.rcReturnChannel ?? "latest" : undefined;
}

// Puts an RC tester back on the channel they left for RC once their RC has
// shipped as Stable, persisted so Settings shows it. The caller's usual check
// then updates them there. A failed releases fetch changes nothing; the next
// check tries again.
async function returnFromPromotedRc(
  stateDir: string,
  settings: UpdateSettings,
  signal?: AbortSignal,
): Promise<UpdateSettings> {
  if (settings.channel !== "rc" || settings.feature || semver.prerelease(app.getVersion())?.[0] !== "rc") return settings;
  const coordinates = readAppUpdateYml();
  const releases = coordinates && await fetchPublishedReleases(coordinates.owner, coordinates.repo, signal);
  if (signal?.aborted) return settings;
  const channel = releases && promotedRcReturnChannel(settings, app.getVersion(), releases);
  if (!channel) return settings;
  let moved = false;
  const latest = await updateUpdateSettings(stateDir, (current) => {
    if (current.channel !== "rc" || current.feature) return current;
    moved = true;
    const { rcReturnChannel: _left, ...rest } = current;
    return { ...rest, channel, nightlyAck: channel === "nightly" };
  });
  if (moved) console.info(`[auto-updater] release candidate ${app.getVersion()} shipped as Stable; returned to ${channel}`);
  return latest;
}

// reconcileAndPersist clears a pinned feature build whose PR has been retired
// (merged/closed/deleted/expired) and persists the change, so the next check
// resolves the home channel and moves the user back automatically. A fetch
// failure keeps the pin (see reconcileFeaturePin). Returns the effective settings.
async function reconcileAndPersist(
  stateDir: string,
  settings: UpdateSettings,
  signal?: AbortSignal,
): Promise<UpdateSettings> {
  const checkedPr = settings.feature?.pr;
  const rec = await reconcileFeaturePin(settings, signal);
  if (signal?.aborted) return settings;
  // Only RC can be promoted; other channels keep their exact check timing.
  if (!rec.cleared || checkedPr === undefined) {
    return rec.settings.channel === "rc" ? returnFromPromotedRc(stateDir, rec.settings, signal) : rec.settings;
  }

  let cleared = false;
  const latest = await updateUpdateSettings(stateDir, (current) => {
    if (current.feature?.pr !== checkedPr) return current;
    cleared = true;
    return { ...current, feature: null };
  });
  if (cleared) {
    console.info(
      "[feature-builds] pinned PR retired; cleared pin, falling back to home channel",
    );
  }
  return latest.channel === "rc" ? returnFromPromotedRc(stateDir, latest, signal) : latest;
}

// configureFeed sets the update channel on electron-updater. The repo/owner
// come from app-update.yml, written by forge.config.ts at build time. Stable
// uses the same GitHub download discovery with an exact-tag release-notes lookup.
//
// When settings.feature is set, the feed tracks the pr<N> prerelease channel
// (e.g. "pr2270") with allowPrerelease enabled. Otherwise it uses the home
// channel (latest, nightly or rc). An older binary cannot safely read a database
// already migrated by this one, so a channel switch must wait for a newer build.
// The Release Candidate channel never reads releases.atom: only the strict
// discovery in configureDirectPrereleaseFeed can offer a build on it.
export function configureFeed(
  settings: Pick<UpdateSettings, "channel" | "feature">,
): void {
  configuredFeedSettings = { channel: settings.channel, feature: settings.feature };
  if (settings.channel === "latest" && !settings.feature) {
    directFeedReleaseNotes = undefined;
    directFeedDiscoveredAvailable = undefined;
  }
  const coordinates = readAppUpdateYml();
  if (coordinates) {
    autoUpdater.setFeedURL(settings.feature
      ? { provider: "github", ...coordinates }
      : settings.channel === "latest"
        ? { provider: "custom", updateProvider: StableGitHubProvider, ...coordinates }
        : settings.channel === "rc"
          ? { provider: "custom", updateProvider: NoReleaseCandidateProvider, ...coordinates }
          : { provider: "github", ...coordinates });
  }
  if (settings.feature !== null && settings.feature !== undefined) {
    // Feature build: pin to the pr<N> semver prerelease identifier channel.
    autoUpdater.channel = `pr${settings.feature.pr}`;
    autoUpdater.allowPrerelease = true;
    autoUpdater.allowDowngrade = false;
    return;
  }

  const channel: UpdateChannel = settings.channel;
  autoUpdater.channel = channel; // "latest" | "nightly" | "rc"
  // Nightly builds ship as GitHub *prereleases*. With allowPrerelease false
  // (the default) electron-updater only inspects the latest NON-prerelease
  // release and looks for nightly-mac.yml there, which 404s. Enable prerelease
  // scanning on the nightly channel only; stable must never pull prereleases.
  autoUpdater.allowPrerelease = channel !== "latest";
  autoUpdater.allowDowngrade = false;
}

let lastStatus: UpdateStatus = { state: "idle" };
let independentStatusRevision = 0;
let eventsWired = false;
let lastCheckError: UpdateFailure | undefined;

// Staged-update tracking for the escalation evaluator: set on update-downloaded,
// re-evaluated every 30 minutes while the update sits uninstalled. stateDir is
// captured from whichever entry point wired the events (both receive it).
let stagedVersion: string | undefined;
// Sanitized notes for stagedVersion. Kept separate from the current offer so a
// newer check cannot pair its changelog with the build awaiting restart.
let stagedReleaseNotes: string | undefined;
// A persisted stamp is not an installer handoff in this process. In particular,
// MacUpdater has no native feed/server after relaunch until it downloads again.
let stagedInCurrentProcess = false;
let macRestartPreparation: Promise<UpdateInstallResult> | undefined;
let suppressFallbackCheckError: { emitted: boolean } | undefined;
let updateRestartRequested = false;
type AppImageOutcome = "installed" | "cancelled" | "failed";
let stagedAppImage: string | undefined;
let appImageCacheReset: Promise<void> | undefined;
let appImageInstall: {
  image: string;
  installerIdentity: string;
  version: string;
  marker: RelaunchMarker;
  phase: "confirming" | "installing" | "installed";
  finish?: (outcome: AppImageOutcome) => void;
} | undefined;
let restartFailureHandler: (() => void) | undefined;
let macRestartProgress: Awaited<ReturnType<typeof startMacUpdateProgress>> | undefined;
let nativeReadyVersion: string | undefined;
let nativePreparationError: Error | undefined;
// Squirrel.Mac staging has no progress event and no cancel API, so a fixed
// deadline punished slow disks (#5170). Watch the staging dir for growth and
// give up only after a stretch of no progress; fall back to a fixed cap when the
// growth signal can't be read.
const STAGE_POLL_INTERVAL_MS = 10_000;
// Power events can be missed (including during DarkWake). A delayed JS timer
// is a fallback sleep signal, not evidence that staging worked for that gap.
const STAGE_TIMER_GAP_MS = 3 * STAGE_POLL_INTERVAL_MS;
const STAGE_INACTIVITY_TIMEOUT_MS = 90_000;
// After ditto finishes extracting, ShipIt verifies the code signature: a
// read-only phase where the staging bytes plateau while real work continues.
// That plateau can outlast the inactivity window, so never call a stall on
// bytes alone until this much total time has passed; a genuinely wedged stage
// still trips on the no-signal and absolute caps below.
const STAGE_VERIFY_GRACE_MS = 3 * 60_000;
const STAGE_NO_SIGNAL_CAP_MS = 6 * 60_000;
const STAGE_ABSOLUTE_CAP_MS = 15 * 60_000;
// A ShipIt extract unpacks the downloaded zip and keeps both the old and new
// bundles around during the swap, so it needs several times the archive size in
// free space. Derive the requirement from the artifact we actually downloaded
// rather than a flat number: a small nightly should not be refused on a disk
// that comfortably fits it. A floor keeps a safety margin, and a cap keeps a
// large build from demanding more than the extraction realistically uses. When
// the artifact size is unknown, fall back to the cap.
const STAGE_ARCHIVE_EXPANSION_FACTOR = 3;
const STAGE_FREE_BYTES_FLOOR = 512 * 1024 * 1024;
const STAGE_FREE_BYTES_CAP = 2 * 1024 * 1024 * 1024;

function requiredFreeBytesToStage(archiveBytes: number | undefined): number {
  if (!archiveBytes || archiveBytes <= 0) return STAGE_FREE_BYTES_CAP;
  const derived = archiveBytes * STAGE_ARCHIVE_EXPANSION_FACTOR;
  return Math.min(STAGE_FREE_BYTES_CAP, Math.max(STAGE_FREE_BYTES_FLOOR, derived));
}
// Short user-facing lines; the raw ditto/pkzip/codesign detail is logged, not shown.
const STAGE_STALL_MESSAGE = "Couldn't finish preparing the update. Orchestrator stayed open. Relaunch Orchestrator to try again.";
const STAGE_DISK_MESSAGE = "Not enough disk space to install the update. Free up space, then try again.";
let nativePreparationBlocked: Error | undefined;
// A stage refused by the disk preflight. Unlike a stall nothing reached
// Squirrel, so this is not sticky: every updater operation re-probes the disk,
// and checks keep running meanwhile so a newer build stays visible (#6607).
let stagingDiskShortfall: { requiredBytes: number; error: Error } | undefined;
let rejectNativeOperation: ((error: Error) => void) | undefined;
let nativePreparation: { version: string; promise: Promise<void>; resume(): void; finish(error?: Error): void } | undefined;
// A timed-out native request continues in Squirrel. Keep its ownership until
// success or a native error arrives; only success for this target may unblock it.
let timedOutNativePreparation: { version: string; error: Error } | undefined;
let preparationSuspendedAt: number | undefined;
let preparationSuspendedMs = 0;

function preparationNow(): number {
  return (preparationSuspendedAt ?? Date.now()) - preparationSuspendedMs;
}

// Squirrel.Mac stages into ~/Library/Caches/<bundleId>.ShipIt. This is the OS
// updater's own working area: AO only READS it (never writes, keeps no AO state
// there; AO state stays under ~/.ao) and every read fails open to undefined.
// The path is our own bundle id, not the first ".ShipIt" that happens to be in
// the cache: another Electron app's staging dir would give a bogus byte signal
// that keeps the watchdog alive (or falsely full) while our own stage stalls.
function macShipItDir(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  try {
    const dir = path.join(os.homedir(), "Library", "Caches", `${AO_BUNDLE_ID}.ShipIt`);
    return existsSync(dir) ? dir : undefined;
  } catch { return undefined; }
}

// Bytes under the staging area, bounded so a poll can't walk a huge tree.
// undefined means no readable signal.
function shipItStagingBytes(dir: string | undefined): number | undefined {
  if (dir === undefined) return undefined;
  let total = 0;
  let seen = 0;
  let readErrors = 0;
  let firstReadError: unknown;
  const budget = 20_000;
  const walk = (d: string): void => {
    let names: string[];
    try { names = readdirSync(d); } catch (error) {
      readErrors += 1;
      firstReadError ??= error;
      return;
    }
    for (const name of names) {
      if (seen >= budget) return;
      seen += 1;
      const full = path.join(d, name);
      let st;
      try { st = lstatSync(full); } catch (error) {
        readErrors += 1;
        firstReadError ??= error;
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else total += st.size;
    }
  };
  walk(dir);
  recordUpdateDiagnostic("native-staging-probe", { entries: seen, bytes: total, readErrors, budgetReached: seen >= budget }, firstReadError);
  return seen === 0 ? undefined : total;
}

// True when the volume clearly lacks room to extract and swap the given
// requirement. Fails open.
function insufficientDiskForStaging(requiredBytes: number): boolean {
  if (process.platform !== "darwin") return false;
  try {
    const target = macShipItDir() ?? path.join(os.homedir(), "Library", "Caches");
    const { bavail, bsize } = statfsSync(target);
    return Number(bavail) * Number(bsize) < requiredBytes;
  } catch { return false; }
}

// Rewrites only known extraction/verification failures to a short line; any
// other error passes through so its own recovery and messaging stay intact.
function shortStagingMessage(err: unknown): string {
  const raw = updateErrorText(err);
  if (/no space left on device/i.test(raw)) return STAGE_DISK_MESSAGE;
  if (/ditto:|pkzip|code ?signature|codesign|failed to (?:extract|unzip)/i.test(raw)) return STAGE_STALL_MESSAGE;
  return raw;
}

function blockNativePreparation(message: string): void {
  nativePreparationBlocked = new Error(message);
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  activeDownloadCancellation?.cancel();
}

// Clears a disk shortfall once the volume has room again. The refused build was
// never handed to Squirrel, so it is treated like one remembered from an earlier
// run: the next check or restart re-downloads it (a cache hit) and re-stages.
function reprobeStagingDisk(): void {
  if (stagingDiskShortfall === undefined || stagingDiskIsFull(stagingDiskShortfall.requiredBytes)) return;
  if (nativePreparationError === stagingDiskShortfall.error) nativePreparationError = undefined;
  stagingDiskShortfall = undefined;
  stagedInCurrentProcess = false;
}

// Test seam: override the filesystem probes to drive the watchdog
// deterministically. A fresh module import restores the defaults.
let readStagingBytes: (dir: string | undefined) => number | undefined = shipItStagingBytes;
let stagingDiskIsFull: (requiredBytes: number) => boolean = insufficientDiskForStaging;
function nativeStagingFilesPresent(): boolean {
  // Test and unpackaged processes have no Squirrel staging area.
  const bundle = path.resolve(process.execPath, "..", "..", "..");
  if (!app.isPackaged || !bundle.endsWith(".app")) return true;
  const directory = macShipItDir();
  if (!directory || !existsSync(path.join(directory, "ShipItState.plist"))) return false;
  try {
    return readdirSync(directory, { withFileTypes: true }).some(update => {
      if (!update.isDirectory() || !/^update\.[^/]+$/.test(update.name)) return false;
      try {
        // Finder can rename the running app, but ShipIt extracts the zip's bundle name.
        return readdirSync(path.join(directory, update.name), { withFileTypes: true }).some(candidate =>
          candidate.isDirectory() && candidate.name.endsWith(".app") &&
          existsSync(path.join(directory, update.name, candidate.name, "Contents", "Info.plist")));
      } catch { return false; }
    });
  } catch { return false; }
}
export function __setStagingProbesForTesting(probes: {
  readStagingBytes?: (dir: string | undefined) => number | undefined;
  stagingDiskIsFull?: (requiredBytes: number) => boolean;
}): void {
  if (probes.readStagingBytes) readStagingBytes = probes.readStagingBytes;
  if (probes.stagingDiskIsFull) stagingDiskIsFull = probes.stagingDiskIsFull;
}

function beginNativePreparation(version: string, archiveBytes?: number): void {
  if (nativePreparationBlocked) {
    recordUpdateDiagnostic("native-preparation-refused", { version, reason: "blocked" }, nativePreparationBlocked);
    return;
  }
  if (nativePreparation) {
    recordUpdateDiagnostic("native-preparation-refused", { version, reason: "already-preparing", preparingVersion: nativePreparation.version });
    nativePreparationBlocked = new Error(STAGE_STALL_MESSAGE);
    nativePreparation.finish(nativePreparationBlocked);
    return;
  }
  // Catch a full disk before ditto fails partway with a cryptic pkzip error (#5170).
  const requiredBytes = requiredFreeBytesToStage(archiveBytes);
  if (stagingDiskIsFull(requiredBytes)) {
    recordUpdateDiagnostic("native-preparation-disk-full", { version, archiveBytes, requiredFreeBytes: requiredBytes, ...stagingDiagnosticSnapshot() });
    const error = new Error(STAGE_DISK_MESSAGE);
    stagingDiskShortfall = { requiredBytes, error };
    // Runs inside electron-updater's update-downloaded dispatch, before
    // MacUpdater hands the build to Squirrel, so this keeps it from staging.
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    nativeReadyVersion = undefined;
    nativePreparationError = error;
    broadcast(stagedDownloadedStatus());
    return;
  }
  stagingDiskShortfall = undefined;
  nativeReadyVersion = undefined;
  nativePreparationError = undefined;
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  // The native event can arrive outside a queued operation. Always observe rejection.
  void promise.catch(() => undefined);
  const preparation = {
    version, promise,
    resume() {
      // Re-resolve the native cache after wake and give active verification a
      // fresh inactivity window. Total active work still has the absolute cap.
      stagingDir = macShipItDir();
      lastProgressAt = preparationNow();
      lastTickAt = Date.now();
    },
    finish(error?: Error) {
      if (nativePreparation !== preparation) return;
      recordUpdateDiagnostic("native-preparation-finished", { version, elapsedMs: preparationNow() - startedAt, succeeded: error === undefined }, error);
      clearInterval(watchdog);
      nativePreparation = undefined;
      nativePreparationError = error;
      if (error) {
        nativeReadyVersion = undefined;
        rejectNativeOperation?.(error);
        reject(error);
      } else { nativeReadyVersion = version; resolve(); }
    },
  };
  // Squirrel creates the .ShipIt dir only after electron-updater has already
  // emitted update-downloaded (it stages on the checkForUpdates() call that
  // fires right after this handler runs), so the dir usually does not exist yet
  // at this point. Keep re-resolving it until it appears, otherwise the growth
  // signal never engages and every stage falls back to the flat no-signal cap.
  let stagingDir = macShipItDir();
  const startedAt = preparationNow();
  let lastTickAt = Date.now();
  let lastBytes = readStagingBytes(stagingDir);
  let lastProgressAt = startedAt;
  recordUpdateDiagnostic("native-preparation-started", {
    version, archiveBytes, initialBytes: lastBytes ?? null,
    inactivityTimeoutMs: STAGE_INACTIVITY_TIMEOUT_MS, verifyGraceMs: STAGE_VERIFY_GRACE_MS,
    noSignalCapMs: STAGE_NO_SIGNAL_CAP_MS, absoluteCapMs: STAGE_ABSOLUTE_CAP_MS,
    ...stagingDiagnosticSnapshot(),
  });
  const trip = (reason: string): void => {
    recordUpdateDiagnostic("native-preparation-watchdog", {
      version, reason, elapsedMs: preparationNow() - startedAt,
      inactiveMs: preparationNow() - lastProgressAt, lastProgressBytes: lastBytes ?? null,
      ...stagingDiagnosticSnapshot(),
    });
    // No cancel API: do not start another native request on top of this one.
    // A matching late success can recover it; otherwise offer a plain relaunch.
    console.error(`native update preparation stalled after ${Math.round((preparationNow() - startedAt) / 1000)}s with no staging progress`);
    captureMainError({ category: "update", reason: "stage", detail: "kind:stalled" });
    blockNativePreparation(STAGE_STALL_MESSAGE);
    timedOutNativePreparation = { version, error: nativePreparationBlocked! };
    preparation.finish(nativePreparationBlocked);
    broadcast(stagedDownloadedStatus());
  };
  const watchdog = setInterval(() => {
    const wallNow = Date.now();
    const tickGapMs = wallNow - lastTickAt;
    lastTickAt = wallNow;
    if (preparationSuspendedAt !== undefined) {
      // Executing JS is itself proof we are awake. Never leave the clock
      // frozen forever waiting for a resume event that may not arrive.
      const suspendedMs = Math.max(0, wallNow - preparationSuspendedAt);
      preparationSuspendedMs += suspendedMs;
      preparationSuspendedAt = undefined;
      preparation.resume();
      recordUpdateDiagnostic("native-preparation-resumed", { suspendedMs, source: "watchdog-tick" });
    } else if (tickGapMs > STAGE_TIMER_GAP_MS || tickGapMs < 0) {
      // Credit one normal poll after a long gap; exclude the rest. The same
      // adjustment keeps a backwards wall-clock change from extending budgets.
      const excludedMs = tickGapMs < 0 ? tickGapMs : tickGapMs - STAGE_POLL_INTERVAL_MS;
      preparationSuspendedMs += excludedMs;
      preparation.resume();
      recordUpdateDiagnostic("native-preparation-clock-gap", { tickGapMs, excludedMs });
    }
    const now = preparationNow();
    if (stagingDir === undefined) stagingDir = macShipItDir();
    const bytes = readStagingBytes(stagingDir);
    if (bytes !== undefined && (lastBytes === undefined || bytes > lastBytes)) {
      lastBytes = bytes;
      lastProgressAt = now;
    }
    const haveSignal = bytes !== undefined;
    recordUpdateDiagnostic("native-preparation-sample", {
      version, elapsedMs: now - startedAt, inactiveMs: now - lastProgressAt,
      bytes: bytes ?? null, lastProgressBytes: lastBytes ?? null,
      ...stagingDiagnosticSnapshot(),
    });
    // A byte plateau only counts as a stall once it has outlasted the
    // signature-verification grace, so a legitimate verify phase is not mistaken
    // for a wedge.
    const plateauStalled =
      haveSignal &&
      now - lastProgressAt >= STAGE_INACTIVITY_TIMEOUT_MS &&
      now - startedAt >= STAGE_VERIFY_GRACE_MS;
    if (
      now - startedAt >= STAGE_ABSOLUTE_CAP_MS ||
      plateauStalled ||
      (!haveSignal && now - startedAt >= STAGE_NO_SIGNAL_CAP_MS)
    ) {
      trip(now - startedAt >= STAGE_ABSOLUTE_CAP_MS ? "absolute-cap" : plateauStalled ? "inactivity" : "no-signal-cap");
    }
  }, STAGE_POLL_INTERVAL_MS);
  watchdog.unref?.();
  nativePreparation = preparation;
}

function isNativeInstallReady(): boolean {
  return process.platform !== "darwin" || (stagedInCurrentProcess && nativeReadyVersion !== undefined && nativeReadyVersion === stagedVersion);
}

function nativeStagingWasLost(): boolean {
  return process.platform === "darwin" && isNativeInstallReady() &&
    !nativeStagingFilesPresent();
}

function discardLostNativeStaging(): boolean {
  if (!nativeStagingWasLost()) return false;
  recordUpdateDiagnostic("native-staging-lost", { version: stagedVersion });
  const failure = new Error("The staged update files are missing. Orchestrator is checking for a fresh update. Confirm installation again when it is ready.");
  const restartWasRequested = updateRestartRequested;
  discardStagedBuild();
  updateRestartRequested = false;
  macRestartPreparation = undefined;
  if (activeUpdaterOperation === "manual-install") rejectNativeOperation?.(failure);
  void macRestartProgress?.fail(failure.message).catch(() => undefined);
  macRestartProgress = undefined;
  if (restartWasRequested) restartFailureHandler?.();
  applyInstallOnQuitPolicy();
  broadcastUpdaterStatus({ state: "checking" });
  return true;
}
// Sanitized release notes for the build currently on offer.
let offeredReleaseNotes: string | undefined;
// Notes resolved out-of-band for a feed whose provider cannot carry them.
// Used only as a fallback, so a provider that does supply notes always wins.
let directFeedReleaseNotes: string | undefined;
// A build strictly newer than the running one, discovered through the GitHub
// API during direct-prerelease feed setup. That discovery hits api.github.com,
// a host that answers even for users whose network cannot reach the release
// asset CDN, and it already verified the channel manifest asset exists. So it
// is a truthful "update available" even when the electron-updater check that
// follows hangs fetching that manifest from the CDN. Set per direct-feed setup,
// read only by the automatic check to surface the update the hung check could
// not. Undefined when discovery found nothing newer or is not a direct feed.
let directFeedDiscoveredAvailable: { version: string; notes?: string } | undefined;
// Which feed channel the staged build came from. A build staged from one
// channel is already armed with the OS installer, so switching channels has
// to notice that it no longer belongs (see stagedBuildIsStale).
let stagedChannel: string | undefined;
let stagedAtMs: number | undefined;
let stagedEscalated = false;
let stagedRequestId: string | undefined;
let escalationTimer: ReturnType<typeof setInterval> | undefined;
let escalationStateDir: string | undefined;
let updateDiagnostics: { stateDir: string; record: ReturnType<typeof createUpdateDiagnostics> } | undefined;

export function recordUpdateDiagnostic(
  event: string,
  fields: Record<string, string | number | boolean | null | undefined> = {},
  error?: unknown,
): void {
  try {
    if (!escalationStateDir) return;
    if (updateDiagnostics?.stateDir !== escalationStateDir) {
      updateDiagnostics = { stateDir: escalationStateDir, record: createUpdateDiagnostics(escalationStateDir, app.getVersion()) };
      updateDiagnostics.record("diagnostics-started");
    }
    updateDiagnostics.record(event, {
      operation: activeUpdaterOperation, requestId: activeUpdaterRequestId,
      phase: activeUpdaterPhase, targetVersion: nativePreparation?.version ?? pendingUpdateVersion ?? stagedVersion,
      channel: autoUpdater.channel, stagedInCurrentProcess,
      nativeReadyVersion, preparationBlocked: nativePreparationBlocked !== undefined,
      status: lastStatus.state, restartRequested: updateRestartRequested,
      ...fields,
    }, error);
  } catch { /* Observability must not change updater behavior. */ }
}

function stagingDiagnosticSnapshot(): Record<string, number | boolean | undefined> {
  try {
    const directory = macShipItDir();
    const { bavail, bsize } = statfsSync(directory ?? path.join(os.homedir(), "Library", "Caches"));
    const updates: number[] = [];
    if (directory !== undefined) {
      for (const name of readdirSync(directory).filter(name => name.startsWith("update.")).slice(0, 20)) {
        try {
          const stat = lstatSync(path.join(directory, name));
          if (stat.isDirectory()) updates.push(stat.birthtimeMs);
        } catch { /* Squirrel may have moved this directory between reads. */ }
      }
    }
    return {
      freeBytes: Number(bavail) * Number(bsize), stagingDirectoryPresent: directory !== undefined,
      updateDirectoryCount: updates.length,
      newestUpdateDirectoryBirthtimeMs: updates.length ? Math.max(...updates) : undefined,
    };
  } catch { return { snapshotReadable: false }; }
}
// Automatic re-check cadence for a long-running session. A fresh check also
// runs on every launch (startAutoUpdates), so most users are current the moment
// they open the app; this interval only governs sessions left open for a long
// stretch. Kept short so a session left open picks up a nightly or hotfix build
// within minutes rather than waiting out a day: a daily interval meant any
// release we published took up to 24h to reach users who keep the app running.
const AUTOMATIC_UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const AUTOMATIC_UPDATE_RETRY_CAP_MS = 4 * 60 * 60 * 1000;
let automaticRetryFailures = 0;
let automaticUpdateTimer: ReturnType<typeof setInterval> | undefined;
let deferredStartupCheckTimer: ReturnType<typeof setTimeout> | undefined;
let automaticUpdateTimerIntervalMs: number | undefined;
type UpdaterOperation =
  | "automatic-check"
  | "manual-check"
  | "manual-download"
  | "manual-install"
  | "settings-write"
  | "return-home"
  // Recovery cleanup. Queued rather than run inline so a download cannot start
  // into a pending cache directory that is still being emptied.
  | "cache-clear";
let activeUpdaterOperation: UpdaterOperation | undefined;
let activeUpdaterRequestId: string | undefined;
let automaticCheckPreviousStatus:
  { status: UpdateStatus; independentRevision: number } | undefined;
let updaterOperationQueue: Promise<void> = Promise.resolve();
let automaticCheckInFlight = false;
// Consecutive automatic-check failures from Chromium's network stack
// (net::ERR_*): a wedged stack fails every updater request until the app
// restarts, and automatic failures are UI-suppressed, so the install goes
// silently stale (#3526). At the threshold, statuses carry staleCheckNudge so
// the renderer can suggest a restart.
const STALE_CHECK_NUDGE_THRESHOLD = 3;
let consecutiveAutomaticNetFailures = 0;
// Consecutive automatic-check failures of ANY kind. The net:: streak above
// exists to suggest a restart, and it resets on every non-net error, so the
// failure mode that actually strands an install — a manifest 404 on every
// check — can never trip it. This counter does not care why the check failed:
// past the threshold the renderer is told, because an updater that has failed
// this many times in a row is indistinguishable from a healthy one otherwise.
const FAILING_CHECK_THRESHOLD = 3;
let consecutiveAutomaticCheckFailures = 0;
let automaticCheckFailureCounted = false;
let failingChecksPublished = false;
// One automatic check can both emit an "error" event and reject
// checkForUpdates(); count that as a single failure.
let automaticCheckNetFailureCounted = false;
// Which stage the active operation reached, and what it was fetching. Tracked
// here because the renderer cannot know either: automatic failures never
// broadcast a status, and error statuses carry no version.
let activeUpdaterPhase: UpdatePhase = "check";
let pendingUpdateVersion: string | undefined;
// Stalled-download watchdog. electron-updater keeps its request open when a
// download stops receiving bytes, so AO kept the last percentage forever, held
// the updater queue occupied, and offered nothing to retry. Bytes that are
// genuinely slow still advance the percentage, so inactivity is the signal, not
// elapsed time.
const DOWNLOAD_STALL_TIMEOUT_MS = 2 * 60 * 1000;
let downloadStallTimer: ReturnType<typeof setTimeout> | undefined;
let activeDownloadCancellation: CancellationToken | undefined;
let downloadStalled = false;
let manualDownloadPending = false;

function clearDownloadStallWatchdog(): void {
  if (downloadStallTimer !== undefined) {
    clearTimeout(downloadStallTimer);
    downloadStallTimer = undefined;
  }
  activeDownloadCancellation = undefined;
}

/**
 * (Re)arm the watchdog. Called on every progress event, so the deadline only
 * expires when nothing has advanced for the whole window.
 */
function armDownloadStallWatchdog(): void {
  if (downloadStallTimer !== undefined) clearTimeout(downloadStallTimer);
  downloadStallTimer = setTimeout(() => {
    downloadStallTimer = undefined;
    downloadStalled = true;
    console.error("update download stalled; cancelling");
    recordUpdateDiagnostic("download-watchdog", { version: pendingUpdateVersion });
    // Cancel so electron-updater releases its request and the serialized
    // operation can finish. Without this the queue stays blocked and even a
    // manual retry would just wait behind the dead download.
    activeDownloadCancellation?.cancel();
    activeDownloadCancellation = undefined;
    emitUpdateOutcome(
      updateFailureOutcome("download stalled", "download", activeUpdateTrigger(), pendingUpdateVersion),
    );
    broadcast(
      withActiveRequest({
        state: "error",
        message: "Download stopped responding. Try again.",
        ...(pendingUpdateVersion === undefined ? {} : { version: pendingUpdateVersion }),
      }),
    );
  }, DOWNLOAD_STALL_TIMEOUT_MS);
  downloadStallTimer.unref?.();
}

// Session-scoped time of the most recent completed feed check. Packaged apps
// check the selected channel at launch regardless of whether automatic
// downloading is enabled.
let lastCheckedAtMs: number | undefined;

/**
 * Where renderer pushes go.
 *
 * NOT BrowserWindow.getAllWindows(). Since #3750 the AO shell is a BaseWindow
 * hosting the UI in a WebContentsView, and BrowserWindow.getAllWindows() only
 * ever returns BrowserWindow instances — so enumerating windows here matched
 * nothing and every "updates:status" and "updates:telemetry" push was dropped
 * on the floor from 2026-08-09 onward. `invoke` handlers reply to their own
 * sender regardless of window type, so updates:getStatus kept working and the
 * breakage looked like a stale-cache bug: Settings showed a correct timestamp
 * on reopen and never moved while open.
 *
 * main.ts owns the shell handle and already pushes daemon status this way
 * (`getShellWebContents()?.send("daemon:status", …)`), so it injects the same
 * resolver here rather than this module reaching back into it.
 */
type RendererSink = { send: (channel: string, payload: unknown) => void };
let resolveRendererSink: () => RendererSink | null | undefined = () => undefined;

export function setRendererSink(resolve: () => RendererSink | null | undefined): void {
  resolveRendererSink = resolve;
}

// Resolved per send, never cached: the shell WebContents is replaced when the
// window is recreated, and holding the first one would silently stop delivering.
function sendToRenderer(channel: string, payload: unknown): void {
  resolveRendererSink()?.send(channel, payload);
}

// emitUpdateOutcome pushes an update outcome to renderers on a channel separate
// from "updates:status", so suppressing a status for UI reasons (as the
// automatic path does) never suppresses the telemetry for it.
function emitUpdateOutcome(outcome: UpdateOutcome): void {
  if (outcome.phase === "download" && process.platform === "darwin") {
    outcome = {
      ...outcome,
      differential_eligible: transferObservation.eligible,
      transfer_mode: transferObservation.attemptedDifferential ? "differential" : "full",
      fallback: transferObservation.fallback,
      ...(transferObservation.transferred === undefined ? {} : { transferred_bytes: transferObservation.transferred }),
      ...(pendingTargetBytes === undefined ? {} : { target_bytes: pendingTargetBytes }),
    };
  }
  sendToRenderer("updates:telemetry", outcome);
}

function activeUpdateTrigger(): UpdateTrigger {
  return activeUpdaterOperation === "automatic-check" ? "automatic" : "manual";
}

function emitUpdateFailure(err: unknown): void {
  recordUpdateDiagnostic("update-failure", {}, err);
  const message = updateErrorText(err);
  emitUpdateOutcome(
    updateFailureOutcome(message, activeUpdaterPhase, activeUpdateTrigger(), pendingUpdateVersion),
  );
}

// broadcast pushes the latest update status to every renderer window so the
// Global Settings Updates section can reflect check/download progress live.
function broadcast(
  status: UpdateStatus,
  owner: "independent" | "automatic-operation" = "independent",
): void {
  if (activeUpdaterOperation === "manual-download" && manualDownloadPending) {
    if (status.state === "checking") status = { ...status, state: "downloading" };
    if (status.state === "error" && status.errorInfo?.phase === "check") {
      status = { ...status, errorInfo: { ...status.errorInfo, phase: "download" } };
    }
  }
  // Error paths rewrite their failure before broadcasting it. This catches one
  // that builds its own message from updater text, so Settings never gets a
  // dump (#5755).
  const safeStatus: UpdateStatus =
    status.state === "error" && status.message !== undefined && looksLikeRawUpdateError(status.message)
      ? { ...status, ...updateErrorFields(status.message, failedUpdatePhase()) }
      : status;
  const statusWithCheckTime: UpdateStatus =
    lastCheckedAtMs === undefined || safeStatus.checkedAt !== undefined
      ? safeStatus
      : { ...safeStatus, checkedAt: lastCheckedAtMs };
  const { releaseNotes: _ignored, ...statusWithoutNotes } = statusWithCheckTime;
  const stamped: UpdateStatus = {
    ...statusWithoutNotes,
    ...stagedStamp(),
    ...releaseNotesFor(safeStatus),
    ...checkErrorFields(),
    ...(consecutiveAutomaticNetFailures >= STALE_CHECK_NUDGE_THRESHOLD
      ? { staleCheckNudge: true }
      : {}),
    ...(consecutiveAutomaticCheckFailures >= FAILING_CHECK_THRESHOLD
      ? { checksFailing: true }
      : {}),
  };
  if (owner === "independent") {
    independentStatusRevision += 1;
    if (
      activeUpdaterOperation === "automatic-check" &&
      automaticCheckPreviousStatus !== undefined
    ) {
      automaticCheckPreviousStatus = {
        status: stamped,
        independentRevision: independentStatusRevision,
      };
    }
  }
  lastStatus = stamped;
  sendToRenderer("updates:status", stamped);
}

function withActiveRequest(status: UpdateStatus): UpdateStatus {
  return activeUpdaterRequestId === undefined
    ? status
    : { ...status, requestId: activeUpdaterRequestId };
}

function broadcastUpdaterStatus(status: UpdateStatus): void {
  const ownedStatus = withActiveRequest(status);
  broadcast(
    ownedStatus,
    activeUpdaterOperation === "automatic-check"
      ? "automatic-operation"
      : "independent",
  );
}

function broadcastCompletedCheck(
  status: UpdateStatus,
  checkSucceeded = status.state !== "error",
): void {
  if (checkSucceeded) {
    lastCheckedAtMs = Date.now();
    lastCheckError = undefined;
  }
  broadcastUpdaterStatus(status);
}

// --- Read-only release-feed helpers (packaged app only; every failure is silent).
// These regex-parse flat keys out of electron-builder yml files on purpose: no
// yaml dependency, and a parse miss just means "no info", never an error state
// (see issue #2270 for why this path must not broadcast errors).

/** Owner/repo from the bundled app-update.yml; undefined in dev or on any failure. */
function readAppUpdateYml(): { owner: string; repo: string } | undefined {
  if (!app.isPackaged) return undefined;
  try {
    const yml = readFileSync(
      path.join(process.resourcesPath, "app-update.yml"),
      "utf8",
    );
    const owner = /^owner:\s*(.+)$/m.exec(yml)?.[1]?.trim();
    const repo = /^repo:\s*(.+)$/m.exec(yml)?.[1]?.trim();
    return owner && repo ? { owner, repo } : undefined;
  } catch {
    return undefined;
  }
}

interface GitHubReleaseSummary {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  body?: string | null;
  assets?: Array<{ name?: string }>;
}

// Retain only one public release response. Revalidate on every check: a 304
// avoids transferring/parsing the whole history without hiding a new release.
// Never use cached discovery on a network failure or for another repository.
let releaseDiscoveryCache: { url: string; etag: string; releases: GitHubReleaseSummary[] } | undefined;

const RELEASE_CANDIDATE_TAG = /^v\d+\.\d+\.\d+-rc\.\d+$/;
const STABLE_TAG = /^v\d+\.\d+\.\d+$/;

/**
 * The manifest channel a published release serves for `channel`, or undefined
 * when it is not a candidate. A candidate must carry its own platform manifest:
 * a listed tag without one is not an installable update.
 *
 * Release Candidate is strict: only exact vX.Y.Z-rc.N prereleases, never a
 * nightly, pr<N> or loosely shaped "rc" tag. A published Stable is also a
 * candidate, so an RC promoted to Stable (vX.Y.Z > vX.Y.Z-rc.N) moves its
 * testers onto the Stable build instead of leaving them on the RC.
 */
export function releaseFeedChannel(
  release: GitHubReleaseSummary,
  channel: string,
  suffix = platformSuffix(),
): string | undefined {
  if (release.draft) return undefined;
  const hasManifest = (feed: string) =>
    release.assets?.some((asset) => asset.name === `${feed}${suffix}.yml`) === true;
  if (channel === "rc") {
    if (release.prerelease && RELEASE_CANDIDATE_TAG.test(release.tag_name) && hasManifest("rc")) return "rc";
    if (!release.prerelease && STABLE_TAG.test(release.tag_name) && hasManifest("latest")) return "latest";
    return undefined;
  }
  const parsed = semver.valid(release.tag_name);
  return release.prerelease && parsed !== null && semver.prerelease(parsed)?.[0] === channel && hasManifest(channel)
    ? channel
    : undefined;
}

/**
 * The newest release `channel` may offer, with the manifest channel to read.
 *
 * On RC, any published Stable disqualifies every RC at or below it, whether or
 * not that Stable carries this platform's manifest: vX.Y.Z-rc.N is stale once
 * vX.Y.Z ships, so a user still on an older Stable is never offered it.
 */
export function selectFeedRelease(
  releases: GitHubReleaseSummary[],
  channel: string,
  suffix = platformSuffix(),
): { release: GitHubReleaseSummary; feedChannel: string } | undefined {
  const newestStable = channel === "rc"
    ? releases
      .filter((release) => !release.draft && !release.prerelease && STABLE_TAG.test(release.tag_name))
      .map((release) => release.tag_name)
      .sort(semver.rcompare)[0]
    : undefined;
  return releases
    .map((release) => ({ release, feedChannel: releaseFeedChannel(release, channel, suffix) }))
    .filter((candidate): candidate is { release: GitHubReleaseSummary; feedChannel: string } =>
      candidate.feedChannel !== undefined &&
      !(candidate.feedChannel === "rc" && newestStable !== undefined && semver.lte(candidate.release.tag_name, newestStable)))
    .sort((left, right) => semver.rcompare(left.release.tag_name, right.release.tag_name))[0];
}

/**
 * Resolve a completed Nightly, pinned feature or Release Candidate build
 * through GitHub's API. electron-updater's GitHub provider discovers
 * prereleases through releases.atom, which can lag
 * behind a just-published release even when the release and manifest are ready.
 * Nightly and feature discovery failures fall back to the configured provider.
 * RC has no alternate discovery source, so its failures must reach the caller.
 */
async function fetchPublishedReleases(owner: string, repo: string, signal?: AbortSignal, strict = false): Promise<GitHubReleaseSummary[] | undefined> {
  try {
    const url = `https://api.github.com/repos/${owner}/${repo}/releases?per_page=100`;
    const cached = releaseDiscoveryCache?.url === url ? releaseDiscoveryCache : undefined;
    const response = await fetch(
      url,
      {
        cache: "no-store",
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": `ao-desktop/${app.getVersion()}`,
          ...(cached ? { "If-None-Match": cached.etag } : {}),
        },
        signal: signal ?? AbortSignal.timeout(10000),
      },
    );
    if (response.status !== 304 && !response.ok) throw Object.assign(new Error(`Release discovery failed: HTTP ${response.status}`), { statusCode: response.status });
    const releases = response.status === 304 ? cached?.releases : (await response.json().catch((err: unknown) => {
      if (err instanceof SyntaxError) throw Object.assign(err, { code: "ERR_UPDATER_INVALID_RELEASE_FEED" });
      throw err;
    })) as GitHubReleaseSummary[];
    if (!Array.isArray(releases)) throw Object.assign(new Error("Release discovery returned an invalid releases list"), { code: "ERR_UPDATER_INVALID_RELEASE_FEED" });
    if (response.status !== 304) {
      const etag = response.headers.get("etag");
      releaseDiscoveryCache = etag ? { url, etag, releases } : undefined;
    }
    return releases;
  } catch (err) {
    if (strict) {
      if (err instanceof TypeError && err.cause instanceof Error) {
        const code = "code" in err.cause ? String(err.cause.code) : "";
        throw new AoError("UPDATE_DISCOVERY_NETWORK", `${err.message}: ${code} ${err.cause.message}`, { cause: err });
      }
      throw err;
    }
    return undefined;
  }
}

async function fetchLatestCompletedPrereleaseTag(
  owner: string,
  repo: string,
  channel: string,
  signal?: AbortSignal,
): Promise<{ tag: string; body?: string; feedChannel: string } | undefined> {
  try {
    const releases = await fetchPublishedReleases(owner, repo, signal, channel === "rc");
    if (releases === undefined) return undefined;
    const newest = selectFeedRelease(releases, channel);
    if (newest === undefined) return undefined;
    // The body comes back on the same response, so carrying it costs nothing.
    // Every channel resolved this way needs it: the direct feed below is
    // electron-updater's GENERIC provider, which never populates releaseNotes
    // (only GitHubProvider does), and the channel manifests have no field for
    // them. Without this the "what's new" section could never say anything on
    // nightly or on a pinned feature build.
    return {
      tag: newest.release.tag_name,
      feedChannel: newest.feedChannel,
      ...(typeof newest.release.body === "string" ? { body: newest.release.body } : {}),
    };
  } catch (err) {
    if (channel === "rc") throw err;
    return undefined;
  }
}

function directPrereleaseChannel(
  settings: Pick<UpdateSettings, "channel" | "feature">,
): string | undefined {
  if (settings.feature) return `pr${settings.feature.pr}`;
  return settings.channel === "latest" ? undefined : settings.channel;
}

/**
 * Point one Nightly check directly at the newest completed release. Applies to
 * automatic checks as well as manual ones: an atom feed that lags a fresh
 * release makes a background check answer "not-available" and the install goes
 * silently stale, and an entry whose manifest has not finished uploading 404s
 * a check whose error the automatic path deliberately swallows — in both cases
 * the sidebar never learns an update exists.
 * The returned reset restores the normal GitHub provider for later background
 * checks; electron-updater retains the direct provider with the discovered
 * update, so a subsequent Download action still uses the correct asset URLs.
 */
async function configureDirectPrereleaseFeed(
  settings: UpdateSettings,
  signal?: AbortSignal,
): Promise<(() => void) | undefined> {
  // Cleared up front so a discovery that finds nothing newer (or bails below)
  // never leaves a stale build from a previous check readable by the caller.
  directFeedDiscoveredAvailable = undefined;
  const channel = directPrereleaseChannel(settings);
  if (!channel) return undefined;
  const coordinates = await readAppUpdateYml();
  if (!coordinates) return undefined;
  const release = await fetchLatestCompletedPrereleaseTag(
    coordinates.owner,
    coordinates.repo,
    channel,
    signal,
  );
  if (signal?.aborted || !release) return undefined;
  const { tag, feedChannel } = release;
  const runningVersion = app.getVersion();
  if (
    semver.valid(runningVersion) !== null &&
    semver.prerelease(runningVersion)?.[0] === channel &&
    semver.lt(tag, runningVersion)
  ) {
    return undefined;
  }
  // Upgrade only: RC never points at a build that is not strictly newer, so
  // joining or leaving it can never stage a downgrade.
  if (channel === "rc" && semver.valid(runningVersion) !== null && !semver.gt(tag, runningVersion)) {
    return undefined;
  }

  // Stand in for what the generic provider cannot supply. Overwritten by the
  // real thing if a later event does carry notes.
  directFeedReleaseNotes = normalizeReleaseNotes(release.body);
  // Record the discovered build when it is strictly newer than what is running,
  // so the automatic check can still show it if the manifest fetch stalls. An
  // unparseable running version is treated as "older" so the discovered build
  // still surfaces rather than being silently dropped.
  if (
    semver.valid(tag) !== null &&
    (semver.valid(runningVersion) === null || semver.gt(tag, runningVersion))
  ) {
    directFeedDiscoveredAvailable = {
      // Release tags carry a "v" prefix; status versions are bare (electron-updater's
      // info.version), and every label adds its own "v".
      version: semver.valid(tag)!,
      ...(directFeedReleaseNotes !== undefined ? { notes: directFeedReleaseNotes } : {}),
    };
  }
  autoUpdater.setFeedURL({
    provider: "generic",
    url: `https://github.com/${coordinates.owner}/${coordinates.repo}/releases/download/${tag}`,
    channel: feedChannel,
    useMultipleRangeRequest: false,
  });
  if (autoUpdater.channel !== feedChannel) {
    // The generic provider reads updater.channel before its own option. RC
    // resolving to a promoted Stable must fetch that release's latest manifest.
    autoUpdater.channel = feedChannel;
    // Assigning channel turns downgrades back on inside electron-updater.
    autoUpdater.allowDowngrade = false;
  }
  return () => configureFeed(settings);
}

/** Platform suffix matching the feed.mjs naming convention. */
function platformSuffix(): string {
  if (process.platform === "darwin") return "-mac";
  if (process.platform === "linux") return "-linux";
  return "";
}

/** Latest stable version via GitHub's /releases/latest redirect; undefined on any failure. */
async function fetchLatestStableVersion(
  owner: string,
  repo: string,
): Promise<string | undefined> {
  const url = `https://github.com/${owner}/${repo}/releases/latest/download/latest${platformSuffix()}.yml`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return undefined;
    return (
      /^version:\s*(.+)$/m.exec(await res.text())?.[1]?.trim() || undefined
    );
  } catch {
    return undefined;
  }
}

/** important flag on the staged nightly's release yml; false when absent, 404, or any failure. */
async function fetchNightlyImportant(
  owner: string,
  repo: string,
  version: string,
): Promise<boolean> {
  const url = `https://github.com/${owner}/${repo}/releases/download/v${version}/nightly${platformSuffix()}.yml`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return false;
    return /^important:\s*true\s*$/m.test(await res.text());
  } catch {
    return false;
  }
}

/**
 * The `staged` stamp every status carries while a build waits to install, so a
 * transient checking/available/not-available state cannot make the sidebar's
 * restart row disappear mid-check. Empty when nothing is staged.
 */
function stagedStamp(): Pick<UpdateStatus, "staged"> {
  if (stagedAtMs === undefined) return {};
  return {
    staged: {
      ...(stagedVersion === undefined ? {} : { version: stagedVersion }),
      stagedAt: stagedAtMs,
      escalated: stagedEscalated,
      ...(isNativeInstallReady() && nativeStagingFilesPresent() ? {} : { ready: false }),
      ...(stagedReleaseNotes === undefined ? {} : { releaseNotes: stagedReleaseNotes }),
    },
  };
}

/**
 * Notes for the build a status describes. `staged.releaseNotes` always carries
 * the staged build's own notes; this top-level field follows `status.version`.
 * A status about a newer build (one downloading over the staged one, or one the
 * disk preflight is holding back) gets the offer's notes, never the staged
 * build's changelog under the newer version (#6607). Everything else keeps the
 * staged build's notes, as the restart flows expect.
 */
function releaseNotesFor(status: UpdateStatus): Pick<UpdateStatus, "releaseNotes"> {
  const describesAnOffer =
    status.state === "available" ||
    status.state === "downloading" ||
    status.state === "preparing" ||
    status.state === "downloaded" ||
    (status.state === "error" && status.version !== undefined);
  const offerSupersedesStaged =
    describesAnOffer && hasStagedBuild() && status.version !== undefined && status.version !== stagedVersion;
  let notes = status.releaseNotes;
  if (offerSupersedesStaged) {
    notes ??= offeredReleaseNotes;
  } else if (stagedAtMs !== undefined && stagedReleaseNotes !== undefined) {
    notes = stagedReleaseNotes;
  } else if (describesAnOffer && !hasStagedBuild()) {
    // "not-available" carrying notes for a build the user already has would
    // read as news, so only offers pick up the offered notes.
    notes ??= offeredReleaseNotes;
  }
  return notes === undefined ? {} : { releaseNotes: notes };
}

/**
 * Staged-build provenance, persisted beside the update settings.
 *
 * stagedVersion/stagedChannel are module state, so a relaunch that did NOT
 * install (a blocked location, a crash, a quit Squirrel could not finish) came
 * back knowing nothing about the build still sitting armed in the cache. A
 * channel switch after that restart could not be recognised as stranding
 * anything, which is the case stagedBuildIsStale exists to catch.
 */
const STAGED_UPDATE_FILE_NAME = "staged-update.json";

function stagedUpdateFile(stateDir: string): string {
  return path.join(stateDir, STAGED_UPDATE_FILE_NAME);
}

// Keep removal behind older writes so a failed staging attempt cannot reappear
// on relaunch, or delete the provenance of its replacement.
let stagedPersistenceQueue: Promise<unknown> = Promise.resolve();

/** Persist in event order without blocking updater events. */
function persistStagedBuild(stateDir: string | undefined): void {
  if (stateDir === undefined || stagedVersion === undefined || stagedAtMs === undefined) return;
  const releaseNotes = stagedReleaseNotes;
  const payload = `${JSON.stringify({
    version: stagedVersion,
    stagedAt: stagedAtMs,
    channel: stagedChannel,
    ...(releaseNotes === undefined ? {} : { releaseNotes }),
  })}\n`;
  // mkdir first: this can be the earliest write into the state dir on a fresh
  // install, and writeUpdateSettings is not guaranteed to have run yet.
  stagedPersistenceQueue = stagedPersistenceQueue
    .then(() => mkdir(stateDir, { recursive: true, mode: 0o750 }))
    .then(() => writeFile(stagedUpdateFile(stateDir), payload, { mode: 0o600 }))
    .catch(() => undefined);
}

function forgetPersistedStagedBuild(stateDir: string | undefined): void {
  if (stateDir === undefined) return;
  stagedPersistenceQueue = stagedPersistenceQueue
    .then(() => unlink(stagedUpdateFile(stateDir)))
    .catch(() => undefined);
}

/**
 * Reload provenance for a build staged by an earlier run.
 *
 * Discards it when the running build already matches or supersedes the staged
 * build. An older binary cannot safely read a database migrated by this one.
 * Unreadable provenance is also discarded because inventing it is worse than
 * having none.
 */
function restoreStagedBuild(stateDir: string): void {
  // Synchronous on purpose. Awaiting a real filesystem read here would push the
  // launch-time update check behind an I/O turn for a small file read exactly
  // once per process.
  let raw: {
    version?: unknown;
    stagedAt?: unknown;
    channel?: unknown;
    releaseNotes?: unknown;
  };
  try {
    raw = JSON.parse(readFileSync(stagedUpdateFile(stateDir), "utf8")) as typeof raw;
  } catch {
    return;
  }
  const olderStaged = typeof raw.version === "string" &&
    semver.valid(raw.version) !== null &&
    semver.valid(app.getVersion()) !== null &&
    semver.lt(raw.version, app.getVersion());
  if (
    typeof raw.version !== "string" ||
    typeof raw.stagedAt !== "number" ||
    !Number.isFinite(raw.stagedAt) ||
    raw.version === app.getVersion() ||
    olderStaged
  ) {
    if (olderStaged) discardStagedBuild();
    else forgetPersistedStagedBuild(stateDir);
    return;
  }
  stagedVersion = raw.version;
  stagedAtMs = raw.stagedAt;
  stagedChannel = typeof raw.channel === "string" ? raw.channel : undefined;
  stagedReleaseNotes = boundPlainReleaseNotes(
    typeof raw.releaseNotes === "string" ? raw.releaseNotes : undefined,
  );
  stagedEscalated = false;
}

/** Refresh notes only when they describe the build that is already staged. */
function refreshStagedReleaseNotes(
  version: string | undefined,
  notes: Parameters<typeof normalizeReleaseNotes>[0],
): void {
  if (
    version === undefined ||
    stagedVersion === undefined ||
    (version !== stagedVersion &&
      (semver.valid(version) === null ||
        semver.valid(stagedVersion) === null ||
        !semver.eq(version, stagedVersion)))
  ) return;
  const releaseNotes = normalizeReleaseNotes(notes) ?? directFeedReleaseNotes;
  if (releaseNotes === undefined || releaseNotes === stagedReleaseNotes) return;
  stagedReleaseNotes = releaseNotes;
  persistStagedBuild(escalationStateDir);
}

/** The feed channel a settings object resolves to. Mirrors configureFeed. */
function effectiveChannel(
  settings: Pick<UpdateSettings, "channel" | "feature">,
): string {
  return settings.feature ? `pr${settings.feature.pr}` : settings.channel;
}

/** Identify the running build independently of a channel choice already saved by Settings. */
function installedUpdateChannel(): string {
  const prerelease = semver.prerelease(app.getVersion())?.[0];
  return typeof prerelease === "string" ? prerelease : "latest";
}

function isChannelTransition(settings: Pick<UpdateSettings, "channel" | "feature">): boolean {
  return effectiveChannel(settings) !== installedUpdateChannel();
}

function unavailableChannelStatus(version?: string): UpdateStatus {
  if (version && isChannelTransition(lastAppliedUpdateSettings) &&
      semver.valid(version) && semver.valid(app.getVersion()) &&
      semver.lt(version, app.getVersion())) {
    return {
      state: "unsupported",
      message: "This channel's latest release is older than the installed build. Orchestrator will switch when a newer release is available.",
    };
  }
  return { state: "not-available" };
}

/**
 * True when the staged build belongs to a channel the user is no longer on.
 *
 * This matters because staging is not reversible. On macOS a completed download
 * hands the build to Squirrel (MacUpdater calls nativeUpdater.checkForUpdates()
 * when autoInstallOnAppQuit is set), and the resulting ShipIt process sits
 * waiting for the app to exit. Clearing autoInstallOnAppQuit afterwards does not
 * disarm it: quitting still installs that build. Switching from nightly to
 * stable therefore used to install the NIGHTLY on the next quit, while Settings
 * said "Restart to switch to Stable".
 *
 * The only reliable way out is to stage the correct build over it, because each
 * completed download issues a fresh install request that supersedes the last.
 * So a stale staged build forces a download on the next check regardless of the
 * automatic-download preference.
 */
function stagedBuildIsStale(
  settings: Pick<UpdateSettings, "channel" | "feature">,
): boolean {
  return (
    stagedAtMs !== undefined &&
    stagedChannel !== undefined &&
    !stagedChannelFits(stagedChannel, settings)
  );
}

/** A build staged from `staged` may stay armed for `settings`. RC also keeps a promoted Stable it resolved. */
function stagedChannelFits(
  staged: string,
  settings: Pick<UpdateSettings, "channel" | "feature">,
): boolean {
  const effective = effectiveChannel(settings);
  return staged === effective || (effective === "rc" && staged === "latest");
}

/**
 * The channel a pending settings change moves to, recorded before the change
 * queues behind an in-flight download. A download that completes for a channel
 * the user already left (switching away from RC, or Developer Mode turned off)
 * must never reach the OS installer. MacUpdater decides the Squirrel handoff by
 * reading autoInstallOnAppQuit synchronously after "update-downloaded", and the
 * Windows/Linux quit handler re-reads it, so refusing in that event is the one
 * point that disarms the build on every platform.
 */
let requestedChannelChange: { settings: Pick<UpdateSettings, "channel" | "feature"> } | undefined;

function noteRequestedChannelChange(
  settings: Pick<UpdateSettings, "channel" | "feature">,
): NonNullable<typeof requestedChannelChange> {
  const marker = {
    settings: {
      // Mirrors the persistence gate: RC without Developer Mode is saved as Stable.
      channel: settings.channel === "rc" && !developerModeRequested ? "latest" as const : settings.channel,
      feature: settings.feature,
    },
  };
  requestedChannelChange = marker;
  return marker;
}

function settleRequestedChannelChange(marker: typeof requestedChannelChange): void {
  if (requestedChannelChange === marker) requestedChannelChange = undefined;
}

/**
 * Drop our tracking of a staged build that no longer belongs to the selected
 * channel, so the sidebar stops offering to restart into it. The build itself
 * stays armed until the replacement finishes downloading; that window is why
 * the replacement download is forced rather than left to the user's preference.
 */
/**
 * True from the moment a stale staged build is dropped until a replacement is
 * staged over it.
 *
 * Windows and Linux re-read autoInstallOnAppQuit inside the quit handler
 * (BaseUpdater.addQuitHandler), so clearing it there genuinely stops the
 * install. macOS cannot: MacUpdater reads the flag once, at download time, to
 * decide whether to hand the build to Squirrel, and the ShipIt waiting on
 * process exit is not recallable.
 *
 * So on Windows and Linux this closes the gap completely, and on macOS it is a
 * no-op that costs nothing. Superseding the build with a correct one stays the
 * only lever that works on all three.
 */
let awaitingStagedReplacement = false;

function discardStagedBuild(): void {
  timedOutNativePreparation = undefined;
  stagedAppImage = undefined;
  // Nothing valid is installable until the replacement lands: the only build in
  // the cache belongs to a channel the user has left.
  awaitingStagedReplacement = true;
  nativeReadyVersion = undefined;
  stagedInCurrentProcess = false;
  forgetPersistedStagedBuild(escalationStateDir);
  offeredReleaseNotes = undefined;
  stagedReleaseNotes = undefined;
  directFeedReleaseNotes = undefined;
  stagedVersion = undefined;
  stagedInCurrentProcess = false;
  stagedChannel = undefined;
  stagedAtMs = undefined;
  stagedEscalated = false;
  stagedRequestId = undefined;
  stopEscalationTimer();
}

const MAC_STAGING_FAILURE_MESSAGE =
  "macOS couldn't prepare the update because files were missing from its temporary installation copy. Check for updates and download it again to retry. If it happens again, install the latest app manually from GitHub Releases.";

function handleMacStagingFailure(err: unknown, requestId = activeUpdaterRequestId): boolean {
  if (process.platform !== "darwin") return false;
  const message = updateErrorText(err);
  // Match the installer failure, not an unrelated ENOENT or download error.
  if (
    !/ditto:/i.test(message) ||
    !/\.ShipIt\/update[^/]*\/.*\.app\//i.test(message) ||
    !/No such file or directory/i.test(message)
  ) return false;
  console.error("macOS update staging failed:", err);
  reportUpdateFailure(err, "install", "stage");
  // AO's download event precedes native extraction. A failure can also arrive
  // before that stamp exists; neither case proves an installer is ready.
  discardStagedBuild();
  downloadStalled = false;
  applyInstallOnQuitPolicy();
  automaticCheckPreviousStatus = undefined;
  broadcast({
    state: "error",
    message: MAC_STAGING_FAILURE_MESSAGE,
    ...(requestId === undefined ? {} : { requestId }),
  });
  // Leave the verified ZIP alone. The failed copy is owned by ShipIt; repeating
  // the download handoff lets the native updater prepare it again. Deleting a
  // live cache here could race a newer download or an installer still reading it.
  return true;
}

/** A build is downloaded and waiting to install, and we know which one. */
function hasStagedBuild(): boolean {
  return stagedAtMs !== undefined && stagedVersion !== undefined;
}

/** The feed is offering a newer build than what is already staged. */
function supersedesStagedBuild(version: string | undefined): boolean {
  if (!hasStagedBuild() || version === undefined || version === stagedVersion) return false;
  return semver.valid(version) && semver.valid(stagedVersion!) ? semver.gt(version, stagedVersion!) : true;
}

type UpdateCheckOutcome = Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>;

const UPDATE_CHECK_TIMEOUT_MS = 60_000;
const PRE_RESTART_CHECK_TIMEOUT_MS = 10_000;
const UPDATE_CHECK_TIMEOUT_MESSAGE = "Update check timed out. The update service did not respond in time. Try again.";

// electron-updater owns this executor but omits it from its public declarations.
// Limit the adapter to metadata requests; downloads retain their own cancellation.
type UpdateMetadataExecutor = {
  request(options: RequestOptions, token?: CancellationToken, data?: Record<string, unknown> | null): Promise<string | null>;
};

// True from the moment the running check hits its deadline until it settles.
// electron-updater emits its own wrapped error for the cancelled request (for
// example an unreadable-feed error) before the check rejects.
let checkDeadlineHit = false;

/**
 * Manifest channel of the offer electron-updater will download. It caches the
 * provider only when a check finds an update, and a later download (manual or
 * forced) reuses it after this module restored autoUpdater.channel: RC resolving
 * to a promoted Stable is offered from "latest" while the channel reads "rc".
 */
let offeredDownloadChannel: string | undefined;
/** The channel selection the feed was last configured for; undefined until the first configuration. */
let configuredFeedSettings: Pick<UpdateSettings, "channel" | "feature"> | undefined;

/**
 * electron-updater keeps the last offer across setFeedURL, so Download could
 * still fetch an RC after the user left RC. An offer from a channel that no
 * longer fits the configured selection is withdrawn and never downloaded.
 */
function cachedOfferFitsFeed(): boolean {
  return offeredDownloadChannel === undefined || configuredFeedSettings === undefined ||
    stagedChannelFits(offeredDownloadChannel, configuredFeedSettings);
}

const LEFT_CHANNEL_OFFER_MESSAGE = "This update belongs to a channel you left. Check for updates again.";

function withdrawIncompatibleOffer(): void {
  if (cachedOfferFitsFeed() || lastStatus.state !== "available") return;
  recordUpdateDiagnostic("offer-withdrawn-left-channel", { version: lastStatus.version, channel: offeredDownloadChannel });
  broadcast(hasStagedBuild() ? stagedDownloadedStatus() : { state: "idle" });
}

async function checkForUpdatesWithDeadline(
  timeoutMs = UPDATE_CHECK_TIMEOUT_MS,
): Promise<UpdateCheckOutcome> {
  const executor = (autoUpdater as typeof autoUpdater & { httpExecutor: UpdateMetadataExecutor }).httpExecutor;
  const request = executor.request;
  const tokens = new Set<CancellationToken>();
  let manifestError: unknown;
  let timedOut = false;
  // A check that never settled must not keep suppressing later checks' failures.
  checkDeadlineHit = false;
  executor.request = async (options, parent, data) => {
    const manifestRequest = /\.yml(?:\?|$)/.test(options.path ?? "");
    if (manifestRequest && manifestError !== undefined) throw manifestError;
    const token = new CancellationToken(parent);
    tokens.add(token);
    if (timedOut) token.cancel();
    try {
      return await request.call(executor, options, token, data);
    } catch (err) {
      if (manifestRequest && !(err !== null && typeof err === "object" && "statusCode" in err && err.statusCode === 404)) {
        manifestError = err;
      }
      throw err;
    } finally {
      tokens.delete(token);
      token.dispose();
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    checkDeadlineHit = true;
    // Automatic checks suppress their own transient failures in the UI (see the
    // "error the user never asked for" note in the error handler). Surfacing the
    // timeout here would defeat that and strand a red error on the Settings panel
    // after a slow launch-time check the user never requested. The throw below
    // still routes an automatic timeout through the suppression + failing-checks
    // nudge path. Manual and return-home checks are user-initiated, so they still
    // get the error immediately at the deadline.
    if (activeUpdaterOperation !== "automatic-check" && !suppressFallbackCheckError) {
      broadcast(withActiveRequest({ state: "error", message: UPDATE_CHECK_TIMEOUT_MESSAGE }));
    }
    // Cancellation aborts the request AND rejects its promise. Do not race the
    // check: electron-updater must clear its cached promise before AO retries.
    for (const token of tokens) token.cancel();
  }, timeoutMs);
  timer.unref?.();
  try {
    const channel = autoUpdater.channel ?? undefined;
    const result = await autoUpdater.checkForUpdates();
    if (result?.isUpdateAvailable === true) offeredDownloadChannel = channel;
    return result;
  } catch (err) {
    throw timedOut ? new Error(UPDATE_CHECK_TIMEOUT_MESSAGE) : err;
  } finally {
    clearTimeout(timer);
    checkDeadlineHit = false;
    executor.request = request;
  }
}

// A check that found a build. While the disk preflight refuses staging the
// build is not downloaded, so report the reason with the version still named
// rather than hiding that something newer exists (#6607).
function broadcastAvailable(version: string | undefined): void {
  broadcastCompletedCheck(
    stagingDiskShortfall
      ? { state: "error", message: stagingDiskShortfall.error.message, version }
      : { state: "available", version },
    true,
  );
}

/**
 * Land a terminal status when a check resolved without emitting one.
 *
 * electron-updater can do exactly that: `checkForUpdates()` called while another
 * check is in flight returns the in-flight promise, and that check's events were
 * already consumed under a different operation. Nothing else ever moves the
 * status off "checking", and the Settings row keys its spinner and its disabled
 * Check button off that state, so the page wedges with no visible explanation.
 * Applied to both background and renderer-requested checks.
 */
function settleCheckStatus(result: UpdateCheckOutcome): void {
  refreshStagedReleaseNotes(result?.updateInfo?.version, result?.updateInfo?.releaseNotes);
  if (lastStatus.state !== "checking" && !(activeUpdaterOperation === "manual-download" && activeUpdaterPhase === "check" && lastStatus.state === "downloading")) return;
  const version = result?.updateInfo?.version;
  if (result?.isUpdateAvailable === true && version !== undefined) {
    broadcastAvailable(version);
    return;
  }
  broadcastCompletedCheck(
    hasStagedBuild() ? stagedDownloadedStatus() : unavailableChannelStatus(version),
    true,
  );
}

// Surface an update that GitHub-API discovery found but the electron-updater
// check could not confirm, because its manifest fetch from the release asset
// CDN stalled or timed out. Only fills a gap: it never overrides a status that
// already reflects this or a newer build, and never downgrades a staged build
// the discovered one does not supersede. Called after the automatic check so a
// user on a network that cannot reach the CDN still learns an update exists.
function broadcastDiscoveredAvailable(): void {
  const discovered = directFeedDiscoveredAvailable;
  if (discovered === undefined) return;
  refreshStagedReleaseNotes(discovered.version, discovered.notes);
  if (
    lastStatus.state === "available" ||
    lastStatus.state === "downloading" ||
    lastStatus.state === "preparing" ||
    lastStatus.state === "downloaded" ||
    (stagingDiskShortfall && lastStatus.state === "error" && lastStatus.version === discovered.version)
  ) {
    return;
  }
  if (hasStagedBuild() && !supersedesStagedBuild(discovered.version)) return;
  pendingUpdateVersion = discovered.version;
  offeredReleaseNotes = discovered.notes ?? offeredReleaseNotes;
  // Goes through broadcastAvailable so a disk refusal still names the build
  // instead of offering a Download the preflight would refuse (#6607).
  broadcastAvailable(discovered.version);
}

// stagedDownloadedStatus rebuilds the enriched downloaded status from module
// state, so transient check states can restore the row without recomputing.
function stagedDownloadedStatus(): UpdateStatus {
  return {
    state: nativePreparationBlocked || stagingDiskShortfall ? "error" : isNativeInstallReady() || !stagedInCurrentProcess ? "downloaded" : "preparing",
    ...(nativePreparationBlocked || stagingDiskShortfall
      ? { message: (nativePreparationBlocked ?? stagingDiskShortfall!.error).message }
      : {}),
    version: stagedVersion,
    stagedAt: stagedAtMs,
    escalated: stagedEscalated,
    ...(stagedRequestId === undefined ? {} : { requestId: stagedRequestId }),
  };
}

// runEscalationCheck re-reads settings and feeds, then rebroadcasts the
// downloaded status with a fresh escalated flag. The timer is keyed on a build
// being staged (stagedAtMs set), NOT on lastStatus: a manual re-check flips
// lastStatus through checking/available while the build stays staged, and that
// must not kill the loop. Never broadcasts an error state: every failure
// degrades to escalated staying put.
async function runEscalationCheck(): Promise<void> {
  if (stagedAtMs === undefined) {
    stopEscalationTimer();
    return;
  }
  if (escalationStateDir === undefined || localOnly) return;
  // A newer build is being pulled; let its progress own the status stream.
  if (manualDownloadPending || lastStatus.state === "downloading" || lastStatus.state === "preparing" || nativePreparationBlocked || stagingDiskShortfall) return;
  const evaluatedVersion = stagedVersion;
  const evaluatedAt = stagedAtMs;
  try {
    const settings = await readUpdateSettings(escalationStateDir);
    let important = false;
    let latestStableVersion: string | undefined;
    const coords = await readAppUpdateYml();
    if (coords && settings.channel === "nightly") {
      // stagedVersion is only needed by the important-flag fetch; the
      // latest-channel 48h rule (and the behind-stable check) work without it.
      [latestStableVersion, important] = await Promise.all([
        fetchLatestStableVersion(coords.owner, coords.repo),
        stagedVersion !== undefined
          ? fetchNightlyImportant(coords.owner, coords.repo, stagedVersion)
          : Promise.resolve(false),
      ]);
    }
    if (manualDownloadPending || ["downloading", "preparing"].includes(lastStatus.state) || stagedVersion !== evaluatedVersion || stagedAtMs !== evaluatedAt) return;
    stagedEscalated = evaluateEscalation({
      channel: settings.channel,
      stagedAt: stagedAtMs,
      now: Date.now(),
      important,
      runningVersion: app.getVersion(),
      latestStableVersion,
    });
    broadcast(lastStatus.state === "error" ? lastStatus : stagedDownloadedStatus());
  } catch (err) {
    console.debug("escalation check skipped:", err);
  }
}

function stopEscalationTimer(): void {
  if (escalationTimer !== undefined) {
    clearInterval(escalationTimer);
    escalationTimer = undefined;
  }
}

function restoreAutomaticCheckPreviousStatus(): void {
  if (automaticCheckPreviousStatus === undefined) return;
  const { status, independentRevision } = automaticCheckPreviousStatus;
  automaticCheckPreviousStatus = undefined;
  if (independentStatusRevision !== independentRevision) return;
  broadcast(status);
}

async function runSerializedUpdaterOperation(
  operation: UpdaterOperation,
  runOperation: () => Promise<void>,
  requestId?: string,
): Promise<void> {
  recordUpdateDiagnostic("operation-requested", { requestedOperation: operation, requestedRequestId: requestId });
  const run = async () => {
    if (appImageInstall) {
      if (operation === "automatic-check") return;
      throw new AoError("UPDATE_NOT_READY", appImageMessage("shell.restarting"));
    }
    const image = appImagePath();
    if (image && stagedAppImage && operation !== "manual-install" && operation !== "settings-write" &&
        appImageInstallerIdentity(image) !== stagedAppImage) {
      discardStagedBuild();
      autoUpdater.autoInstallOnAppQuit = false;
      appImageCacheReset = clearPendingUpdateCache();
    }
    if (appImageCacheReset) {
      await appImageCacheReset;
      appImageCacheReset = undefined;
    }
    if (nativePreparationBlocked) {
      recordUpdateDiagnostic("operation-blocked", { requestedOperation: operation }, nativePreparationBlocked);
      throw nativePreparationBlocked;
    }
    if (operation !== "settings-write") reprobeStagingDisk();
    // A completed proxy transfer is not completed native staging. Holding this
    // gate prevents a late native event for A being attributed to a newer B.
    if (nativePreparation) await nativePreparation.promise;
    activeUpdaterOperation = operation;
    activeUpdaterRequestId = requestId;
    activeUpdaterPhase = operation === "manual-download" ? "download" : "check";
    pendingUpdateVersion = operation === "manual-download" ? offeredUpdateVersion : undefined;
    recordUpdateDiagnostic("operation-started");
    if (operation === "automatic-check") {
      automaticCheckNetFailureCounted = false;
      automaticCheckFailureCounted = false;
    }
    const nativeFailure = new Promise<never>((_resolve, reject) => { rejectNativeOperation = reject; });
    try {
      await Promise.race([runOperation(), nativeFailure]);
      if (nativePreparation) await nativePreparation.promise;
      if (nativePreparationBlocked) throw nativePreparationBlocked;
    } catch (err) {
      recordUpdateDiagnostic("operation-failed", {}, err);
      // Recover before releasing the queue. An outer caller catch can run after
      // the next download starts and would discard that replacement's stamp.
      if ((operation === "automatic-check" || operation === "manual-check" ||
        operation === "manual-download" || operation === "return-home") &&
        handleMacStagingFailure(err, requestId)) return;
      throw err;
    } finally {
      recordUpdateDiagnostic("operation-finished");
      suppressFallbackCheckError = undefined;
      rejectNativeOperation = undefined;
      activeUpdaterOperation = undefined;
      activeUpdaterRequestId = undefined;
      if (operation === "automatic-check")
        automaticCheckPreviousStatus = undefined;
    }
  };
  const queued = updaterOperationQueue.then(run, run);
  updaterOperationQueue = queued.catch(() => undefined);
  await queued;
}

// Feature-pin retirement polling: while a build is pinned to a pr<N> channel,
// re-check every 30 minutes whether that PR has since been retired, so a
// long-running session notices a merge/close without waiting for a relaunch.
let retirementPollTimer: ReturnType<typeof setInterval> | undefined;
let retirementPollInFlight = false;

// startRetirementPollTimer is idempotent (guards against stacking multiple
// intervals across repeated startAutoUpdates calls) and runs independently of
// the auto-update opt-in, since a disabled user can still be pinned.
// ponytail: fixed 30-min cadence, not an aggressive poll; runRetirementPoll
// returns immediately whenever there's no pin, so idle cost is one settings read.
function startRetirementPollTimer(stateDir: string): void {
  if (retirementPollTimer !== undefined) return;
  retirementPollTimer = setInterval(
    () => void requestRetirementPoll(stateDir),
    30 * 60 * 1000,
  );
  retirementPollTimer.unref?.();
}

async function requestRetirementPoll(stateDir: string): Promise<void> {
  if (retirementPollInFlight) return;
  retirementPollInFlight = true;
  try {
    await runRetirementPoll(stateDir);
  } finally {
    retirementPollInFlight = false;
  }
}

async function runRetirementPoll(stateDir: string): Promise<void> {
  try {
    await runSerializedUpdaterOperation("settings-write", async () => {
      const before = await readUpdateSettings(stateDir);
      if (before.feature === null || before.feature === undefined) return;
      const settings = await reconcileAndPersist(stateDir, before);
      if (settings.feature === null || settings.feature === undefined) {
        // Pin was cleared: drop the now-dead pr<N> channel right away instead of
        // waiting for the next manual or launch-time check to notice.
        applyUpdaterPolicy(settings);
        configureFeed(settings);
      }
    });
  } catch (err) {
    // Background poll: never throw, just skip this round.
    console.debug("retirement poll skipped:", err);
  }
}

// isNetError checks whether the error is a Chromium network-stack failure
// (net::ERR_*). When the network stack wedges, every updater request fails
// this way until the app restarts (#3526).
function isNetError(err: unknown): boolean {
  return isNetErrorMessage(updateErrorText(err));
}

// recordAutomaticNetFailure counts one net-level automatic-check failure,
// guarding against the same check surfacing as both an "error" event and a
// checkForUpdates() rejection. The flag is re-armed per operation in
// runSerializedUpdaterOperation.
function recordAutomaticNetFailure(): void {
  if (automaticCheckNetFailureCounted) return;
  automaticCheckNetFailureCounted = true;
  consecutiveAutomaticNetFailures += 1;
}

// recordAutomaticCheckFailure tallies one automatic-check failure against the
// consecutive net:: streak. A net error extends it; any other failure (HTTP
// status, manifest 404, signature error, …) proves the network stack reached a
// server and so breaks the streak — otherwise a single interleaving non-net
// error would let a stale streak still trip the nudge (#3526).
function recordAutomaticCheckFailure(err: unknown): void {
  lastCheckError = describeUpdateFailure(err, "check");
  if (isNetError(err)) recordAutomaticNetFailure();
  else consecutiveAutomaticNetFailures = 0;
  // Guarded like the net streak: one check can surface as both an "error" event
  // and a checkForUpdates() rejection, and that is one failure, not two.
  if (!automaticCheckFailureCounted) {
    automaticCheckFailureCounted = true;
    consecutiveAutomaticCheckFailures += 1;
  }
}

/** True once automatic checks have failed enough times to be worth surfacing. */
function automaticChecksAreFailing(): boolean {
  return consecutiveAutomaticCheckFailures >= FAILING_CHECK_THRESHOLD;
}

// publishFailingChecks re-sends the current status once the streak crosses the
// threshold. The suppressed automatic failure deliberately leaves the state
// alone — an error the user never asked for must not replace a truthful idle or
// not-available — but the flag itself is news, and restoring produces no
// broadcast at all when there was no prior status to restore. Without this the
// renderer only learns on its next mount, which is why a stranded install looks
// identical to a healthy one. Sent once per streak, not once per failure.
function publishFailingChecks(): void {
  if (!automaticChecksAreFailing() || failingChecksPublished) return;
  failingChecksPublished = true;
  clearUnrecoverableRememberedBuild();
  broadcast(lastStatus);
}

// A build remembered from staged-update.json but never re-established in the
// current process leaves the sidebar showing "Restart to update" for a build
// that may not be installable: on macOS the native updater has no handoff, and
// on Windows/Linux the cached installer exe may be missing or stale. If
// automatic checks keep failing (network down, rate limited, feed 404), the
// self-healing re-download never happens and the button is a permanent no-op.
// Clear the stale metadata so the UI stops advertising an uninstallable build.
function clearUnrecoverableRememberedBuild(): void {
  if (stagedInCurrentProcess) return;
  if (!hasStagedBuild()) return;
  console.warn(
    "clearing remembered staged build %s: automatic checks have failed %d times without re-establishing native readiness",
    stagedVersion,
    consecutiveAutomaticCheckFailures,
  );
  forgetPersistedStagedBuild(escalationStateDir);
  stagedVersion = undefined;
  stagedAtMs = undefined;
  stagedChannel = undefined;
  stagedReleaseNotes = undefined;
  stagedEscalated = false;
  stagedRequestId = undefined;
  const { staged: _staged, ...status } = lastStatus;
  lastStatus = status;
  stopEscalationTimer();
}

// The operation a failure belongs to, as the person sees it. A restart that has
// to fetch its build again fails mid-check or mid-download, but the person asked
// to install, and the restart dialog says the install failed, so Settings says
// the same. Likewise a failed return-home check is a failed return.
// Network loss, server outages, rate limits and a missing release are the
// update server's or the connection's state, not AO faults; they stay out of
// Sentry. Everything else (bad signature, unreadable feed, staging and install
// failures, unrecognized errors) is reported under a fixed phase and kind.
const UNREPORTED_UPDATE_KINDS = new Set(["timeout", "unreachable", "rate-limited", "not-found", "unavailable"]);

// A check that hit AO's deadline is a timeout: whatever electron-updater emits
// for the cancelled request while it settles, and the deadline error rethrown after.
// Only check-phase reports are scoped: install and staging failures (native macOS
// errors arrive outside the update queue) still report while a check settles.
function isUpdateCheckDeadline(err: unknown, phase: UpdateErrorPhase): boolean {
  if (checkDeadlineHit && (phase === "check" || phase === "return")) return true;
  return err instanceof Error && err.message === UPDATE_CHECK_TIMEOUT_MESSAGE;
}

export function reportUpdateFailure(err: unknown, phase: UpdateErrorPhase, reason?: MainErrorReason): void {
  if (isUpdateCheckDeadline(err, phase)) return;
  const info = describeUpdateFailure(err, phase).info;
  const kind = info?.kind;
  if (kind && UNREPORTED_UPDATE_KINDS.has(kind)) return;
  // An HTTP failure keeps its status (a 401, 403 or 400 each means something
  // different), and an error with no recognized kind says so: without either,
  // the check failures in Sentry were identical and could not be told apart.
  const detail = info?.kind === "http-error" && info.httpStatus !== undefined ? `code:${info.httpStatus}:http_error` : `kind:${kind ?? "other"}`;
  captureMainError({ category: "update", reason: reason ?? phase, error: err, detail });
}

function failedUpdatePhase(): UpdateErrorPhase {
  if (activeUpdaterOperation === "manual-install") return "install";
  if (activeUpdaterOperation === "return-home" && activeUpdaterPhase === "check") return "return";
  return activeUpdaterPhase;
}

// An error status's text: the English sentence and, when the failure was
// rewritten, what it says, so the renderer can show it localized (#5755).
function failureFields(failure: UpdateFailure): Pick<UpdateStatus, "message" | "errorInfo"> {
  return failure.info ? { message: failure.message, errorInfo: failure.info } : { message: failure.message };
}

function updateErrorFields(err: unknown, phase: UpdateErrorPhase): Pick<UpdateStatus, "message" | "errorInfo"> {
  return failureFields(describeUpdateFailure(err, phase));
}

function checkErrorFields(): Pick<UpdateStatus, "checkError" | "checkErrorInfo"> {
  if (!lastCheckError) return {};
  return lastCheckError.info
    ? { checkError: lastCheckError.message, checkErrorInfo: lastCheckError.info }
    : { checkError: lastCheckError.message };
}

// The restart dialog renders a rejected install's message, so it gets the
// rewritten line too, never electron-updater's dump (#5755).
function userFacingInstallError(err: unknown): unknown {
  const message = userFacingUpdateError(err, "install");
  return err instanceof Error && err.message === message ? err : new Error(message);
}

// A staged build that the native installer refused to install, as opposed to
// anything that goes wrong while checking for or downloading one.
//
// Matching on message text is regrettable but forced: electron-updater collapses
// check failures, download failures and native install failures onto ONE untyped
// "error" event carrying a plain Error, and MacUpdater re-emits the native
// failure verbatim (`this.nativeUpdater.on("error", it => this.emit("error", it))`)
// with no code, domain or phase attached. Listening to the native updater
// directly would be structural, but it does not help: MacUpdater registers its
// own native listener in its constructor at import time and `emit` is
// synchronous, so the handler below has already run to completion before any
// listener we add later is called. Same reason isManifest404Error and
// isNetErrorMessage read the text.
//
// So the strings are pinned to the two literals Squirrel actually emits, read
// off the exact commit Electron bundles (SQRLCodeSignature.m @0e5d146):
//
//   :134  "Code signature at URL %@ did not pass validation"   -> DidNotPass
//   :116  "Failed to get static code for bundle %@"            -> CouldNotCreateStaticCode
//
// Both are SQRLCodeSignatureErrorDomain and both mean "the staged copy is not
// installable", so both take the same remedy. Everything after the colon in the
// first one is the Security-framework detail (`code object is not signed at
// all`, `code failed to satisfy specified code requirement(s)`, …) and varies
// with the damage, so it is deliberately not matched.
//
// Guardrails, because this is still a text match: it is gated on
// hasStagedBuild(), so nothing that fails while merely checking or downloading
// can reach it; a false positive costs one re-download; a false negative is the
// status quo this fixes.
const STAGED_INSTALL_REJECTION_PATTERN =
  /did not pass validation|failed to get static code for bundle/i;

/**
 * A redundant native staging request that Squirrel refused — not a failure.
 *
 * SQRLUpdater.checkForUpdatesCommand is a RACCommand built with
 * `initWithEnabled:` and never sets `allowsConcurrentExecution`, which defaults
 * to NO. RACCommand computes `moreExecutionsAllowed` as
 * `allowsConcurrentExecution ? YES : !executing`, so calling `-execute:` while a
 * staging run is in flight does not queue: it returns `[RACSignal error:]` with
 * domain RACCommandErrorDomain and code RACCommandErrorNotEnabled (1), carrying
 * the message "The command is disabled and cannot be executed".
 *
 * MacUpdater asks the native updater to fetch on every completed download, so a
 * download finishing while the previous build is still being staged produces
 * exactly this. It arrives twice — re-emitted onto electron-updater's own error
 * event, and as a rejection of the download promise (MacUpdater registers
 * `nativeUpdater.once("error", reject)` before kicking the native check off).
 * Untreated, that raw string reached the user as an update failure.
 *
 * Matched STRUCTURALLY, unlike the install-rejection pattern below: Electron's
 * three-argument AutoUpdater::OnError sets `code` and `domain` on the JS Error
 * (electron_api_auto_updater.cc), so there is no need to match on text here.
 * Verified against Electron 33.4.11, which pins Squirrel.Mac 0e5d146 and
 * ReactiveObjC 74ab5ba.
 *
 * The redundant handoff itself is a symptom of nothing owning an attempt through
 * native staging; this only stops it being reported as a failure.
 */
function isNativeStagingBusyError(err: unknown): boolean {
  const e = err as { code?: unknown; domain?: unknown };
  return e?.domain === "RACCommandErrorDomain" && e?.code === 1;
}

/**
 * Leave the UI on a truthful terminal status after something that was not a
 * failure. A manual path broadcasts "checking" before it starts, so simply
 * swallowing the error would wedge the Settings spinner.
 */
function settleWithoutFailure(): void {
  broadcastCompletedCheck(
    hasStagedBuild() ? stagedDownloadedStatus() : { state: "not-available" },
  );
}

function isStagedInstallRejection(err: unknown): boolean {
  return STAGED_INSTALL_REJECTION_PATTERN.test(updateErrorText(err));
}

/**
 * Consecutive verification failures for one staged version.
 *
 * Keyed by version because the question is "has THIS build failed before", not
 * "how many failures have we seen". A different build resets the count.
 */
let installRejections: { version: string | undefined; count: number } | undefined;

/**
 * The rejection already handled and reported, so the SAME native failure
 * arriving a second time cannot be re-processed.
 *
 * MacUpdater re-emits every native Squirrel error onto electron-updater's own
 * "error" event synchronously, and the operation promise can reject with that
 * same error, so one verification failure can be delivered more than once.
 * Handling it disarms the staged build, which makes hasStagedBuild() false — so
 * without this record the second delivery misses the branch below, falls through
 * to generic handling, and replaces the actionable message with the raw Squirrel
 * signature dump (or, on the automatic path, restores the pre-check status and
 * shows nothing at all).
 *
 * Cleared when a build stages again, so a genuinely new rejection is handled in
 * full rather than swallowed.
 */
let handledInstallRejection: { version: string | undefined } | undefined;

/**
 * How many times one build may fail verification before AO stops re-preparing
 * it on every check.
 *
 * Two: the first failure buys a re-preparation from the archive already in the
 * cache, the second discards that archive. A third automatic attempt would just
 * re-download the same bytes on every check forever, which is the loop this
 * bound exists to stop.
 */
const MAX_AUTOMATIC_INSTALL_ATTEMPTS = 2;

/**
 * True once a build has used up its automatic recovery attempts.
 *
 * Checked before an automatic check arms auto-download, which is the only place
 * the loop can be broken: the download is started by checkForUpdates() itself,
 * before the offered version is known, so this cannot discriminate by version at
 * that point. It is deliberately cleared as soon as the feed offers something
 * else, or the user asks explicitly — see forgetInstallRejections.
 */
function automaticRecoveryExhausted(): boolean {
  return (
    installRejections !== undefined &&
    installRejections.count >= MAX_AUTOMATIC_INSTALL_ATTEMPTS
  );
}

/**
 * Reset the budget.
 *
 * Called when the feed offers a different build (a new target gets its own
 * attempts) and on an explicit manual check or download (the user asking again
 * is the "explicit retry" route the exhausted message points at).
 */
function forgetInstallRejections(): void {
  installRejections = undefined;
}

/** Count this rejection and report how many times this build has now failed. */
function recordInstallRejection(version: string | undefined): number {
  installRejections =
    installRejections !== undefined && installRejections.version === version
      ? { version, count: installRejections.count + 1 }
      : { version, count: 1 };
  return installRejections.count;
}

/**
 * Drop electron-updater's cached pending download.
 *
 * Verified against the published electron-updater@6.8.9 tarball:
 * DownloadedUpdateHelper.validateDownloadedPath short-circuits on existence
 * alone once a build has been downloaded by the running instance ("check here
 * only existence, not checksum"), and nothing in electron-updater clears that
 * cache when the native install fails. So without this, every later check hands
 * ShipIt the exact same staged bytes and fails identically until the app is
 * restarted.
 *
 * downloadedUpdateHelper is `protected` on AppUpdater, so it is reached through
 * a narrowed cast rather than `any`: the cast names the one member being
 * borrowed, and the optional calls make this a no-op instead of a crash if a
 * later electron-updater renames or removes it.
 */
async function clearPendingUpdateCache(): Promise<void> {
  const helper = (
    autoUpdater as unknown as {
      downloadedUpdateHelper?: { clear?: () => Promise<void> } | null;
    }
  ).downloadedUpdateHelper;
  try {
    await helper?.clear?.();
  } catch (err) {
    console.error("could not clear the cached update download:", err);
  }
}

// AO_E2E_UPDATE_SENTINEL is the absolute path the end-to-end mac update test
// (scripts/e2e-mac-update.mjs) asks the app to write once an update is actually
// STAGED on disk and ready for the ShipIt swap. Unset in every real build, so
// this is a complete no-op for users.
//
// Do not delete this while tidying: scripts/e2e-mac-update.mjs refuses to run
// against a bundle whose app.asar does not contain this exact string, so
// dropping it silently disables the whole macOS update-hop e2e job rather than
// failing it. That is what happened between #3012 and #4254, and
// e2e-mac-update.test.mjs now asserts the coupling to keep it from recurring.
export const E2E_UPDATE_SENTINEL_ENV = "AO_E2E_UPDATE_SENTINEL";

// installE2EUpdateSentinel hangs the sentinel off the NATIVE macOS updater
// (require("electron").autoUpdater, i.e. Squirrel.Mac), NOT electron-updater's
// own "update-downloaded".
//
// That distinction is load-bearing and was verified against the published
// electron-updater@6.8.9 tarball. In MacUpdater.updateDownloaded(),
// dispatchUpdateDownloaded(event) fires FIRST and only then does
// `if (this.autoInstallOnAppQuit) { this.nativeUpdater.checkForUpdates() }`
// kick Squirrel into fetching from the local proxy server. So electron-updater
// announces "downloaded" BEFORE Squirrel has fetched or staged anything: a
// harness that quits on that signal stages nothing, installs nothing, and
// reports a false failure or flaps. The native event is the one MacUpdater
// itself listens to in order to set squirrelDownloadedUpdate = true, and it is
// the only signal that means "staged, will swap on quit". See #3288.
//
// macOS only in practice: NsisUpdater and AppImageUpdater never drive the
// native updater, so this listener simply never fires off darwin.
function installE2EUpdateSentinel(): void {
  const sentinelPath = process.env[E2E_UPDATE_SENTINEL_ENV];
  if (!sentinelPath) return;
  nativeAutoUpdater.on("update-downloaded", (_event, _notes, releaseName) => {
    try {
      // Written synchronously: the harness quits the app right after seeing
      // this file, so an async write could lose the race with termination.
      writeFileSync(
        sentinelPath,
        `${JSON.stringify({ stagedAt: Date.now(), releaseName: releaseName ?? null })}\n`,
      );
      console.info(`[e2e] native updater staged ${releaseName ?? "an update"}; wrote ${sentinelPath}`);
    } catch (err) {
      console.error("[e2e] failed to write update sentinel:", err);
    }
  });
}

// wireUpdaterEvents registers electron-updater listeners once and forwards each
// to the renderer as an UpdateStatus. Idempotent: safe to call on every entry
// point (launch auto-check and manual check).
function wireUpdaterEvents(): void {
  wireUpdaterLogger();
  if (eventsWired) return;
  eventsWired = true;
  if (appImagePath() !== undefined) {
    app.once("quit", () => {
      const image = appImagePath();
      if (!image || getAppImageInstallBlocker(image) || !stagedAppImage || appImageInstallerIdentity(image) !== stagedAppImage) autoUpdater.autoInstallOnAppQuit = false;
    });
  }
  if (process.platform === "darwin") {
    powerMonitor.on("suspend", () => {
      if (preparationSuspendedAt === undefined) preparationSuspendedAt = Date.now();
    });
    powerMonitor.on("resume", () => {
      if (preparationSuspendedAt === undefined) return;
      const suspendedMs = Math.max(0, Date.now() - preparationSuspendedAt);
      preparationSuspendedMs += suspendedMs;
      preparationSuspendedAt = undefined;
      nativePreparation?.resume();
      recordUpdateDiagnostic("native-preparation-resumed", { suspendedMs });
    });
    nativeAutoUpdater.on("update-downloaded", (_event, _notes, releaseName) => {
      const timedOut = timedOutNativePreparation;
      const recoverable = timedOut !== undefined &&
        nativePreparation === undefined && nativePreparationBlocked === timedOut.error &&
        stagedVersion === timedOut.version && stagedChannel === autoUpdater.channel &&
        !awaitingStagedReplacement && (!releaseName || releaseName === timedOut.version);
      recordUpdateDiagnostic("native-update-downloaded", {
        releaseName, accepted: recoverable || (!!nativePreparation && (!releaseName || releaseName === nativePreparation.version)),
        hasPendingPreparation: nativePreparation !== undefined,
      });
      if (recoverable) {
        nativePreparationBlocked = undefined;
        timedOutNativePreparation = undefined;
        nativePreparationError = undefined;
        nativeReadyVersion = timedOut.version;
        stagedInCurrentProcess = true;
        applyInstallOnQuitPolicy();
        recordUpdateDiagnostic("native-preparation-recovered", { version: timedOut.version });
        broadcast(stagedDownloadedStatus());
        return;
      }
      if (!nativePreparation || (releaseName && releaseName !== nativePreparation.version)) return;
      nativePreparation.finish();
      broadcast(lastStatus.state === "downloading" ? lastStatus : stagedDownloadedStatus());
    });
    nativeAutoUpdater.on("error", (error) => {
      timedOutNativePreparation = undefined;
      recordUpdateDiagnostic("native-error", { userMessage: shortStagingMessage(error) }, error);
      // Log the full detail; surface only a short line.
      console.error("native macOS updater error during staging:", error);
      reportUpdateFailure(error, "install", "stage");
      const short = new Error(shortStagingMessage(error));
      nativePreparation?.finish(short);
      nativeReadyVersion = undefined;
      nativePreparationError = short;
      // Preparation may already be ready while install awaits the helper or
      // relaunch marker. Reject that request too, so late waits cannot quit AO.
      if (activeUpdaterOperation === "manual-install") rejectNativeOperation?.(short);
      if (updateRestartRequested) {
        updateRestartRequested = false;
        macRestartPreparation = undefined;
        stagedInCurrentProcess = false;
        // shortStagingMessage passes an unrecognized failure through verbatim;
        // the person asked to install, so they get the install sentence (#5755).
        const failure = describeUpdateFailure(short, "install");
        void macRestartProgress?.fail(failure.message).catch(() => undefined);
        broadcast({ state: "error", ...failureFields(failure) });
        // Squirrel can close the windows, then fail to persist its relaunch
        // request. Restore AO in that still-running process instead of leaving
        // the user with no app window and no possible automatic restart.
        restartFailureHandler?.();
      }
    });
  }
  // Registered last so a native update-downloaded reaches the sentinel handler
  // through the test harness's single-handler map lookup.
  installE2EUpdateSentinel();
  // With a build staged, "checking" briefly hides the sidebar restart row; that
  // is acceptable and self-healing: the available / not-available handlers below
  // restore the enriched downloaded status right after.
  autoUpdater.on("checking-for-update", () => {
    if (
      activeUpdaterOperation === "automatic-check" &&
      automaticCheckPreviousStatus === undefined
    ) {
      const status = lastStatus;
      broadcastUpdaterStatus({ state: "checking" });
      automaticCheckPreviousStatus = {
        status,
        independentRevision: independentStatusRevision,
      };
      return;
    }
    broadcastUpdaterStatus({ state: "checking" });
  });
  autoUpdater.on("update-available", (info) => {
    offeredMacFiles = Array.isArray(info?.files) ? info.files : [];
    offeredUpdateVersion = info?.version;
    selectMacTargetBytes(process.arch === "arm64");
    transferObservation = {
      eligible: differentialEligible,
      attemptedDifferential: false,
      fallback: false,
      transferred: undefined,
    };
    // A successful check proves the network stack is healthy.
    consecutiveAutomaticNetFailures = 0;
    consecutiveAutomaticCheckFailures = 0;
    failingChecksPublished = false;
    // A manual re-check reports the already-staged build as merely "available"
    // (autoDownload is off on that path). It is still in cache and installs on
    // quit, so keep the richer downloaded status instead of hiding the row.
    refreshStagedReleaseNotes(info?.version, info?.releaseNotes);
    if (
      stagedAtMs !== undefined &&
      (info?.version === stagedVersion ||
        (hasStagedBuild() && !supersedesStagedBuild(info?.version)))
    ) {
      // electron-updater emits update-available synchronously before reading autoDownload (AppUpdater.doCheckForUpdates).
      if (hasStagedBuild() && info?.version !== stagedVersion) autoUpdater.autoDownload = false;
      // The feed answered, so the check succeeded even if staging is refused.
      broadcastCompletedCheck(stagedDownloadedStatus(), true);
      return;
    }
    // A different build is a different target, so it starts with a full budget
    // even if the previous one exhausted its own.
    if (
      installRejections !== undefined &&
      info?.version !== installRejections.version
    ) {
      forgetInstallRejections();
    }
    pendingUpdateVersion = info?.version;
    emitUpdateOutcome({ event: "ao.renderer.update_check_succeeded", phase: "check", trigger: activeUpdateTrigger() });
    offeredReleaseNotes = normalizeReleaseNotes(info?.releaseNotes) ?? directFeedReleaseNotes;
    broadcastAvailable(info?.version);
    if (autoUpdater.autoDownload) {
      activeUpdaterPhase = "download";
      broadcastUpdaterStatus({ state: "downloading", version: info?.version });
      armDownloadStallWatchdog();
    }
  });
  autoUpdater.on("update-cancelled", () => {
    clearDownloadStallWatchdog();
  });
  autoUpdater.on("update-not-available", (info) => {
    emitUpdateOutcome({ event: "ao.renderer.update_check_succeeded", phase: "check", trigger: activeUpdateTrigger() });
    // A successful check proves the network stack is healthy.
    consecutiveAutomaticNetFailures = 0;
    consecutiveAutomaticCheckFailures = 0;
    failingChecksPublished = false;
    broadcastCompletedCheck(unavailableChannelStatus(info?.version));
    // The staged build outlives a "nothing newer" answer (e.g. after a channel
    // switch); follow up so the restart row returns.
    if (stagedAtMs !== undefined)
      broadcastUpdaterStatus(stagedDownloadedStatus());
  });
  autoUpdater.on("download-progress", (p) => {
    // Any progress proves the network stack is healthy and the check
    // succeeded, so a later error is a download failure even when the
    // operation began life as a check.
    consecutiveAutomaticNetFailures = 0;
    consecutiveAutomaticCheckFailures = 0;
    failingChecksPublished = false;
    activeUpdaterPhase = "download";
    const transferred = Number.isFinite(p?.transferred) && p.transferred >= 0 ? p.transferred : undefined;
    const total = Number.isFinite(p?.total) && p.total >= 0 ? p.total : undefined;
    const bytesPerSecond = Number.isFinite(p?.bytesPerSecond) && p.bytesPerSecond >= 0 ? p.bytesPerSecond : undefined;
    transferObservation.transferred = transferred;
    if (p?.transferred === undefined || p.transferred !== lastStatus.transferred) armDownloadStallWatchdog();
    return broadcastUpdaterStatus({
      state: p?.percent >= 100 ? "preparing" : "downloading",
      version: pendingUpdateVersion,
      percent: Math.max(0, Math.min(100, Math.floor(p?.percent ?? 0))),
      ...(transferred === undefined ? {} : { transferred }),
      ...(total === undefined ? {} : { total }),
      ...(bytesPerSecond === undefined ? {} : { bytesPerSecond }),
    });
  });
  autoUpdater.on("update-downloaded", (info) => {
    recordUpdateDiagnostic("archive-downloaded", { targetVersion: info?.version });
    clearDownloadStallWatchdog();
    downloadStalled = false;
    const downloadedChannel = offeredDownloadChannel ?? autoUpdater.channel ?? undefined;
    // A pending switch decides first; otherwise the selection the feed is configured for.
    const selection = requestedChannelChange?.settings ?? configuredFeedSettings;
    if (selection && downloadedChannel !== undefined &&
        !stagedChannelFits(downloadedChannel, selection)) {
      // Left this channel while it downloaded. Nothing valid is installable
      // until the selected channel stages a replacement, so install-on-quit
      // stays off and the macOS Squirrel handoff right after this event is skipped.
      recordUpdateDiagnostic("download-refused-left-channel", { targetVersion: info?.version, channel: downloadedChannel });
      discardStagedBuild();
      applyInstallOnQuitPolicy();
      broadcast(withActiveRequest({ state: "idle" }));
      return;
    }
    emitUpdateOutcome({
      event: "ao.updates.downloaded",
      phase: "download",
      trigger: activeUpdateTrigger(),
      ...(info?.version ? { to_version: info.version } : {}),
    });
    // Re-staging the SAME build must not restart the staged clock. electron-updater
    // re-runs its download task whenever a check finds a version it has already
    // cached, so this event repeats on every automatic check until the user quits.
    // Resetting stagedAtMs there would mean the latest-channel 48h escalation rule
    // could never fire, because the clock is only ever minutes old.
    const restaged = stagedAtMs !== undefined && info?.version === stagedVersion;
    const previousStagedReleaseNotes = stagedReleaseNotes;
    const image = appImagePath();
    if (image) stagedAppImage = appImageInstallerIdentity(image);
    stagedVersion = info?.version;
    stagedInCurrentProcess = true;
    if (process.platform === "darwin" && stagedVersion) {
      // electron-updater carries the artifact sizes in the manifest; the mac
      // build is a single zip, so the largest entry is the archive we staged.
      const archiveBytes = info?.files?.reduce(
        (max, file) => Math.max(max, file?.size ?? 0),
        0,
      );
      beginNativePreparation(stagedVersion, archiveBytes || undefined);
    }
    stagedChannel = downloadedChannel;
    stagedReleaseNotes =
      normalizeReleaseNotes(info?.releaseNotes) ??
      (info?.version === offeredUpdateVersion ? offeredReleaseNotes : undefined) ??
      (info?.version === directFeedDiscoveredAvailable?.version ? directFeedReleaseNotes : undefined) ??
      (restaged ? previousStagedReleaseNotes : undefined);
    if (!restaged) {
      stagedAtMs = Date.now();
      stagedEscalated = false;
    }
    stagedRequestId = activeUpdaterRequestId;
    // A build is staged again, so install-on-quit has something correct to run,
    // and a later rejection is a NEW one rather than a repeat delivery.
    handledInstallRejection = undefined;
    awaitingStagedReplacement = false;
    applyInstallOnQuitPolicy();
    persistStagedBuild(escalationStateDir);
    automaticCheckPreviousStatus = undefined;
    // A completed automatic download advances the independent baseline; a
    // renderer-requested download additionally carries its request ownership.
    broadcast(withActiveRequest(stagedDownloadedStatus()));
    // Evaluate now (nightly can escalate immediately), then every 30 minutes
    // while the update sits uninstalled. unref so the timer never holds the
    // process open on quit.
    void runEscalationCheck();
    // Re-arming on a re-stage would push the next evaluation out by another 30
    // minutes every time a background check re-stages the same build, so the
    // loop would never get a turn. Leave the running timer alone in that case.
    if (!restaged || escalationTimer === undefined) {
      stopEscalationTimer();
      escalationTimer = setInterval(
        () => void runEscalationCheck(),
        30 * 60 * 1000,
      );
      escalationTimer.unref?.();
    }
  });
  autoUpdater.on("error", (err) => {
    if (process.platform !== "darwin" && updateRestartRequested && (!appImageInstall || appImageInstall.phase === "installing")) {
      clearUpdateRestartRequest("failed");
      restartFailureHandler?.();
    }
    recordUpdateDiagnostic("electron-updater-error", {}, err);
    clearDownloadStallWatchdog();
    if (handleMacStagingFailure(err)) {
      emitUpdateFailure(err);
      return;
    }
    if (downloadStalled) {
      // Our own cancellation surfacing as an error. The stall status is already
      // published and is more useful than "cancelled"; replacing it would lose
      // the retry wording.
      downloadStalled = false;
      console.info("update download cancelled after stalling:", err);
      return;
    }
    if (isNativeStagingBusyError(err)) {
      // Squirrel is already staging a build; this request was refused, nothing
      // failed. Reporting it would replace a true status with a native string
      // the user cannot act on.
      console.info("native staging already in progress; request refused:", err);
      return;
    }
    if (suppressFallbackCheckError && activeUpdaterPhase === "check") {
      // Pre-restart freshness check failed while a valid build for the current
      // channel is already staged in-process; keep telemetry, suppress UI error.
      emitUpdateFailure(err);
      suppressFallbackCheckError.emitted = true;
      console.warn("pre-restart update check failed; falling back to staged build:", err);
      return;
    }
    // Never crash on update failure (offline, unsigned macOS, etc.).
    // A one-off automatic failure restores the previous status so the UI does
    // not flash an error the user never asked for. That suppression is a UI
    // decision and must not suppress the telemetry: automatic checks are the
    // main way an install goes silently stale.
    emitUpdateFailure(err);
    // The native installer rejected the build already sitting in the cache
    // (#4254). This is the one failure class that cannot be left to the
    // automatic path's suppress-and-retry, because retrying it is exactly what
    // does not work: electron-updater re-serves the same cached bytes to
    // Squirrel on every subsequent check for the lifetime of this process,
    // rather than a fresh download — while the UI keeps offering a restart that
    // nothing has re-verified.
    //
    // Dropping the cached download turns the next check back into a real
    // download-and-verify instead of a replay, and disarming the staged state
    // stops the sidebar promising an install that is no longer possible. The
    // cost is one re-download when a rejection was transient, which is the
    // right trade against an install that is otherwise stuck until relaunch.
    //
    // Deliberately narrow: the richer in-app remediation for this class (the
    // direct-download offer after repeated failures) belongs to #3528, and the
    // pre-v0.11.0-baseline hop that provokes it belongs to #3288's matrix.
    if (isStagedInstallRejection(err)) {
      // A repeat delivery of a rejection already handled: keep the actionable
      // message that is on screen rather than letting this fall through and
      // overwrite it. Deliberately not a general "last error" deduplicator —
      // it matches only this class, and only while no build is staged.
      if (!hasStagedBuild() && handledInstallRejection !== undefined) {
        console.debug("ignoring a duplicate delivery of an install rejection:", err);
        return;
      }
    }
    // NOTE for the readiness work (Prepare phase): this branch is gated on
    // hasStagedBuild(), which reads stagedAtMs. Moving stagedAtMs to the native
    // update-downloaded event makes this guard FALSE at exactly the moment a
    // verification failure arrives, silently reclassifying install rejections as
    // generic check errors. Re-anchor it to the active native preparation in the
    // same change that moves the assignment.
    if (hasStagedBuild() && isStagedInstallRejection(err)) {
      // Squirrel verifies the bundle it just extracted, in this process, before
      // any ShipIt request exists. So a rejection indicts the EXTRACTED COPY.
      //
      // It does not by itself prove the cached archive is bad: electron-updater
      // checked that archive against the feed's sha512 when it downloaded it,
      // which establishes agreement with the feed AT THAT TIME — not a correctly
      // signed release, and not the absence of later damage to the cache. So one
      // re-preparation is worth attempting before the download is discarded.
      //
      // Disarm either way: the copy Squirrel holds cannot install, and leaving
      // it staged makes the UI promise a restart that fails. Dropping the staged
      // record re-enables auto-download, so the next check re-stages and
      // re-prepares from the archive already in the cache.
      //
      const failures = recordInstallRejection(stagedVersion);
      const exhausted = failures >= MAX_AUTOMATIC_INSTALL_ATTEMPTS;
      handledInstallRejection = { version: stagedVersion };
      discardStagedBuild();
      // Only once a re-preparation has ALSO failed is the archive worth
      // suspecting. Purging earlier costs a full re-download to fix a copy that
      // may well prepare cleanly on the next attempt.
      //
      // Queued on the operation chain rather than fired and forgotten:
      // discardStagedBuild() re-enables auto-download, so the next check can
      // start a download into the very directory this is emptying.
      if (exhausted) {
        void runSerializedUpdaterOperation(
          "cache-clear",
          clearPendingUpdateCache,
        ).catch(() => undefined);
      }
      console.error(
        `staged update rejected at install time (attempt ${failures}${exhausted ? ", discarding cached download and stopping automatic retries" : ""}):`,
        err,
      );
      reportUpdateFailure(err, "install");
      broadcast(
        withActiveRequest({
          state: "error",
          message:
            exhausted
              ? "Couldn't install the update — the copy failed verification twice. " +
                "Orchestrator has discarded the download and stopped retrying on its own. Check " +
                "for updates again to start a fresh one, or download the latest build " +
                "manually and install it over this one."
              : "Couldn't install the update — the downloaded copy failed verification. " +
                "Orchestrator will prepare it again on the next check.",
        }),
      );
      return;
    }
    if (activeUpdaterOperation === "automatic-check" && activeUpdaterPhase === "check") {
      console.error("auto-update check failed:", err);
      reportUpdateFailure(err, "check");
      recordAutomaticCheckFailure(err);
      restoreAutomaticCheckPreviousStatus();
      publishFailingChecks();
      return;
    }
    // Manifest 404 (missing latest-mac.yml etc.) is a routine condition,
    // not an actionable error — log and broadcast a terminal state so
    // the renderer does not hang.
    if (isManifest404Error(err)) {
      console.info("update check failed (404, manifest not found):", err);
      if (activeUpdaterOperation === "manual-download") {
        broadcast(withActiveRequest({ state: "error", ...updateErrorFields(err, "download") }));
      } else if (stagedAtMs !== undefined) {
        lastCheckError = describeUpdateFailure(err, "check");
        broadcastUpdaterStatus(stagedDownloadedStatus());
      } else {
        broadcastCompletedCheck({ state: "error", ...updateErrorFields(err, "check") });
      }
      return;
    }
    // All other errors: broadcast so the user knows something went wrong.
    // Chromium network-stack failures carry a netError flag so the renderer can
    // localize restart guidance instead of showing the raw net:: string (#3526).
    // The full error stays in the log; Settings gets one sentence (#5755).
    // A manual operation's own catch logs the same failure, so log here only
    // for one nobody awaits.
    const failedAs = failedUpdatePhase();
    if (activeUpdaterOperation === undefined || activeUpdaterOperation === "automatic-check") {
      console.error(`update ${failedAs} failed:`, err);
      reportUpdateFailure(err, failedAs);
    }
    const status: UpdateStatus = {
      state: "error",
      ...updateErrorFields(err, failedAs),
      ...(isNetError(err) ? { netError: true } : {}),
    };
    if (activeUpdaterPhase === "check") broadcastCompletedCheck(status);
    else broadcast(withActiveRequest(status));
  });
}

export function getUpdateStatus(): UpdateStatus {
  // Derive the nudge at read time: a streak can cross the threshold without
  // any broadcast (no checking-for-update → restore no-ops), and Settings
  // seeds from this getter (#3526).
  const { releaseNotes: _ignored, ...statusWithoutNotes } = lastStatus;
  return {
    ...statusWithoutNotes,
    ...stagedStamp(),
    ...releaseNotesFor(lastStatus),
    ...checkErrorFields(),
    ...(consecutiveAutomaticNetFailures >= STALE_CHECK_NUDGE_THRESHOLD
      ? { staleCheckNudge: true }
      : {}),
    ...(consecutiveAutomaticCheckFailures >= FAILING_CHECK_THRESHOLD
      ? { checksFailing: true }
      : {}),
  };
}

// The cadence is one number for every channel today, so this ignores its
// argument. Kept as a settings-taking seam on purpose: it is the single place a
// future per-channel cadence (for example a shorter interval for feature pins)
// would branch, and the scheduler already carries the interval through
// runAutomaticUpdateCheck's return value and re-arms when it changes, so
// reintroducing a variable cadence stays a one-function change. The _settings
// underscore is the signal that the parameter is deliberately unused for now.
function automaticUpdateCheckInterval(_settings: UpdateSettings): number {
  return AUTOMATIC_UPDATE_CHECK_INTERVAL_MS;
}

/**
 * Own a download that the check itself started.
 *
 * With `autoDownload` set, `doCheckForUpdates()` kicks the download off and
 * returns its promise WITHOUT awaiting it — deliberately, marked
 * `noinspection ES6MissingAwait` in AppUpdater. If the serialized operation
 * returns without awaiting that promise, the download, the localhost handoff to
 * Squirrel and the native staging behind it all continue after the operation has
 * settled: the queue lets the next check or download start on top of them, and a
 * `finally` that restores the feed runs while the download is still using it.
 *
 * Awaited regardless of the auto-update preference. The preference governs
 * whether a download is STARTED, not whether one already running is owned — and
 * a stale staged build forces a download precisely when the preference is off,
 * to supersede a build the user has moved away from.
 *
 * Sets the download phase so a failure here is attributed to the download rather
 * than to the check that started it.
 */
async function awaitStartedDownload(result: UpdateCheckOutcome): Promise<void> {
  if (!result?.downloadPromise) return;
  activeUpdaterPhase = "download";
  pendingUpdateVersion = result.updateInfo?.version;
  // The provider owns this download's token; hand it to the watchdog so a stall
  // can actually be cancelled rather than just reported.
  activeDownloadCancellation = result.cancellationToken;
  if (lastStatus.state === "available" || lastStatus.state === "checking") {
    broadcastUpdaterStatus({ state: "downloading", version: pendingUpdateVersion });
  }
  if (lastStatus.state === "downloading" || lastStatus.state === "preparing") armDownloadStallWatchdog();
  try {
    await result.downloadPromise;
  } finally {
    clearDownloadStallWatchdog();
  }
}

async function runAutomaticUpdateCheck(
  stateDir: string,
): Promise<number> {
  let nextIntervalMs = AUTOMATIC_UPDATE_CHECK_INTERVAL_MS;
  let failed = false;
  try {
    await runSerializedUpdaterOperation("automatic-check", async () => {
      const settings = await reconcileAndPersist(
        stateDir,
        await readUpdateSettings(stateDir),
      );
      nextIntervalMs = automaticUpdateCheckInterval(settings);

      escalationStateDir = stateDir;
      wireUpdaterEvents();
      applyUpdaterPolicy(settings);
      configureFeed(settings);
      // Discovery is always on for the selected release channel. This preference
      // controls only whether electron-updater downloads the discovered build or
      // leaves it in `available` for the sidebar action.
      //
      // A build that is already staged suspends auto-download for this check.
      // electron-updater does not treat "already in the cache" as done: a cache
      // hit still runs the download task's completion path, which on macOS copies
      // the whole zip to update.zip and hands Squirrel a fresh install request.
      // With autoDownload on, that repeated on every check for as long as the
      // user went without quitting: 175 MB of copying and a ShipIt spawn on each
      // automatic check. Anything genuinely newer than the staged build is
      // still fetched, below.
      // A staged build from a channel the user has left is already armed with
      // the OS installer; the replacement must be fetched even when automatic
      // downloading is off, or quitting installs the build they moved away from.
      const staleStaged = stagedBuildIsStale(settings);
      if (staleStaged) discardStagedBuild();
      else discardLostNativeStaging();
      // automaticRecoveryExhausted() breaks the re-download loop: without it a
      // build that keeps failing verification is fetched and re-prepared on
      // every check, forever. A stale staged build still overrides, because
      // leaving THAT one armed installs a channel the user has left.
      // No download while the disk cannot stage it; the check still reports
      // what is available.
      autoUpdater.autoDownload = !stagingDiskShortfall && (
        staleStaged || (hasStagedBuild() && !isNativeInstallReady()) ||
        (settings.enabled && !hasStagedBuild() && !automaticRecoveryExhausted()));
      applyInstallOnQuitPolicy();
      // Stable configuration is synchronous so check events retain their ordering.
      let restoreFeed: (() => void) | undefined;
      try {
        restoreFeed = directPrereleaseChannel(settings)
          ? await configureDirectPrereleaseFeed(settings)
          : undefined;
        const result = await checkForUpdatesWithDeadline();
        settleCheckStatus(result);
        if (result?.downloadPromise) {
          await awaitStartedDownload(result);
        } else if (settings.enabled && !stagingDiskShortfall) {
          if (
            result?.isUpdateAvailable === true &&
            supersedesStagedBuild(result.updateInfo?.version)
          ) {
            // autoDownload was suspended for the staged build, but this is a
            // different version, so it still has to be fetched automatically.
            activeUpdaterPhase = "download";
            pendingUpdateVersion = result?.updateInfo?.version;
            const token = new CancellationToken();
            activeDownloadCancellation = token;
            broadcastUpdaterStatus({ state: "downloading", version: pendingUpdateVersion });
            armDownloadStallWatchdog();
            await autoUpdater.downloadUpdate(token);
          }
        }
      } catch (err) {
        // electron-updater normally also emits "error" (handled in
        // wireUpdaterEvents); a reject-only failure must still restore the
        // pre-check status so the renderer is neither stuck on "checking" nor
        // denied the stale-check nudge once the streak crosses the threshold
        // (#3526). Record before restoring so the restore broadcast is stamped.
        if (handleMacStagingFailure(err)) return;
        if (activeUpdaterPhase === "download") {
          if (!downloadStalled && lastStatus.state !== "error") broadcast(withActiveRequest({ state: "error", ...updateErrorFields(err, "download"), version: pendingUpdateVersion }));
        } else {
          recordAutomaticCheckFailure(err);
          restoreAutomaticCheckPreviousStatus();
          publishFailingChecks();
        }
        throw err;
      } finally {
        // After the download too: the staged build is already resolved against
        // the direct provider, and later background checks start from the
        // normal GitHub feed again.
        restoreFeed?.();
        // If the check could not confirm the update (a stalled or timed-out
        // manifest fetch on a network that cannot reach the asset CDN), fall
        // back to the build API discovery already found on a host that answers.
        broadcastDiscoveredAvailable();
      }
    });
  } catch (err) {
    failed = true;
    console.error("auto-update check failed:", err);
    reportUpdateFailure(err, "check");
  }
  if (failed || automaticCheckFailureCounted) {
    automaticRetryFailures = Math.min(automaticRetryFailures + 1, 5);
  } else {
    automaticRetryFailures = 0;
  }
  return Math.min(nextIntervalMs * 2 ** automaticRetryFailures, AUTOMATIC_UPDATE_RETRY_CAP_MS);
}

function schedulePeriodicAutomaticUpdateCheck(
  stateDir: string,
  intervalMs: number,
): void {
  if (localOnly) return;
  if (
    automaticUpdateTimer !== undefined &&
    automaticUpdateTimerIntervalMs === intervalMs
  ) {
    return;
  }
  stopPeriodicAutomaticUpdateCheck();
  automaticUpdateTimerIntervalMs = intervalMs;
  automaticUpdateTimer = setInterval(() => {
    void requestAutomaticUpdateCheck(stateDir).then((nextIntervalMs) => {
      if (nextIntervalMs !== undefined)
        schedulePeriodicAutomaticUpdateCheck(stateDir, nextIntervalMs);
    });
  }, intervalMs);
  automaticUpdateTimer.unref?.();
}

function stopPeriodicAutomaticUpdateCheck(): void {
  if (automaticUpdateTimer === undefined) return;
  clearInterval(automaticUpdateTimer);
  automaticUpdateTimer = undefined;
  automaticUpdateTimerIntervalMs = undefined;
}

function reconcileAutomaticUpdateSchedule(
  stateDir: string,
  settings: UpdateSettings,
): void {
  schedulePeriodicAutomaticUpdateCheck(
    stateDir,
    automaticUpdateCheckInterval(settings),
  );
}

async function requestAutomaticUpdateCheck(
  stateDir: string,
): Promise<number | undefined> {
  // This preflight must run before the queue and the in-flight guard: a lost
  // native stage can leave a manual install pending ahead of every check.
  discardLostNativeStaging();
  if (automaticCheckInFlight) return undefined;
  automaticCheckInFlight = true;
  try {
    return await runAutomaticUpdateCheck(stateDir);
  } finally {
    automaticCheckInFlight = false;
  }
}

// startAutoUpdates configures electron-updater from the user's ~/.ao settings.
// Channel controls discovery; enabled controls whether a discovered build is
// downloaded automatically. Both preferences come from update-settings.
// Caller guards on app.isPackaged.
const SHIPIT_ACTIVE_RECHECK_DELAY_MS = 15_000;

async function isMacShipItRestartInFlight(stateDir: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const bundle = path.resolve(process.execPath, "..", "..", "..");
  const shipItDir = macShipItDir();
  return hasInFlightMacUpdateRestart({
    stateDir,
    appPath: bundle,
    version: app.getVersion(),
    shipItLogPath: shipItDir ? path.join(shipItDir, "ShipIt_stderr.log") : undefined,
  });
}

async function runStartupAutomaticCheck(stateDir: string): Promise<void> {
  if (process.platform === "darwin" && (await isMacShipItRestartInFlight(stateDir))) {
    recordUpdateDiagnostic("startup-check-deferred-shipit-active", { stagedVersion });
    if (deferredStartupCheckTimer !== undefined) clearTimeout(deferredStartupCheckTimer);
    deferredStartupCheckTimer = setTimeout(() => {
      deferredStartupCheckTimer = undefined;
      void runStartupAutomaticCheck(stateDir);
    }, SHIPIT_ACTIVE_RECHECK_DELAY_MS);
    deferredStartupCheckTimer.unref?.();
    return;
  }
  const intervalMs = await requestAutomaticUpdateCheck(stateDir);
  if (intervalMs !== undefined)
    schedulePeriodicAutomaticUpdateCheck(stateDir, intervalMs);
}

export async function startAutoUpdates(stateDir: string): Promise<void> {
  escalationStateDir = stateDir;
  restoreStagedBuild(stateDir);
  recordUpdateDiagnostic("automatic-updates-started", { stagedVersion, stagedAtMs });
  if (localOnly) return;
  startRetirementPollTimer(stateDir);
  await runStartupAutomaticCheck(stateDir);
}

// The mirror belongs to Developer Mode IPC. A stale settings form must not
// restore an old value when changing channel or automatic-download preference.
async function persistRendererUpdateSettings(
  stateDir: string,
  settings: UpdateSettings,
): Promise<UpdateSettings> {
  return updateUpdateSettings(stateDir, current => ({
    ...settings,
    macDifferentialUpdates: current.macDifferentialUpdates === true,
    // Where an RC tester goes back once their RC ships, owned by main: kept
    // while on RC, captured from the channel left when joining it.
    rcReturnChannel: settings.channel !== "rc" ? undefined
      : current.channel === "rc" ? current.rcReturnChannel : current.channel,
  }));
}

async function persistUpdaterSettings(
  stateDir: string,
  settings: UpdateSettings,
): Promise<void> {
  const next = await persistRendererUpdateSettings(stateDir, settings);
  applyUpdaterPolicy(next);
  configureFeed(next);
  withdrawIncompatibleOffer();
  reconcileAutomaticUpdateSchedule(stateDir, next);
}

/** Persist settings and reconcile the live updater feed/timer as one updater operation. */
export async function setUpdateSettings(
  stateDir: string,
  settings: UpdateSettings,
): Promise<void> {
  const change = noteRequestedChannelChange(settings);
  try {
    await runSerializedUpdaterOperation("settings-write", () =>
      persistUpdaterSettings(stateDir, settings),
    );
  } finally {
    settleRequestedChannelChange(change);
  }
}

export interface UpdateCheckOptions {
  settings?: UpdateSettings;
  requestId?: string;
}

// checkForUpdatesNow runs a manual update check regardless of the auto-update
// opt-in, so a user who never enabled auto-updates can still discover the latest
// build from Settings. Downloads follow the saved preference, and it
// reports progress via the broadcast status. Updates only work in the packaged,
// signed app; in dev electron-updater has no feed, so surface that plainly.
export async function checkForUpdatesNow(
  stateDir: string,
  options: UpdateCheckOptions = {},
): Promise<void> {
  escalationStateDir = stateDir;
  wireUpdaterEvents();
  // Asking again IS the explicit retry the exhausted message points at.
  forgetInstallRejections();
	if (!app.isPackaged) {
    emitUpdateOutcome({
      event: "ao.renderer.update_unsupported",
      phase: activeUpdaterPhase,
      trigger: activeUpdateTrigger(),
      error_category: "not_supported",
    });
    broadcast({
      state: "unsupported",
      message: "Updates are only available in the installed app.",
      requestId: options.requestId,
    });
    return;
  }
  // Which phase a failure came from. The queue clears global operation state in
  // its own `finally` before this function's catch runs, and a queued operation
  // can reset the module-level phase, so the distinction is captured locally
  // while the operation is still on the stack. Boxed because the assignment
  // happens inside the operation closure.
  const failed: { phase: UpdatePhase } = { phase: "check" };
  const change = options.settings ? noteRequestedChannelChange(options.settings) : undefined;
  try {
    await runSerializedUpdaterOperation(
      "manual-check",
      async () => {
        const requested = options.settings
          ? await persistRendererUpdateSettings(stateDir, options.settings)
          : await readUpdateSettings(stateDir);
        const settings = await reconcileAndPersist(stateDir, requested);
        applyUpdaterPolicy(settings);
        reconcileAutomaticUpdateSchedule(stateDir, settings);
        configureFeed(settings);
        // The new channel is live; its own download below must stage normally.
        settleRequestedChannelChange(change);
        // Same reason as the automatic path: a channel switch leaves the old
        // channel's build armed, and only staging the new one over it helps.
        const staleStaged = stagedBuildIsStale(settings);
        if (staleStaged) discardStagedBuild();
        autoUpdater.autoDownload = !stagingDiskShortfall && (staleStaged || (hasStagedBuild() && !isNativeInstallReady()));
        applyInstallOnQuitPolicy();
        broadcastUpdaterStatus({ state: "checking" });
        const restoreFeed = await configureDirectPrereleaseFeed(settings);
        try {
          const result = await checkForUpdatesWithDeadline();
          settleCheckStatus(result);
          // A stale staged build forces a download above; own it here so the
          // feed is not restored, and the next operation not started, while it
          // is still running.
          if (result?.downloadPromise) failed.phase = "download";
          await awaitStartedDownload(result);
          if (!result?.downloadPromise && settings.enabled && !stagingDiskShortfall && result?.isUpdateAvailable &&
              (!hasStagedBuild() || supersedesStagedBuild(result.updateInfo?.version))) {
            failed.phase = "download";
            activeUpdaterPhase = "download";
            pendingUpdateVersion = result.updateInfo?.version;
            const token = new CancellationToken();
            activeDownloadCancellation = token;
            broadcastUpdaterStatus({ state: "downloading", version: pendingUpdateVersion });
            armDownloadStallWatchdog();
            await autoUpdater.downloadUpdate(token);
          }
        } finally {
          restoreFeed?.();
        }
      },
      options.requestId,
    );
  } catch (err) {
    if (isNativeStagingBusyError(err)) {
      console.info("manual check refused: native staging already in progress:", err);
      settleWithoutFailure();
      return;
    }
    if (isManifest404Error(err)) {
      console.info(`manual update ${failed.phase} failed:`, err);
      const failure = describeUpdateFailure(err, failed.phase);
      broadcastCompletedCheck({
        state: "error",
        ...failureFields(failure),
        ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
      });
      if (stagedAtMs !== undefined) {
        lastCheckError = failure;
        broadcast(stagedDownloadedStatus());
      }
    } else {
      console.error(`manual update ${failed.phase} failed:`, err);
      reportUpdateFailure(err, failed.phase);
      broadcastCompletedCheck({
        state: "error",
        ...updateErrorFields(err, failed.phase),
        ...(isNetError(err) ? { netError: true } : {}),
        ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
      });
    }
  } finally {
    settleRequestedChannelChange(change);
  }
}

// returnToHome clears any pinned feature build and resolves the home channel in a
// SINGLE updater-serialized operation. Clearing and checking must share one
// operation on updaterOperationQueue: a separate clear (on the settings queue)
// could interleave with a queued settings-write or an in-flight check and see the
// stale pin restored, leaving the app on the pr<N> feed. The pin is cleared against
// persisted state, so this never depends on renderer form hydration.
export async function returnToHome(
  stateDir: string,
  requestId?: string,
): Promise<void> {
  escalationStateDir = stateDir;
  wireUpdaterEvents();
  if (!app.isPackaged) {
    emitUpdateOutcome({
      event: "ao.renderer.update_unsupported",
      phase: activeUpdaterPhase,
      trigger: activeUpdateTrigger(),
      error_category: "not_supported",
    });
    broadcast({
      state: "unsupported",
      message: "Updates are only available in the installed app.",
      requestId,
    });
    return;
  }
  // See checkForUpdatesNow: boxed so the closure assignment is visible here.
  const failed: { phase: UpdatePhase } = { phase: "check" };
  try {
    await runSerializedUpdaterOperation(
      "return-home",
      async () => {
        const cleared = await updateUpdateSettings(stateDir, (current) =>
          current.feature ? { ...current, feature: null } : current,
        );
        const settings = await reconcileAndPersist(stateDir, cleared);
        applyUpdaterPolicy(settings);
        reconcileAutomaticUpdateSchedule(stateDir, settings);
        configureFeed(settings);
        // Leaving a pinned PR build is the same class of switch: its build is
        // armed and has to be superseded, not merely forgotten.
        const staleStaged = stagedBuildIsStale(settings);
        if (staleStaged) discardStagedBuild();
        autoUpdater.autoDownload = !stagingDiskShortfall && (staleStaged || (hasStagedBuild() && !isNativeInstallReady()));
        applyInstallOnQuitPolicy();
        broadcastUpdaterStatus({ state: "checking" });
        // Nightly and RC homes resolve through the same exact-tag discovery as
        // every other check; RC has no other way to find a build.
        const restoreFeed = await configureDirectPrereleaseFeed(settings);
        try {
          const result = await checkForUpdatesWithDeadline();
          settleCheckStatus(result);
          // Same ownership rule as the other two paths: leaving a pinned build is
          // a channel switch, so the replacement download is forced here too.
          if (result?.downloadPromise) failed.phase = "download";
          await awaitStartedDownload(result);
        } finally {
          restoreFeed?.();
        }
      },
      requestId,
    );
  } catch (err) {
    if (isNativeStagingBusyError(err)) {
      console.info("return home refused: native staging already in progress:", err);
      settleWithoutFailure();
      return;
    }
    console.error(`return home ${failed.phase} failed:`, err);
    reportUpdateFailure(err, failed.phase);
    broadcast({
      state: "error",
      ...updateErrorFields(err, failed.phase === "check" ? "return" : "download"),
      ...(requestId === undefined ? {} : { requestId }),
    });
  }
}

// downloadUpdateNow refreshes the selected feed before downloading its offer.
export async function downloadUpdateNow(requestId?: string): Promise<void> {
  if (manualDownloadPending || lastStatus.state === "downloading" || lastStatus.state === "preparing") return;
  wireUpdaterEvents();
  forgetInstallRejections();
	if (!app.isPackaged) {
    emitUpdateOutcome({
      event: "ao.renderer.update_unsupported",
      phase: activeUpdaterPhase,
      trigger: activeUpdateTrigger(),
      error_category: "not_supported",
    });
    broadcast({
      state: "unsupported",
      message: "Updates are only available in the installed app.",
      requestId,
    });
    return;
  }
  if (!cachedOfferFitsFeed()) {
    broadcast({ state: "error", message: LEFT_CHANNEL_OFFER_MESSAGE, requestId });
    return;
  }
  let transferCompleted = false;
  let operationSucceeded = false;
  manualDownloadPending = true;
  const failed: { phase: UpdatePhase } = { phase: "check" };
  broadcast({ state: "downloading", version: lastStatus.version, requestId });
  try {
    await runSerializedUpdaterOperation(
      "manual-download",
      async () => {
        if (lastStatus.state === "downloaded" || lastStatus.state === "preparing") return;
        if (stagingDiskShortfall) throw stagingDiskShortfall.error;
        activeUpdaterPhase = "check";
        const settings = escalationStateDir
          ? await reconcileAndPersist(escalationStateDir, await readUpdateSettings(escalationStateDir), AbortSignal.timeout(10_000))
          : lastAppliedUpdateSettings;
        applyUpdaterPolicy(settings);
        configureFeed(settings);
        if (stagedBuildIsStale(settings)) discardStagedBuild();
        autoUpdater.autoDownload = false;
        applyInstallOnQuitPolicy();
        broadcastUpdaterStatus({ state: "checking" });
        const restoreFeed = await configureDirectPrereleaseFeed(settings);
        try {
          const result = await checkForUpdatesWithDeadline();
          settleCheckStatus(result);
          if (!result?.isUpdateAvailable || !result.updateInfo?.version) return;
          if (hasStagedBuild() && result.updateInfo.version !== stagedVersion && !supersedesStagedBuild(result.updateInfo.version)) {
            broadcastUpdaterStatus(stagedDownloadedStatus());
            return;
          }
          failed.phase = "download";
          activeUpdaterPhase = "download";
          pendingUpdateVersion = result.updateInfo.version;
          broadcastUpdaterStatus({ state: "downloading", version: pendingUpdateVersion });
          const token = new CancellationToken();
          activeDownloadCancellation = token;
          transferObservation = { eligible: differentialEligible, attemptedDifferential: false, fallback: false, transferred: undefined };
          armDownloadStallWatchdog();
          await autoUpdater.downloadUpdate(token);
          transferCompleted = true;
        } finally {
          restoreFeed?.();
        }
      },
      requestId,
    );
    operationSucceeded = true;
  } catch (err) {
    if (lastStatus.state === "error" && lastStatus.message === "Download stopped responding. Try again.") return;
    if (isNativeStagingBusyError(err)) {
      console.info("download refused: native staging already in progress:", err);
      settleWithoutFailure();
      return;
    }
    console.error("update download failed:", err);
    reportUpdateFailure(err, failed.phase);
    broadcast({
      state: "error",
      ...updateErrorFields(err, "download"),
      requestId,
    });
  } finally {
    manualDownloadPending = false;
    clearDownloadStallWatchdog();
    if (transferCompleted && operationSucceeded && lastStatus.state !== "error") void runEscalationCheck();
  }
}

/** Persist the narrow Developer Mode mirror and apply its fail-closed policy. */
export async function setMacDifferentialUpdates(
  stateDir: string,
  enabled: boolean,
): Promise<void> {
  if (typeof enabled !== "boolean") return;
  developerModeRequested = enabled;
  // Turning Developer Mode off leaves the RC channel for Stable. Record that
  // before queueing so an RC download already in flight cannot arm itself.
  const leavingRc = !enabled && (
    requestedChannelChange?.settings.channel === "rc" ||
    (!lastAppliedUpdateSettings.feature && lastAppliedUpdateSettings.channel === "rc"));
  const change = leavingRc
    ? noteRequestedChannelChange({ channel: "latest", feature: null })
    : undefined;
  // Revoke eligibility synchronously, even while a previous operation is busy.
  // An already-started dependency download retains its captured options.
  if (!enabled) {
    developerModeHydrated = false;
    applyUpdaterPolicy(FAIL_CLOSED_UPDATE_SETTINGS);
  }
  try {
    await runSerializedUpdaterOperation("settings-write", async () => {
      // Persistence drops a saved RC channel back to Stable without the mirror.
      const settings = await updateUpdateSettings(stateDir, (current) => ({
        ...current,
        macDifferentialUpdates: enabled,
      }));
      developerModeHydrated = enabled && developerModeRequested;
      applyUpdaterPolicy(settings);
      configureFeed(settings);
      withdrawIncompatibleOffer();
      // An RC build staged earlier must not install after leaving the channel.
      // Stable never downgrades: until a newer Stable is staged over it,
      // install-on-quit stays off (Windows/Linux); macOS keeps only a build
      // Squirrel already took before this switch, the same as any channel switch.
      if (stagedBuildIsStale(settings)) {
        discardStagedBuild();
        applyInstallOnQuitPolicy();
        broadcast({ state: "idle" });
      }
    });
  } finally {
    settleRequestedChannelChange(change);
  }
}

function appImagePath(): string | undefined {
  return process.platform === "linux" && process.env.APPIMAGE !== undefined && autoUpdater instanceof AppImageUpdater
    ? process.env.APPIMAGE : undefined;
}

// AppImageUpdater unlinks the current image before moving this file into place.
function appImageInstallerIdentity(image: string): string | undefined {
  const installer = (autoUpdater as unknown as { installerPath?: string | null }).installerPath;
  if (!installer || !path.isAbsolute(installer) || path.resolve(installer) === path.resolve(image)) return;
  try {
    const file = lstatSync(installer, { bigint: true });
    if (!file.isFile() || !file.size || !(file.mode & 0o100n)) return;
    accessSync(installer, fsConstants.R_OK);
    return [installer, file.dev, file.ino, file.size, file.ctimeNs].join(":");
  } catch {
    return undefined;
  }
}

function requireAppImageInstaller(image: string, expected = stagedAppImage): string {
  if (expected && appImageInstallerIdentity(image) === expected) return expected;
  discardStagedBuild();
  autoUpdater.autoInstallOnAppQuit = false;
  appImageCacheReset = clearPendingUpdateCache();
  throw new AoError("UPDATE_NOT_READY", appImageMessage("settings.updates.appImage.missing"));
}

export function getInstallBlocker(): string | undefined {
  return getMacInstallBlocker() ?? getAppImageInstallBlocker(appImagePath());
}

// getMacInstallBlocker is the macOS install preflight. An app launched straight
// from where it was downloaded runs under App Translocation: a randomized
// READ-ONLY mount beneath /private/var/folders/.../AppTranslocation. Squirrel
// cannot replace that bundle, so quitAndInstall() silently does nothing: no
// restart, no error, a dead button (#3527). The same dead end applies to any
// bundle the user cannot write to, and to a writable bundle in a directory the
// user cannot write to: ShipIt swaps by moving the bundle aside and moving the
// new one in, so the PARENT is what has to be writable, not just the bundle.
// Returns the user-facing explanation when installing cannot work from here,
// undefined when the install may proceed. Fails open: only a positively
// identified blocker suppresses the attempt.
//
// This is a backstop, not the primary fix. main.ts now hands off to an
// equal-or-newer install rather than running from a stale location at all
// (see main/relocation.ts); this catches what is left, such as a first launch
// with nothing yet installed in /Applications.
function getMacInstallBlocker(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  // .../Agent Orchestrator.app/Contents/MacOS/<binary> -> the .app bundle root
  const bundle = path.resolve(process.execPath, "..", "..", "..");
  // Everything below assumes that shape. Under `npm start`, and in tests,
  // execPath is a bare node/electron binary and this resolves to some unrelated
  // ancestor directory whose permissions say nothing about installability, so
  // fail open rather than guess from it.
  if (!bundle.endsWith(".app")) return undefined;
  if (bundle.includes("/AppTranslocation/")) {
    return (
      "macOS is running Orchestrator from a temporary read-only location " +
      "because it was opened straight from where it was downloaded. Quit the app, " +
      "move Orchestrator into /Applications, reopen it from there, and " +
      "then restart to update."
    );
  }
  if (!existsSync(bundle)) return undefined;
  try {
    accessSync(bundle, fsConstants.W_OK);
    // ShipIt writes into the enclosing directory, not just the bundle.
    accessSync(path.dirname(bundle), fsConstants.W_OK);
  } catch {
    // Deliberately does NOT say "move it to /Applications": the app may already
    // be there, and telling someone to do what they have done reads as a bug.
    return (
      "The update can't be installed because Orchestrator's location isn't " +
      `writable: ${path.dirname(bundle)}. Fix that folder's permissions, or move ` +
      "Orchestrator somewhere you can write to, reopen it, and then " +
      "restart to update."
    );
  }
  return undefined;
}

// applyInstallOnQuitPolicy keeps autoInstallOnAppQuit honest. Every check path
// sets it to true, and the "downloaded" status row tells the user the build
// installs on quit. When the install cannot work from this location that is a
// lie in both directions: the quit-time install fails as silently as the button
// did, and #3527's dialog only ever covered the button. Turning it off makes
// the staged build wait for a location it can actually install from.
function applyInstallOnQuitPolicy(): void {
  const blocker = getInstallBlocker();
  autoUpdater.autoInstallOnAppQuit = blocker === undefined && appImageInstall?.phase !== "installed" && !awaitingStagedReplacement && !nativePreparationBlocked && !stagingDiskShortfall;
  if (awaitingStagedReplacement) {
    console.info(
      "install-on-quit disabled until the replacement build is staged; the cached one belongs to a channel the user left",
    );
  }
  if (blocker !== undefined) {
    console.warn(
      "install-on-quit disabled; the update cannot be installed from here:",
      blocker,
    );
  }
}

// quitAndInstallUpdate installs a downloaded update and relaunches. isSilent
// false keeps the installer UI on Windows; isForceRunAfter relaunches the app.
export function setUpdateRestartFailureHandler(handler: () => void): void { restartFailureHandler = handler; }

export function isUpdateRestartRequested(): boolean { return updateRestartRequested; }

function clearAppImageMarker(marker: RelaunchMarker): void {
  try {
    if (readFileSync(marker.file, "utf8") === marker.contents) unlinkSync(marker.file);
  } catch (error) {
    console.warn("Could not clear the cancelled AppImage restart marker", error);
  }
}

export function clearUpdateRestartRequest(outcome: "cancelled" | "failed" = "cancelled"): void {
  if (!updateRestartRequested) return;
  if (appImageInstall && appImageInstall.phase !== "installed") clearAppImageMarker(appImageInstall.marker);
  appImageInstall?.finish?.(outcome);
  appImageInstall = undefined;
  updateRestartRequested = false;
  macRestartPreparation = undefined;
}

export function installPendingAppImageUpdate(): boolean {
  const pending = appImageInstall;
  if (pending?.phase !== "confirming") return true;
  let installed = pending.image;
  const renamed = (destination: string) => { installed = destination; };
  try {
    const blocker = getAppImageInstallBlocker(pending.image);
    if (blocker) throw new AoError("UPDATE_NOT_READY", blocker);
    requireAppImageInstaller(pending.image, pending.installerIdentity);
    if (appImagePath() !== pending.image || !stagedInCurrentProcess || stagedVersion !== pending.version ||
        (requestedChannelChange && stagedBuildIsStale(requestedChannelChange.settings)) ||
        (configuredFeedSettings && stagedBuildIsStale(configuredFeedSettings))) {
      throw new AoError("UPDATE_NOT_READY", "The update is no longer ready to install. Check for updates again.");
    }
    const sha512 = (autoUpdater as unknown as {
      downloadedUpdateHelper?: { downloadedFileInfo?: { sha512?: string } | null } | null;
    }).downloadedUpdateHelper?.downloadedFileInfo?.sha512;
    autoUpdater.on("appimage-filename-updated", renamed);
    pending.phase = "installing";
    recordUpdateDiagnostic("quit-and-install", { version: pending.version });
    autoUpdater.quitAndInstall(false, true);
    if (!updateRestartRequested) return false;
    pending.phase = "installed";
    autoUpdater.autoInstallOnAppQuit = false;
    discardStagedBuild();
    watchAppImageRelaunch(installed, pending.marker, sha512);
    pending.finish?.("installed");
    return true;
  } catch (error) {
    clearUpdateRestartRequest("failed");
    broadcast({ state: "error", ...updateErrorFields(error, "install") });
    return false;
  } finally {
    autoUpdater.off("appimage-filename-updated", renamed);
  }
}

export async function quitAndInstallUpdate(confirmedVersion?: string, origin: "local" | "remote" = "local"): Promise<UpdateInstallResult> {
  recordUpdateDiagnostic("install-requested", { confirmedVersion });
  if (confirmedVersion !== undefined && (typeof confirmedVersion !== "string" || !confirmedVersion.trim())) {
    throw new Error("A valid confirmed update version is required.");
  }
  if (!app.isPackaged) return;
  if (appImagePath() && updateRestartRequested) {
    if (origin === "remote") throw new AoError("REMOTE_APP_UPDATE_BLOCKED", appImageMessage("shell.restarting"));
    return;
  }
  const allowConfirmedReplacement = awaitingStagedReplacement && confirmedVersion !== undefined;
  if (awaitingStagedReplacement && !allowConfirmedReplacement) {
    throw new Error("Check for updates and download an update before restarting to install.");
  }
  const blocker = getInstallBlocker();
  if (blocker !== undefined) {
    throw new Error(blocker);
  }
  if (process.platform !== "darwin") {
    if ((!hasStagedBuild() && !allowConfirmedReplacement) || lastStatus.state === "downloading" || lastStatus.state === "preparing") {
      throw new Error("The update is not ready to install. Check for updates again.");
    }
    const image = appImagePath();
    const prepared: { confirmation?: UpdateInstallResult } = {};
    try {
      await runSerializedUpdaterOperation("manual-install", async () => {
        prepared.confirmation = await prepareUpdateForRestart(confirmedVersion);
        if (prepared.confirmation) return;
        const staleSelection =
          (requestedChannelChange && stagedBuildIsStale(requestedChannelChange.settings)) ||
          (configuredFeedSettings && stagedBuildIsStale(configuredFeedSettings));
        if (!stagedInCurrentProcess || !stagedVersion || staleSelection) {
          throw new AoError("UPDATE_NOT_READY", "The update is no longer ready to install. Check for updates again.");
        }
        if (confirmedVersion !== undefined && confirmedVersion !== stagedVersion) {
          prepared.confirmation = {
            state: "confirmation-required",
            version: stagedVersion,
            releaseNotes: stagedReleaseNotes ?? (lastStatus.state === "downloaded" && lastStatus.version === stagedVersion ? lastStatus.releaseNotes : undefined),
          };
          return;
        }
        // Signal the next boot that it is a post-update relaunch so the startup loader
        // shows "Updating / Restarting" copy. Kept inside manual-install so no
        // channel write or check can interleave before quitAndInstall below.
        const installerIdentity = image && requireAppImageInstaller(image);
        let marker: RelaunchMarker | undefined;
        if (escalationStateDir && stagedVersion) {
          const write = image ? new AbortController() : undefined;
          marker = await Promise.race([
            markUpdateRelaunch({ stateDir: escalationStateDir, version: stagedVersion, appImage: !!image, signal: write?.signal }).catch((err) => {
              console.warn("failed to write post-update relaunch marker:", err);
              return undefined;
            }),
            new Promise<undefined>((resolve) => setTimeout(() => {
              write?.abort();
              resolve(undefined);
            }, 750)),
          ]);
        }
        if (requestedChannelChange && stagedBuildIsStale(requestedChannelChange.settings)) {
          if (image && marker) clearAppImageMarker(marker);
          throw new AoError("UPDATE_NOT_READY", "The update is no longer ready to install. Check for updates again.");
        }
        if (image && installerIdentity) {
          if (!marker) throw new AoError("UPDATE_NOT_READY", appImageMessage("settings.updates.appImage.marker"));
          appImageInstall = { image, installerIdentity, version: stagedVersion, marker, phase: "confirming" };
        }
      });
    } catch (err) {
      console.error("failed to prepare update for restart:", err);
      reportUpdateFailure(err, "install", "restart_prep");
      const failure = describeUpdateFailure(err, "install");
      if (lastStatus.state !== "error" || lastStatus.message !== failure.message) {
        broadcast({ state: "error", ...failureFields(failure) });
      }
      throw userFacingInstallError(err);
    }
    if (prepared.confirmation) return prepared.confirmation;
    updateRestartRequested = true;
    try {
      if (image) {
        const pending = appImageInstall;
        if (!pending) throw new AoError("UPDATE_NOT_READY", appImageMessage("settings.updates.appImage.missing"));
        const handoff = new Promise<AppImageOutcome>((resolve) => { pending.finish = resolve; });
        app.quit();
        const outcome = await handoff;
        if (outcome === "cancelled" && origin === "remote") {
          const message = lastStatus.state === "downloaded" && lastStatus.message;
          throw new AoError("REMOTE_APP_UPDATE_FAILED", message || appImageMessage("settings.updates.appImage.cancelled"));
        }
        if (outcome === "failed") {
          const message = lastStatus.state === "error" ? lastStatus.message : undefined;
          throw new AoError(origin === "remote" ? "REMOTE_APP_UPDATE_FAILED" : "UPDATE_NOT_READY",
            message || appImageMessage("settings.updates.appImage.missing"));
        }
      } else {
        recordUpdateDiagnostic("quit-and-install", { version: stagedVersion });
        autoUpdater.quitAndInstall(false, true);
      }
    } catch (error) {
      clearUpdateRestartRequest();
      throw error;
    }
    return;
  }
  if (discardLostNativeStaging()) {
    if (escalationStateDir) void runAutomaticUpdateCheck(escalationStateDir);
    throw new Error("The staged update files are missing. Orchestrator is checking for a fresh update. Confirm installation again when it is ready.");
  }
  if (macRestartPreparation) return macRestartPreparation;
  let confirmation: UpdateInstallResult;
  // Promise.race releases the queue on a native timeout, but the underlying
  // cache transfer has no cancellation guarantee. Never let its late resolution
  // continue an install request whose caller already received a failure.
  let installAbandoned = false;
  const preparation = runSerializedUpdaterOperation("manual-install", async () => {
    const previousPreparationError = nativePreparationError;
    const assertInstallActive = () => {
      if (installAbandoned) throw new Error("Update preparation cancelled. Confirm installation again.");
      if (nativePreparationError && nativePreparationError !== previousPreparationError) throw nativePreparationError;
      if (requestedChannelChange && stagedBuildIsStale(requestedChannelChange.settings)) {
        throw new AoError("UPDATE_TARGET_UNAVAILABLE", "The update is no longer ready to install on the selected channel. Check for updates again.");
      }
    };
    let progress: Awaited<ReturnType<typeof startMacUpdateProgress>> | undefined;
    try {
      if (!escalationStateDir || (!hasStagedBuild() && !allowConfirmedReplacement)) {
        throw new Error("Check for updates and download an update before restarting to install.");
      }
      confirmation = await prepareUpdateForRestart(confirmedVersion);
      assertInstallActive();
      if (confirmation) return;
      if (confirmedVersion !== undefined && stagedVersion && confirmedVersion !== stagedVersion) {
        confirmation = {
          state: "confirmation-required",
          version: stagedVersion,
          releaseNotes:
            stagedReleaseNotes ??
            (lastStatus.state === "downloaded" && lastStatus.version === stagedVersion ? lastStatus.releaseNotes : undefined),
        };
        return;
      }
      const version = stagedVersion;
      if (!version) throw new Error("The update is no longer ready to install. Check for updates again.");
      await waitForNativePreparation(version);
      assertInstallActive();
      // The helper must acknowledge it is up (its READY handshake) before AO
      // quits. It stays hidden on the normal path and only shows a window if the
      // update stalls or fails.
      progress = await startMacUpdateProgress({
        stateDir: escalationStateDir,
        resourcesPath: process.resourcesPath,
        appPath: path.resolve(process.execPath, "..", "..", ".."),
        version,
      });
      assertInstallActive();
      progress.assertAlive();
      macRestartProgress = progress;
      updateRestartRequested = true;
      // Same cross-platform post-update signal the renderer reads at boot. This
      // is separate from the helper's active.json handshake above and only drives
      // the startup loader copy; failing to write it must not abort the install.
      // Best-effort and time-bounded: a hung state-dir write must never delay the
      // install. The marker only drives startup-loader copy.
      await Promise.race([
        markUpdateRelaunch({ stateDir: escalationStateDir, version }).catch((err) => {
          console.warn("failed to write post-update relaunch marker:", err);
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 750)),
      ]);
      assertInstallActive();
      recordUpdateDiagnostic("quit-and-install", { version });
      autoUpdater.quitAndInstall(false, true);
      if (!updateRestartRequested) throw nativePreparationError ?? new Error("The installer could not restart Orchestrator.");
    } catch (err) {
      if (installAbandoned) {
        await progress?.fail(userFacingUpdateError(err, "install")).catch(() => undefined);
        return;
      }
      recordUpdateDiagnostic("install-preparation-failed", {}, err);
      updateRestartRequested = false;
      stagedInCurrentProcess = false;
      nativeReadyVersion = undefined;
      console.error("failed to prepare update for restart:", err);
      reportUpdateFailure(err, "install", "restart_prep");
      const failure = describeUpdateFailure(err, "install");
      await progress?.fail(failure.message).catch(() => undefined);
      broadcast({ state: "error", ...failureFields(failure) });
      throw userFacingInstallError(err);
    }
  }).then(() => confirmation, err => {
    installAbandoned = true;
    // A native failure can reject the queued operation before the catch above
    // runs (while the progress helper starts, say), so rewrite it here too, and
    // tell Settings unless it already shows this failure (#5755).
    const failure = describeUpdateFailure(err, "install");
    if (lastStatus.state !== "error" || lastStatus.message !== failure.message) {
      broadcast({ state: "error", ...failureFields(failure) });
    }
    throw userFacingInstallError(err);
  }).finally(() => { if (!updateRestartRequested && macRestartPreparation === preparation) macRestartPreparation = undefined; });
  macRestartPreparation = preparation;
  return macRestartPreparation;
}

async function waitForNativePreparation(version: string): Promise<void> {
  if (nativePreparationBlocked) throw nativePreparationBlocked;
  if (nativePreparation?.version === version) await nativePreparation.promise;
  if (nativePreparationError) throw nativePreparationError;
  if (nativeReadyVersion !== version || stagedVersion !== version) {
    throw new Error("The update is not ready in macOS. Check for updates again.");
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(new AoError("UPDATE_CHECK_TIMEOUT", UPDATE_CHECK_TIMEOUT_MESSAGE));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new AoError("UPDATE_CHECK_TIMEOUT", UPDATE_CHECK_TIMEOUT_MESSAGE));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

// Re-check the active channel before restarting so an update restart lands on
// the latest nightly (on Nightly) or latest stable (on Stable). Falls back to
// an already-staged same-channel build if the check fails offline, unless the
// user explicitly confirmed a newer unstaged target.
async function prepareUpdateForRestart(confirmedVersion?: string): Promise<UpdateInstallResult> {
  if (!escalationStateDir) throw new Error("Check for updates before restarting to install.");
  const storedSettings = await readUpdateSettings(escalationStateDir);
  const fallbackEligible =
    stagedInCurrentProcess &&
    hasStagedBuild() &&
    !stagedBuildIsStale(storedSettings) &&
    !(confirmedVersion !== undefined && supersedesStagedBuild(confirmedVersion));

  broadcastUpdaterStatus({ state: "checking" });

  const freshnessController = fallbackEligible ? new AbortController() : undefined;
  const freshnessDeadlineAt = fallbackEligible ? Date.now() + PRE_RESTART_CHECK_TIMEOUT_MS : undefined;
  const freshnessTimer = freshnessController
    ? setTimeout(() => freshnessController.abort(), PRE_RESTART_CHECK_TIMEOUT_MS)
    : undefined;
  freshnessTimer?.unref?.();

  let restoreFeed: (() => void) | undefined;
  let canReuseStaged = false;
  let canFallbackToStaged = fallbackEligible;
  const fallbackSuppression = { emitted: false };
  try {
    let result: UpdateCheckOutcome;
    try {
      const settings = await raceWithAbort(
        reconcileAndPersist(escalationStateDir, storedSettings, freshnessController?.signal),
        freshnessController?.signal,
      );
      applyUpdaterPolicy(settings);
      configureFeed(settings);
      const staleStaged = stagedBuildIsStale(settings);
      if (staleStaged) discardStagedBuild();
      canReuseStaged = stagedInCurrentProcess && hasStagedBuild() && !staleStaged;
      canFallbackToStaged = canReuseStaged && !(confirmedVersion !== undefined && supersedesStagedBuild(confirmedVersion));
      if (!canFallbackToStaged) clearTimeout(freshnessTimer);
      autoUpdater.autoDownload = false;
      applyInstallOnQuitPolicy();

      const discoverySignal = canFallbackToStaged ? freshnessController?.signal : undefined;
      restoreFeed = await raceWithAbort(
        configureDirectPrereleaseFeed(settings, discoverySignal),
        discoverySignal,
      );
      const checkTimeoutMs = canFallbackToStaged && freshnessDeadlineAt !== undefined
        ? freshnessDeadlineAt - Date.now()
        : UPDATE_CHECK_TIMEOUT_MS;
      if (canFallbackToStaged && (discoverySignal?.aborted || checkTimeoutMs <= 0)) {
        throw new AoError("UPDATE_CHECK_TIMEOUT", UPDATE_CHECK_TIMEOUT_MESSAGE);
      }
      suppressFallbackCheckError = canFallbackToStaged ? fallbackSuppression : undefined;
      result = await checkForUpdatesWithDeadline(checkTimeoutMs);
    } catch (err) {
      if (!canFallbackToStaged) throw err;
      if (!fallbackSuppression.emitted) emitUpdateFailure(err);
      recordUpdateDiagnostic("restart-check-fallback", { stagedVersion }, err);
      broadcast(stagedDownloadedStatus());
      return undefined;
    } finally {
      clearTimeout(freshnessTimer);
      suppressFallbackCheckError = undefined;
    }

    if (result?.isUpdateAvailable === true && result.updateInfo?.version) {
      const latestVersion = result.updateInfo.version;
      const latestNotes = normalizeReleaseNotes(result.updateInfo.releaseNotes) ?? directFeedReleaseNotes;
      const olderThanStaged =
        hasStagedBuild() && stagedVersion !== undefined &&
        semver.valid(latestVersion) !== null && semver.valid(stagedVersion) !== null &&
        semver.lt(latestVersion, stagedVersion);
      if (olderThanStaged && !canReuseStaged) {
        throw new AoError("UPDATE_TARGET_UNAVAILABLE", "The update is no longer available on the selected channel. Check for updates and try again.");
      }
      if (!canReuseStaged || supersedesStagedBuild(latestVersion)) {
        if (confirmedVersion !== undefined && latestVersion !== confirmedVersion) {
          offeredReleaseNotes = latestNotes ?? offeredReleaseNotes;
          broadcastAvailable(latestVersion);
          return { state: "confirmation-required", version: latestVersion, releaseNotes: latestNotes };
        }
        if (stagingDiskShortfall) throw stagingDiskShortfall.error;
        activeUpdaterPhase = "download";
        pendingUpdateVersion = latestVersion;
        const token = new CancellationToken();
        activeDownloadCancellation = token;
        broadcastUpdaterStatus({ state: "downloading", version: latestVersion });
        armDownloadStallWatchdog();
        try {
          await autoUpdater.downloadUpdate(token);
        } catch (err) {
          stagedInCurrentProcess = false;
          nativeReadyVersion = undefined;
          if (downloadStalled || (lastStatus.state === "error" && lastStatus.message === "Download stopped responding. Try again.")) {
            downloadStalled = false;
            throw new AoError("UPDATE_DOWNLOAD_STALLED", "Download stopped responding. Try again.");
          }
          throw err;
        } finally {
          clearDownloadStallWatchdog();
        }
        if (
          !stagedInCurrentProcess ||
          stagedVersion !== latestVersion ||
          (requestedChannelChange && stagedBuildIsStale(requestedChannelChange.settings))
        ) {
          throw new AoError("UPDATE_TARGET_UNAVAILABLE", "The update is no longer ready to install on the selected channel. Check for updates again.");
        }
        return undefined;
      }
      refreshStagedReleaseNotes(latestVersion, result.updateInfo.releaseNotes);
    } else if (!canFallbackToStaged) {
      throw new AoError("UPDATE_TARGET_UNAVAILABLE", "The update is no longer available on the selected channel. Check for updates and try again.");
    }
    if (lastStatus.state === "checking") broadcastCompletedCheck(stagedDownloadedStatus(), true);
    return undefined;
  } finally {
    restoreFeed?.();
  }
}

// ensureUpdatePrefs writes the first-run defaults once, without asking, when no
// settings file exists: automatic downloads on, Stable channel. Both are changed
// in Settings > Updates. A Nightly build stays on Nightly so it is never offered
// Stable behind the user's back (#4954). Saved settings are never touched.
export async function ensureUpdatePrefs(stateDir: string): Promise<void> {
  if (existsSync(path.join(stateDir, UPDATE_SETTINGS_FILE_NAME))) return;
  const installedNightly = installedUpdateChannel() === "nightly";
  await writeUpdateSettings(stateDir, {
    enabled: true,
    channel: installedNightly ? "nightly" : "latest",
    nightlyAck: installedNightly,
    feature: null,
  });
}
