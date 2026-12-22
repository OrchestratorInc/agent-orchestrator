import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { app, ipcMain, type WebContents } from "electron";
import type { DictationAuthorization, DictationEvent, DictationMessage } from "../shared/dictation";

/** A plain BCP-47 tag; anything else is dropped rather than passed to the helper. */
const languageTag = /^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*$/;

/** The helper's arguments for a start request; exported for its test. */
export function dictationHelperArgs(options?: unknown): string[] {
	const args: string[] = [];
	const parsed = typeof options === "object" && options !== null ? (options as { onDeviceOnly?: unknown; language?: unknown }) : {};
	if (parsed.onDeviceOnly === true) args.push("--on-device-only");
	const language = typeof parsed.language === "string" ? parsed.language.trim() : "";
	if (language && language.length <= 35 && languageTag.test(language)) args.push("--language", language);
	return args;
}

// One dictation at a time, run by the native helper and streamed to the surface
// that started it: the shell renderer, or a browser page's annotation composer
// (see `isAllowedSender`). Returns `stop`, which finishes a running dictation
// and keeps its text.
export function registerDictationIpc(
	helperPath: string,
	isAllowedSender: (sender: WebContents) => boolean,
): { stop(): void } {
	let helper: ChildProcess | null = null;
	let owner: WebContents | null = null;
	/** The run number the owner gave for the running dictation. */
	let ownerRun = 0;
	const watched = new WeakSet<WebContents>();
	const stop = () => {
		helper?.stdin?.write("stop\n");
	};
	const cancel = () => {
		helper?.stdin?.write("cancel\n");
		helper = null;
		owner = null;
	};
	app.on("will-quit", () => helper?.kill());

	// Asking macOS for access shows its system prompts, which take focus from the
	// app window, and losing focus stops dictation (see main.ts). So the asking is
	// done by a helper of its own that nothing else can stop, one process for both
	// prompts, before any dictation starts. Granted access is remembered for the
	// session; macOS itself never asks again once the user has answered.
	let authorized = false;
	let authorizing: Promise<DictationAuthorization> | null = null;
	const authorize = (): Promise<DictationAuthorization> =>
		authorized
			? Promise.resolve({ granted: true })
			: (authorizing ??= new Promise<DictationAuthorization>((resolve) => {
					const child = spawn(helperPath, ["--authorize"], { stdio: ["ignore", "pipe", "ignore"] });
					let answer: DictationAuthorization | undefined;
					createInterface({ input: child.stdout! }).on("line", (line) => {
						try {
							const message = JSON.parse(line) as { type?: string; granted?: boolean; message?: string };
							if (message.type === "authorization")
								answer = { granted: message.granted === true, message: message.message };
						} catch {
							// Not a protocol line.
						}
					});
					const onQuit = () => child.kill();
					app.once("will-quit", onQuit);
					const timeout = setTimeout(() => child.kill(), 180_000);
					child.on("error", () => {
						clearTimeout(timeout);
						app.off("will-quit", onQuit);
						resolve({ granted: false, message: "Dictation is not available." });
					});
					child.on("close", () => {
						clearTimeout(timeout);
						app.off("will-quit", onQuit);
						const result = answer ?? {
							granted: false,
							message: "Could not check microphone and speech recognition access.",
						};
						if (result.granted) authorized = true;
						resolve(result);
					});
				}).finally(() => {
					authorizing = null;
				}));

	ipcMain.handle("dictation:authorize", (event): Promise<DictationAuthorization> | DictationAuthorization => {
		if (!isAllowedSender(event.sender)) return { granted: false };
		if (process.platform !== "darwin") return { granted: true };
		return authorize();
	});

	// A surface that closes, crashes or leaves its page mid-dictation cannot
	// cancel; stop listening for it.
	const watch = (sender: WebContents) => {
		if (watched.has(sender)) return;
		watched.add(sender);
		const release = () => {
			if (owner === sender) cancel();
		};
		sender.once("destroyed", release);
		sender.on("render-process-gone", release);
		sender.on("did-navigate", release);
	};

	// Resolves to whether the dictation started, so a refused surface does not
	// wait for events that never come.
	ipcMain.handle("dictation:start", (event, run: unknown, options?: unknown): boolean => {
		if (process.platform !== "darwin" || !isAllowedSender(event.sender)) return false;
		const sender = event.sender;
		const runId = typeof run === "number" && Number.isSafeInteger(run) ? run : 0;
		const tinyAsrRaw =
			typeof options === "object" && options !== null ? (options as { tinyAsrModelPath?: unknown }).tinyAsrModelPath : undefined;
		let tinyAsrModelPath: string | undefined;
		if (typeof tinyAsrRaw === "string" && tinyAsrRaw.length > 0 && tinyAsrRaw.length <= 4096 && isAbsolute(tinyAsrRaw) && !/[\0\r\n]/.test(tinyAsrRaw)) {
			try {
				if (statSync(tinyAsrRaw).isDirectory()) tinyAsrModelPath = tinyAsrRaw;
			} catch {
				// Fall through with no path: a supplied-but-invalid path refuses below.
			}
		}
		if (tinyAsrRaw !== undefined && !tinyAsrModelPath) return false;
		// The runner is a separate user-installed program (GPL-3.0 TinyASR is
		// never linked into or shipped with this Apache-2.0 app); the daemon
		// sends its expected path, and the helper also honours AO_TINYASR_BIN.
		const tinyAsrRunnerRaw =
			typeof options === "object" && options !== null ? (options as { tinyAsrRunnerPath?: unknown }).tinyAsrRunnerPath : undefined;
		let tinyAsrRunnerPath: string | undefined;
		if (typeof tinyAsrRunnerRaw === "string" && tinyAsrRunnerRaw.length > 0 && tinyAsrRunnerRaw.length <= 4096 && isAbsolute(tinyAsrRunnerRaw) && !/[\0\r\n]/.test(tinyAsrRunnerRaw)) {
			try {
				const stat = statSync(tinyAsrRunnerRaw);
				if (stat.isFile() && (stat.mode & 0o111) !== 0) tinyAsrRunnerPath = tinyAsrRunnerRaw;
			} catch {
				// Fall through with no path: helper fails pre-listening and dictation falls back to Apple.
			}
		}
		if (tinyAsrRunnerRaw !== undefined && tinyAsrModelPath && !tinyAsrRunnerPath) return false;
		if (tinyAsrRunnerPath) {
			// The runner is the daemon-reported external component, not any
			// executable a surface names: pin it to AO_TINYASR_BIN when set,
			// else to the conventional <...>/tinyasr/ao-tinyasr location.
			const expectedRunner = process.env.AO_TINYASR_BIN;
			const pinned =
				(expectedRunner !== undefined && tinyAsrRunnerPath === expectedRunner) ||
				/(^|\/)tinyasr\/ao-tinyasr$/.test(tinyAsrRunnerPath);
			if (!pinned) return false;
		}
		const previous = helper;
		// Another surface's dictation ends here; tell it, since the helper it was
		// listening to goes quiet. Within one renderer the new owner ends the old one.
		if (previous && owner && owner !== sender && !owner.isDestroyed())
			owner.send("dictation:event", { type: "superseded", run: ownerRun } satisfies DictationMessage);
		const child = spawn(
			helperPath,
			tinyAsrModelPath
				? ["--tinyasr", tinyAsrModelPath, ...(tinyAsrRunnerPath ? ["--tinyasr-bin", tinyAsrRunnerPath] : [])]
				: dictationHelperArgs(options),
			{ stdio: ["pipe", "pipe", "ignore"] },
		);
		helper = child;
		owner = sender;
		ownerRun = runId;
		watch(sender);
		// A helper that was replaced or cancelled is still shutting down; its
		// events, exit included, belong to a dictation that already ended.
		const send = (message: DictationEvent) => {
			if (helper === child && !sender.isDestroyed()) sender.send("dictation:event", { ...message, run: runId } satisfies DictationMessage);
		};
		previous?.kill();
		// A stop written while the helper is exiting would otherwise throw EPIPE in main.
		child.stdin?.on("error", () => undefined);
		createInterface({ input: child.stdout! }).on("line", (line) => {
			try {
				const event = JSON.parse(line) as DictationEvent;
				if (helper === child && event.type === "error") authorized = false;
				send(event);
			} catch {
				// Not a protocol line.
			}
		});
		child.on("error", () => send({ type: "error", message: "Dictation is not available." }));
		// "close", not "exit": exit can arrive before the last stdout lines, so the
		// renderer would hear "exit" ahead of the helper's final "end".
		child.on("close", () => {
			send({ type: "exit" });
			if (helper === child) {
				helper = null;
				owner = null;
			}
		});
		return true;
	});

	// Only the surface that started the running dictation may stop or cancel it.
	ipcMain.handle("dictation:stop", (event) => {
		if (event.sender === owner) stop();
	});

	ipcMain.handle("dictation:cancel", (event) => {
		if (event.sender === owner) cancel();
	});

	return { stop };
}
