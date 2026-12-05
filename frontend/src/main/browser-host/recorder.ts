import path from "node:path";

import {
  screencastHub,
  type ScreencastDebugger,
  type ScreencastLease,
} from "../browser-screencast-hub";
import type { EncodedRecording, RecordedFrame } from "./recording-gif";
import type { BrowserEntry, BrowserSessionEntry } from "./types";
import { browserError } from "./utils";

// Records the agent's Browser panel tab as a GIF. It holds a lease on the tab's
// one screencast (shared with the keepalive and the phone stream), keeps the
// newest frame, and every 1/fps seconds keeps it if the page changed. Frames
// stay JPEG in a bounded ring until the recording stops; they are blanked
// while focus is in a password-like field or a saved login is being filled.

export const RECORDING_LIMITS = {
  fps: { min: 2, max: 10, default: 8 },
  maxSeconds: { min: 1, max: 60, default: 30 },
  width: { min: 320, max: 1280, default: 960 },
  maxFrames: 600,
  maxRingBytes: 48 * 1024 * 1024,
  maxGifBytes: 8 * 1024 * 1024,
} as const;

// A frame kept just before focus reached a sensitive field can already show
// its first typed character; screencast frames trail the page slightly.
export const SENSITIVE_LOOKBACK_MS = 200;
// A saved-login fill's text settles (and autofill styling fades) after it returns.
export const SECRET_FILL_HOLD_MS = 3_000;

export type RecordingStopReason = "stop" | "duration" | "frames" | "tab-closed" | "session-ended";

export type RecordingState = {
  active: boolean;
  startedAt: number;
  maxSeconds: number;
};

export type RecorderDeps = {
  now?: () => number;
  // Attaches the debugger and keeps the tab drawing while it is out of sight.
  prepare: (session: BrowserSessionEntry, entry: BrowserEntry) => Promise<void>;
  // Whether focus is in a field whose typed text must not be recorded.
  sensitiveFocus: (entry: BrowserEntry) => Promise<boolean>;
  encode: (frames: RecordedFrame[], options: { maxWidth: number; maxBytes: number; endAt: number }) => Promise<EncodedRecording>;
  writeFile: (filePath: string, data: Uint8Array) => Promise<void>;
  // The panel's Recording indicator, background throttling and idle release follow this.
  onChange: (session: BrowserSessionEntry, state: RecordingState | undefined) => void;
};

type Options = { fps: number; maxSeconds: number; width: number };

class Recording {
  readonly startedAt: number;
  entry: BrowserEntry;
  frames: RecordedFrame[] = [];
  stoppedBy?: RecordingStopReason;
  endedAt?: number;
  encoded?: Promise<EncodedRecording>;
  trimmed = false;
  private ringBytes = 0;
  private latest?: string;
  private lastKept?: string;
  private lease?: ScreencastLease;
  private tick?: ReturnType<typeof setInterval>;
  private deadline?: ReturnType<typeof setTimeout>;
  private probing = false;
  // When the focus check in flight was started; undefined when none is.
  private probingSince?: number;
  private sensitive = false;
  // When the agent moved to the current tab: a check of this tab never
  // reaches back to frames of the one it left.
  private entrySince = 0;
  private secretFills = 0;
  private secretUntil = 0;
  private generation = 0;
  // Each tab's `destroyed` listener, removed when the recording ends so a
  // long-lived tab does not keep finished recordings alive.
  private readonly watched = new Map<BrowserEntry, () => void>();

  constructor(
    readonly session: BrowserSessionEntry,
    entry: BrowserEntry,
    readonly options: Options,
    private readonly deps: RecorderDeps,
    private readonly now: () => number,
  ) {
    this.entry = entry;
    this.startedAt = now();
  }

  get active(): boolean {
    return this.stoppedBy === undefined;
  }

  async start(): Promise<void> {
    await this.attach(this.entry);
    // Stopped (panel Stop, tab closed) while the tab was being prepared.
    if (!this.active) return;
    this.tick = setInterval(() => void this.sample(), Math.round(1_000 / this.options.fps));
    this.tick.unref?.();
    this.deadline = setTimeout(() => this.finish("duration"), this.options.maxSeconds * 1_000);
    this.deadline.unref?.();
  }

  // The agent moved to another tab of the session: record that one from now on.
  // Until a focus check of the new tab answers, its frames are hidden. A
  // failed attach leaves no lease, so the next follow() retries it.
  async follow(entry: BrowserEntry): Promise<void> {
    if (!this.active || (entry === this.entry && this.lease)) return;
    this.detach();
    this.entry = entry;
    this.latest = undefined;
    this.sensitive = true;
    this.entrySince = this.now();
    await this.attach(entry);
    void this.probe(this.now());
  }

  noteSecretFill(phase: "start" | "end"): void {
    if (!this.active) return;
    if (phase === "start") {
      this.secretFills++;
      this.hideSince(this.now() - SENSITIVE_LOOKBACK_MS);
      return;
    }
    this.secretFills = Math.max(0, this.secretFills - 1);
    this.secretUntil = this.now() + SECRET_FILL_HOLD_MS;
  }

  finish(reason: RecordingStopReason): void {
    if (!this.active) return;
    this.stoppedBy = reason;
    this.endedAt = this.now();
    // A focus check still running would have its answer dropped: hide what
    // it covers rather than risk encoding a sensitive field.
    if (this.probingSince !== undefined) this.hideSince(this.probingSince - SENSITIVE_LOOKBACK_MS);
    if (this.tick) clearInterval(this.tick);
    if (this.deadline) clearTimeout(this.deadline);
    this.tick = undefined;
    this.deadline = undefined;
    this.detach();
    for (const [entry, onDestroyed] of this.watched) entry.view.webContents.removeListener?.("destroyed", onDestroyed);
    this.watched.clear();
    this.deps.onChange(this.session, undefined);
    // Encode now, so an auto-stopped recording keeps one GIF, not its frames.
    const frames = this.frames;
    this.encoded = this.deps.encode(frames, {
      maxWidth: this.options.width,
      maxBytes: RECORDING_LIMITS.maxGifBytes,
      endAt: this.endedAt,
    });
    this.encoded.then(
      () => {
        this.frames = [];
      },
      () => undefined,
    );
  }

  status(): Record<string, unknown> {
    const end = this.endedAt ?? this.now();
    return {
      recording: this.active,
      tabId: this.entry.tabId,
      fps: this.options.fps,
      maxSeconds: this.options.maxSeconds,
      width: this.options.width,
      elapsedSeconds: Math.round((end - this.startedAt) / 100) / 10,
      frames: this.frames.length,
      ...(this.stoppedBy ? { stoppedBy: this.stoppedBy, unsaved: true } : {}),
    };
  }

  private async attach(entry: BrowserEntry): Promise<void> {
    await this.deps.prepare(this.session, entry);
    if (!this.active || this.entry !== entry) return;
    const debug = entry.view.webContents.debugger as ScreencastDebugger | undefined;
    if (!debug) throw browserError("BROWSER_TARGET_UNAVAILABLE", "Browser debugger is unavailable");
    const generation = ++this.generation;
    const height = Math.round(this.options.width * 0.75);
    const lease = screencastHub(debug).acquire(
      { format: "jpeg", quality: 70, maxWidth: this.options.width, maxHeight: height },
      (frame) => {
        if (this.active && generation === this.generation && frame.data) this.latest = frame.data;
      },
    );
    // Two attaches of one tab can overlap (start, then a follow): the later
    // lease replaces the earlier, which must not keep the screencast running.
    const superseded = this.lease;
    this.lease = lease;
    if (superseded) void superseded.release();
    if (!this.watched.has(entry)) {
      const onDestroyed = () => {
        if (this.entry === entry) this.finish("tab-closed");
      };
      this.watched.set(entry, onDestroyed);
      entry.view.webContents.on("destroyed", onDestroyed);
    }
    try {
      await lease.ready;
    } catch (error) {
      // A later follow() may already hold its own lease: release only ours.
      if (this.lease === lease) this.detach();
      else void lease.release();
      throw error;
    }
  }

  private detach(): void {
    this.generation++;
    const lease = this.lease;
    this.lease = undefined;
    void lease?.release();
  }

  private async sample(): Promise<void> {
    const data = this.latest;
    if (!this.active || !data || data === this.lastKept) return;
    this.lastKept = data;
    const at = this.now();
    const frame: RecordedFrame = {
      jpeg: Buffer.from(data, "base64"),
      at,
      hidden: this.sensitive || this.secretFills > 0 || at < this.secretUntil,
    };
    this.frames.push(frame);
    this.ringBytes += frame.jpeg.byteLength;
    while (this.ringBytes > RECORDING_LIMITS.maxRingBytes && this.frames.length > 1) {
      this.ringBytes -= this.frames.shift()!.jpeg.byteLength;
      this.trimmed = true;
    }
    if (this.frames.length >= RECORDING_LIMITS.maxFrames) {
      this.finish("frames");
      return;
    }
    await this.probe(at);
  }

  // One focus probe at a time; its answer covers the frame that started it,
  // the ones just before it, and every frame until the next answer. A check
  // that fails counts as sensitive. An answer about a tab the agent has since
  // left still hides that tab's frames, then the current tab is checked.
  private async probe(at: number): Promise<void> {
    if (this.probing) return;
    this.probing = true;
    this.probingSince = at;
    const entry = this.entry;
    let sensitive: boolean;
    try {
      sensitive = await this.deps.sensitiveFocus(entry).catch(() => true);
    } finally {
      this.probing = false;
      this.probingSince = undefined;
    }
    if (!this.active) return;
    if (this.entry !== entry) {
      // The left tab's frames still take its answer; the current tab's state
      // waits for its own check (its frames stay hidden until then).
      if (sensitive) this.hideSince(at - SENSITIVE_LOOKBACK_MS);
      await this.probe(this.now());
      return;
    }
    this.sensitive = sensitive;
    if (sensitive) this.hideSince(Math.max(at - SENSITIVE_LOOKBACK_MS, this.entrySince));
  }

  private hideSince(since: number): void {
    for (let index = this.frames.length - 1; index >= 0 && this.frames[index].at >= since; index--)
      this.frames[index].hidden = true;
  }
}

function intOption(raw: unknown, limits: { min: number; max: number; default: number }, name: string): number {
  if (raw === undefined || raw === null) return limits.default;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(value) || value < limits.min || value > limits.max)
    throw browserError("INVALID_ARGUMENT", `${name} must be a whole number from ${limits.min} to ${limits.max}`);
  return value;
}

export function createRecorder(deps: RecorderDeps) {
  const now = deps.now ?? Date.now;
  const recordings = new WeakMap<BrowserSessionEntry, Recording>();

  const start = async (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const existing = recordings.get(session);
    if (existing?.active) throw browserError("BROWSER_RECORD_ACTIVE", "A recording is already running; stop it first");
    if (existing)
      throw browserError(
        "BROWSER_RECORD_UNSAVED",
        `The last recording stopped (${existing.stoppedBy}) and is not saved yet; stop it to save it first`,
      );
    // A viewer tab mirrors another browser's page; it is not the agent's own.
    if (entry.agentTab !== undefined)
      throw browserError("BROWSER_TARGET_MISMATCH", `Browser recording could not target Orchestrator tab ${entry.tabId}`);
    const options: Options = {
      fps: intOption(args.fps, RECORDING_LIMITS.fps, "fps"),
      maxSeconds: intOption(args.maxSeconds, RECORDING_LIMITS.maxSeconds, "maxSeconds"),
      width: intOption(args.width, RECORDING_LIMITS.width, "width"),
    };
    const recording = new Recording(session, entry, options, deps, now);
    recordings.set(session, recording);
    deps.onChange(session, { active: true, startedAt: recording.startedAt, maxSeconds: options.maxSeconds });
    try {
      await recording.start();
    } catch (error) {
      recording.finish("stop");
      if (recordings.get(session) === recording) recordings.delete(session);
      throw error;
    }
    return recording.status();
  };

  const stop = async (session: BrowserSessionEntry, outputPath: unknown): Promise<Record<string, unknown>> => {
    const recording = recordings.get(session);
    if (!recording) return { recording: false };
    if (typeof outputPath !== "string" || !path.isAbsolute(outputPath) || path.extname(outputPath) !== ".gif")
      throw browserError("INVALID_ARGUMENT", "outputPath must be an absolute .gif path");
    recording.finish("stop");
    let encoded: EncodedRecording;
    try {
      encoded = await recording.encoded!;
    } catch (error) {
      // A recording that cannot be encoded is dropped, not retried forever.
      if (recordings.get(session) === recording) recordings.delete(session);
      throw error;
    }
    // Kept until the file is written, so a failed save can be retried.
    await deps.writeFile(outputPath, encoded.data);
    if (recordings.get(session) === recording) recordings.delete(session);
    return {
      recording: false,
      path: outputPath,
      bytes: encoded.data.byteLength,
      frames: encoded.frames,
      width: encoded.width,
      height: encoded.height,
      durationMs: (recording.endedAt ?? now()) - recording.startedAt,
      stoppedBy: recording.stoppedBy,
      redactedFrames: encoded.redactedFrames,
      ...(recording.trimmed ? { trimmed: true } : {}),
    };
  };

  return {
    start,
    stop,
    status: (session: BrowserSessionEntry): Record<string, unknown> =>
      recordings.get(session)?.status() ?? { recording: false },
    isActive: (session: BrowserSessionEntry): boolean => recordings.get(session)?.active === true,
    follow: async (session: BrowserSessionEntry, entry: BrowserEntry): Promise<void> => {
      await recordings.get(session)?.follow(entry);
    },
    noteSecretFill: (session: BrowserSessionEntry, phase: "start" | "end"): void => {
      recordings.get(session)?.noteSecretFill(phase);
    },
    end: (session: BrowserSessionEntry, reason: RecordingStopReason): void => {
      recordings.get(session)?.finish(reason);
    },
  };
}

export type Recorder = ReturnType<typeof createRecorder>;

// True when focus (through open shadow roots and same-origin frames) is in a
// password, one-time-code or card field. Read in its own isolated world, so
// the page sees no script; a focused cross-origin frame cannot be read.
export const SENSITIVE_FOCUS_SCRIPT = `(() => {
  let el = document.activeElement;
  for (let depth = 0; el && depth < 8; depth++) {
    if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
    if (el.tagName === "IFRAME") {
      let inner = null;
      try { inner = el.contentDocument && el.contentDocument.activeElement; } catch (_) {}
      if (!inner) break;
      el = inner;
      continue;
    }
    break;
  }
  if (!el || el.tagName !== "INPUT") return false;
  const type = String(el.type || "").toLowerCase();
  const autocomplete = String(el.getAttribute("autocomplete") || "").toLowerCase();
  return type === "password" || /(^|\\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)/.test(autocomplete);
})()`;

export const RECORDING_FOCUS_WORLD_ID = 1014;
