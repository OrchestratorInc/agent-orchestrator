import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DictationEvent } from "../../../shared/dictation";
import { acceptCloudDictation, setDictationSource } from "../../lib/dictation-preferences";
import { useCloudDictation, type CloudDictationSession } from "./useCloudDictation";
import { useDictation } from "./useDictation";

const sound = vi.hoisted(() => ({ play: vi.fn() }));
vi.mock("../../lib/dictation-sound", () => ({ playDictationSound: sound.play }));

const bridge = vi.hoisted(() => ({
	listeners: new Set<(event: DictationEvent) => void>(),
	start: vi.fn(async () => undefined),
	stop: vi.fn(async () => undefined),
	cancel: vi.fn(async () => undefined),
}));
vi.mock("../../lib/dictation-client", () => ({
	dictationClient: {
		start: bridge.start,
		stop: bridge.stop,
		cancel: bridge.cancel,
		onEvent: (listener: (event: DictationEvent) => void) => {
			bridge.listeners.add(listener);
			return () => bridge.listeners.delete(listener);
		},
	},
}));

function emit(event: DictationEvent) {
	act(() => {
		for (const listener of bridge.listeners) listener(event);
	});
}

beforeEach(() => {
	vi.clearAllMocks();
});
afterEach(() => {
	cleanup();
	bridge.listeners.clear();
});

function record() {
	const target = { onText: vi.fn(), onEnd: vi.fn() };
	const hook = renderHook(({ ownerKey }) => useDictation({ ...target, ownerKey }), {
		initialProps: { ownerKey: "chat-a" },
	});
	act(() => hook.result.current.toggle());
	emit({ type: "listening" });
	return { ...hook, target };
}

function finish(dictation: ReturnType<typeof useDictation>): Promise<boolean> | null {
	let completion: Promise<boolean> | null = null;
	act(() => {
		completion = dictation.finish();
	});
	return completion;
}

describe("dictation completion before submission", () => {
	it("leaves ordinary submission synchronous when no recording is active", () => {
		const { result } = renderHook(() => useDictation({ onText: vi.fn(), onEnd: vi.fn() }));
		expect(result.current.finish()).toBeNull();
		expect(bridge.stop).not.toHaveBeenCalled();
	});

	it("streams interim words into the composer, then replaces them with the final wording", () => {
		const { target } = record();
		emit({ type: "text", text: "change for" });
		expect(target.onText).toHaveBeenLastCalledWith("change for");
		emit({ type: "text", text: "change forty" });
		expect(target.onText).toHaveBeenLastCalledWith("change forty");
		emit({ type: "end", text: "Change 42." });
		expect(target.onText).toHaveBeenLastCalledWith("Change 42.");
	});

	it("waits through interim results and delivers the final text before allowing send", async () => {
		const { result, target } = record();
		emit({ type: "text", text: "change forty" });
		const submit = vi.fn();
		const completion = finish(result.current);
		const sent = completion?.then((completed) => {
			if (completed) submit(target.onText.mock.lastCall?.[0]);
		});
		await act(async () => {
			await Promise.resolve();
		});
		expect(submit).not.toHaveBeenCalled();
		emit({ type: "text", text: "change forty two" });
		expect(submit).not.toHaveBeenCalled();
		emit({ type: "end", text: "Change 42." });
		await sent;
		expect(submit).toHaveBeenCalledExactlyOnceWith("Change 42.");
		expect(target.onEnd).toHaveBeenCalledWith(true);
	});

	it("requests native stop once when several callers await finalization", async () => {
		const { result } = record();
		const completions = [finish(result.current), finish(result.current)];
		expect(bridge.stop).toHaveBeenCalledTimes(1);
		emit({ type: "end", text: "Done." });
		await expect(Promise.all(completions)).resolves.toEqual([true, true]);
	});

	it.each<DictationEvent>([{ type: "error", message: "Microphone disconnected." }, { type: "exit" }, { type: "superseded" }])(
		"preserves draft text but cancels send after $type",
		async (event) => {
			const { result, target } = record();
			emit({ type: "text", text: "first" });
			emit({ type: "text", text: "latest words" });
			let completion: Promise<boolean> | null = null;
			act(() => { completion = result.current.finish("send"); });
			emit(event);
			emit({ type: "end", text: "stale final" });
			await expect(completion).resolves.toBe(false);
			expect(target.onText).toHaveBeenLastCalledWith("latest words");
			expect(result.current.error).toContain("Your message wasn’t sent");
			expect(target.onEnd).toHaveBeenCalledWith(true);
		},
	);

	it("cancels a queued send when typing takes over", async () => {
		const { result } = record();
		const completion = finish(result.current);
		act(() => result.current.detach());
		emit({ type: "end", text: "Late result" });
		await expect(completion).resolves.toBe(false);
	});

	it("cancels a queued send when the composer unmounts", async () => {
		const { result, unmount } = record();
		const completion = finish(result.current);
		unmount();
		await expect(completion).resolves.toBe(false);
		expect(bridge.cancel).toHaveBeenCalledTimes(1);
	});

	it("cancels a queued send when the same composer changes chats", async () => {
		const { result, rerender, target } = record();
		const completion = finish(result.current);
		rerender({ ownerKey: "chat-b" });
		await expect(completion).resolves.toBe(false);
		expect(result.current.phase).toBe("idle");
		expect(target.onEnd).toHaveBeenCalledWith(true);
	});

	it("cancels the old send when another composer starts recording", async () => {
		const first = record();
		const completion = finish(first.result.current);
		record();
		await expect(completion).resolves.toBe(false);
	});

	it("settles a queued send when stopping through IPC fails", async () => {
		const { result } = record();
		bridge.stop.mockRejectedValueOnce(new Error("IPC disconnected"));
		const completion = finish(result.current);
		await act(async () => {
			await completion;
		});
		await expect(completion).resolves.toBe(false);
		expect(result.current.error).toBe("Could not finish dictation.");
	});
});

describe("dictation sounds", () => {
	it("invites speech only once the microphone is live, and says when the engine is still loading", () => {
		const { result } = renderHook(() => useDictation({ onText: vi.fn(), onEnd: vi.fn() }));
		act(() => result.current.toggle());
		expect(result.current.stage).toBe("starting");
		expect(sound.play).not.toHaveBeenCalled();
		emit({ type: "listening" });
		expect(sound.play).toHaveBeenCalledExactlyOnceWith("on");
		emit({ type: "engine", ready: false });
		expect(result.current.stage).toBe("loading");
		expect(result.current.phase).toBe("listening");
		emit({ type: "engine", ready: true });
		expect(result.current.stage).toBe("listening");
	});

	it("plays the closing click only after the microphone has been released", async () => {
		const { result } = record();
		sound.play.mockClear();
		let release!: () => void;
		bridge.stop.mockImplementationOnce(() => new Promise<undefined>((resolve) => (release = () => resolve(undefined))));
		act(() => result.current.toggle());
		expect(sound.play).not.toHaveBeenCalled();
		await act(async () => release());
		expect(sound.play).toHaveBeenCalledExactlyOnceWith("off");
	});

	it("plays the closing click when Escape cancels, and stays silent if the microphone fails to start", async () => {
		record();
		sound.play.mockClear();
		act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
		expect(sound.play).toHaveBeenCalledExactlyOnceWith("off");
		cleanup();
		bridge.listeners.clear();
		sound.play.mockClear();
		bridge.start.mockRejectedValueOnce(new Error("No microphone"));
		const failing = renderHook(() => useDictation({ onText: vi.fn(), onEnd: vi.fn() }));
		await act(async () => failing.result.current.toggle());
		expect(sound.play).not.toHaveBeenCalled();
	});
});

it("leaves the first Escape to a dialog opened above the composer", () => {
	const { target } = record();
	const dialog = document.createElement("div");
	dialog.setAttribute("role", "dialog");
	dialog.setAttribute("data-state", "open");
	document.body.append(dialog);
	act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
	expect(target.onEnd).not.toHaveBeenCalled();
	dialog.remove();
	act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
	expect(target.onEnd).toHaveBeenCalledWith(false);
});

it("Escape discards dictation and cancels a queued send", async () => {
	const { result, target } = record();
	emit({ type: "text", text: "Discard this" });
	const completion = finish(result.current);
	act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
	await expect(completion).resolves.toBe(false);
	expect(target.onEnd).toHaveBeenLastCalledWith(false);
	expect(bridge.cancel).toHaveBeenCalled();
});

describe("handing dictation from one composer to another", () => {
	it("lets the recording finish and deliver its words before the next composer starts", async () => {
		const first = record();
		const secondTarget = { onText: vi.fn(), onEnd: vi.fn() };
		const second = renderHook(() => useDictation({ ...secondTarget, ownerKey: "chat-b" }));
		bridge.start.mockClear();
		act(() => second.result.current.toggle());
		// The first recording is told to finish; the second waits for it instead of cutting it off.
		expect(bridge.stop).toHaveBeenCalledTimes(1);
		expect(bridge.start).not.toHaveBeenCalled();
		await act(async () => {
			for (const listener of [...bridge.listeners]) listener({ type: "end", text: "First composer's words." });
		});
		expect(first.target.onText).toHaveBeenCalledExactlyOnceWith("First composer's words.");
		expect(first.target.onEnd).toHaveBeenCalledWith(true);
		expect(bridge.start).toHaveBeenCalledTimes(1);
	});

	it("lets Escape cancel a start that is still waiting for another composer", async () => {
		record();
		const second = renderHook(() => useDictation({ onText: vi.fn(), onEnd: vi.fn(), ownerKey: "chat-b" }));
		bridge.start.mockClear();
		act(() => second.result.current.toggle());
		expect(second.result.current.phase).toBe("starting");
		act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
		expect(second.result.current.phase).toBe("idle");
		await act(async () => {
			for (const listener of [...bridge.listeners]) listener({ type: "end", text: "ignored" });
		});
		expect(bridge.start).not.toHaveBeenCalled();
	});

	it("ignores the timer of a handoff that was cancelled when a newer one has started", async () => {
		vi.useFakeTimers();
		try {
			record();
			const second = renderHook(() => useDictation({ onText: vi.fn(), onEnd: vi.fn(), ownerKey: "chat-b" }));
			bridge.start.mockClear();
			act(() => second.result.current.toggle());
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1000);
			});
			act(() => second.result.current.toggle());
			expect(second.result.current.phase).toBe("idle");
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1000);
			});
			act(() => second.result.current.toggle());
			// The first handoff's timer would fire here, but the second one is the one waiting now.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(6000);
			});
			expect(bridge.start).not.toHaveBeenCalled();
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
			expect(bridge.start).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not wait forever for a recording that never finishes", async () => {
		vi.useFakeTimers();
		try {
			const first = record();
			const second = renderHook(() => useDictation({ onText: vi.fn(), onEnd: vi.fn(), ownerKey: "chat-b" }));
			bridge.start.mockClear();
			act(() => second.result.current.toggle());
			expect(bridge.start).not.toHaveBeenCalled();
			await act(async () => {
				await vi.advanceTimersByTimeAsync(8000);
			});
			expect(bridge.start).toHaveBeenCalledTimes(1);
			expect(first.target.onEnd).toHaveBeenCalledWith(true);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("Cloud dictation", () => {
	it.each(["finishes", "times out"])("does not start after the user left while another recording %s", async (how) => {
		vi.useFakeTimers();
		try {
			const first = record();
			const cloudStart = vi.fn(async () => undefined);
			const second = renderHook(() => useDictation({ onText: vi.fn(), onEnd: vi.fn(), ownerKey: "chat-b", start: cloudStart }));
			bridge.start.mockClear();
			act(() => second.result.current.toggle());
			expect(second.result.current.phase).toBe("starting");
			act(() => void window.dispatchEvent(new Event("blur")));
			expect(second.result.current.phase).toBe("idle");
			if (how === "finishes") emit({ type: "end", text: "First words." });
			await act(async () => {
				await vi.advanceTimersByTimeAsync(8000);
			});
			act(() => void window.dispatchEvent(new Event("focus")));
			expect(cloudStart).not.toHaveBeenCalled();
			expect(bridge.start).not.toHaveBeenCalled();
			if (how === "finishes") expect(first.target.onText).toHaveBeenLastCalledWith("First words.");
			else emit({ type: "end", text: "Late words." });

			act(() => second.result.current.toggle());
			expect(cloudStart).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("ends the recording when the recorder changes, keeps the words, and waits for a new press", () => {
		const target = { onText: vi.fn(), onEnd: vi.fn(), ownerKey: "chat-a" };
		const cloudStart = vi.fn(async () => undefined);
		const hook = renderHook(({ start }: { start?: () => Promise<void> }) => useDictation({ ...target, start }), {
			initialProps: { start: cloudStart } as { start?: () => Promise<void> },
		});
		for (const spoken of ["", "words so far"]) {
			act(() => hook.result.current.toggle());
			if (spoken) {
				emit({ type: "listening" });
				emit({ type: "text", text: spoken });
			}
			bridge.cancel.mockClear();
			hook.rerender({ start: undefined });
			expect(bridge.cancel).toHaveBeenCalledTimes(1);
			expect(hook.result.current.phase).toBe("idle");
			hook.rerender({ start: cloudStart });
		}
		expect(target.onText).toHaveBeenLastCalledWith("words so far");
		expect(cloudStart).toHaveBeenCalledTimes(2);
		expect(bridge.start).not.toHaveBeenCalled();
	});

	it.each(["the app loses focus", "On-device is chosen"])("does not start when %s during the status check", async (how) => {
		let answer!: (status: object) => void;
		const client = { getDictationStatus: () => new Promise((resolve) => { answer = resolve; }) };
		const session = { client, baseUrl: "https://cloud.test", orgId: "org", sessionId: "session", userId: "user-c" } as unknown as CloudDictationSession;
		acceptCloudDictation("user-c", "1");
		setDictationSource("cloud");
		try {
			const { result } = renderHook(() => useCloudDictation(session));
			const onStart = vi.fn();
			let checking!: Promise<void>;
			act(() => { checking = result.current.requestStart(onStart); });
			act(() => {
				if (how === "the app loses focus") window.dispatchEvent(new Event("blur"));
				else setDictationSource("device");
			});
			await act(async () => {
				answer({ available: true, provider: "ElevenLabs", consentVersion: "1", usedSeconds: 0 });
				await checking;
			});
			expect(onStart).not.toHaveBeenCalled();
		} finally {
			setDictationSource("device");
		}
	});

	it("does not record until the user agrees, and asks each account separately", async () => {
		const client = { getDictationStatus: async () => ({ available: true, provider: "ElevenLabs", consentVersion: "1", usedSeconds: 0 }) };
		const onStart = vi.fn();
		let start = async () => {};
		function Harness({ userId }: { userId: string }) {
			const cloud = useCloudDictation({ client, baseUrl: "https://cloud.test", orgId: "org", sessionId: "session", userId } as unknown as CloudDictationSession);
			start = cloud.start;
			return (
				<>
					<button onClick={() => void cloud.requestStart(onStart)}>Dictate</button>
					{cloud.dialog}
				</>
			);
		}
		const dictate = () => fireEvent.click(screen.getByText("Dictate"));
		setDictationSource("cloud");
		try {
			const view = render(<Harness userId="user-a" />);
			await expect(start()).rejects.toThrow();
			expect(bridge.start).not.toHaveBeenCalled();
			dictate();
			fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
			expect(onStart).not.toHaveBeenCalled();
			dictate();
			const allow = await screen.findByRole("button", { name: "Allow and start" });
			expect(onStart).not.toHaveBeenCalled();
			fireEvent.click(allow);
			expect(onStart).toHaveBeenCalledTimes(1);

			view.rerender(<Harness userId="user-b" />);
			dictate();
			await screen.findByRole("button", { name: "Allow and start" });
			expect(onStart).toHaveBeenCalledTimes(1);
		} finally {
			setDictationSource("device");
		}
	});

	type Recording = { url: URL; maxDurationSeconds: number; direct?: { url: string; relay(): Promise<URL> } };
	const opened = () => {
		const [open] = bridge.start.mock.lastCall as unknown as [() => Promise<Recording>];
		return open();
	};
	function cloudSession(direct?: { protocol: string; url: string }) {
		let issued = 0;
		const client = {
			getDictationStatus: vi.fn(async () => ({ available: true, provider: "ElevenLabs", consentVersion: "1", usedSeconds: 0 })),
			createDictationTicket: vi.fn(async (_org: string, _session: string, asked: { direct?: boolean }) => ({
				ticket: `ticket-${++issued}`,
				expiresIn: 840,
				maxDurationSeconds: 300,
				...(asked.direct && direct ? { direct } : {}),
			})),
		};
		return { client, session: { client, baseUrl: "https://cloud.test", orgId: "org", sessionId: "session", userId: "prepared" } as unknown as CloudDictationSession };
	}

	it("gets a ticket ahead of the press only for Cloud and once the user agreed, and starts with it at once", async () => {
		const { client, session } = cloudSession({ protocol: "elevenlabs", url: "wss://api.elevenlabs.io/x?token=one" });
		const { result } = renderHook(() => useCloudDictation(session));
		const prepare = () => act(async () => result.current.prepare());
		await prepare();
		act(() => setDictationSource("cloud"));
		try {
			await prepare();
			expect(client.createDictationTicket).not.toHaveBeenCalled();
			acceptCloudDictation("prepared", "1");
			await prepare();
			await prepare();
			expect(client.createDictationTicket).toHaveBeenCalledTimes(1);

			const onStart = vi.fn();
			act(() => void result.current.requestStart(onStart));
			expect(onStart).toHaveBeenCalledWith(false);
			expect(client.getDictationStatus).not.toHaveBeenCalled();
			await act(() => result.current.start());
			const first = await opened();
			expect(first.url.href).toBe("wss://cloud.test/api/cloud/v1/dictation?ticket=ticket-1");
			expect(first.direct?.url).toBe("wss://api.elevenlabs.io/x?token=one");
			expect(client.createDictationTicket).toHaveBeenCalledTimes(1);

			// Each ticket starts one recording.
			await act(() => result.current.start());
			expect((await opened()).url.search).toBe("?ticket=ticket-2");
		} finally {
			act(() => setDictationSource("device"));
		}
	});

	it("has the control plane relay when it offers a provider this version cannot speak to", async () => {
		const { client, session } = cloudSession({ protocol: "another", url: "wss://another.test" });
		acceptCloudDictation("prepared", "1");
		const { result } = renderHook(() => useCloudDictation(session));
		await act(() => result.current.start());
		const recording = await opened();
		expect(recording.direct).toBeUndefined();
		expect(recording.url.search).toBe("?ticket=ticket-2");
		expect(client.createDictationTicket.mock.lastCall?.[2]).toEqual({ consentVersion: "1" });
	});
});
