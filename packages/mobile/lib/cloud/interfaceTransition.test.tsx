import { useMemo } from "react";
import { useCloudTurnRecovery } from "./useCloudTurnRecovery";
import { daemonInterfaceTransitionBackend } from "../session/interfaceTransitionBackend";
import type { PendingAgentSwitch } from "../agentSwitch";
import type { ServerConfig } from "../config";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionInterfaceTransition } from "../chat/api";
import { INTERFACE_HANDOFF_WAIT_MS } from "../session/useInterfaceHandoff";
import { useInterfaceTransitionWith } from "../session/useInterfaceTransition";
import { createCloudClient, type CloudClient } from "./client";
import { CloudError } from "./errors";
import { cloudInterfaceTransitionBackend, cloudSwitchCovers, cloudSwitchNoticeShown, cloudTerminalBusy, useCloudSwitchHandoff } from "./interfaceTransition";
import { interfaceModeName, switchCopy, switchNotice, switchPhaseLabel, switchPhaseShortLabel } from "../session/interfaceSwitchCopy";

vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } }));
const telemetry = vi.hoisted(() => ({ tracked: [] as string[] }));
vi.mock("../telemetry/runtime", () => ({ trackFeature: (name: string, run: () => unknown) => { telemetry.tracked.push(name); return run(); } }));
const paired = vi.hoisted(() => ({ getSessionInterfaceTransition: vi.fn(), startSessionInterfaceTransition: vi.fn(), cancelSessionInterfaceTransition: vi.fn() }));
vi.mock("../chat/api", () => paired);
vi.mock("../api", () => ({ ApiError: Error }));

const transition = (phase: SessionInterfaceTransition["phase"], extra: Partial<SessionInterfaceTransition> = {}): SessionInterfaceTransition => ({
	id: "t-1", sessionId: "s1", sourceMode: "chat", targetMode: "tui", policy: "drain", phase, createdAt: "2026-11-09T10:00:00Z", updatedAt: "2026-11-09T10:00:01Z", ...extra,
});

describe("a cloud session's switch between Chat and Terminal UI", () => {
	it.each(["chat", "tui"] as const)("names an account move on %s and keeps the mode name on a cross-mode switch", (sourceMode) => {
		const to = sourceMode === "tui" ? "chat" : "tui";
		const move = transition("target_starting", { sourceMode, targetMode: sourceMode, targetAccountId: "work" });
		expect(switchCopy(to, move)).toMatchObject({ title: "Switching account", message: "Resuming the same conversation on the new account.", banner: "Switching account · preparing native handoff" });
		expect(switchNotice({ ...move, phase: "failed" })?.text).toContain("account");
		const cross: SessionInterfaceTransition = { ...move, targetMode: to };
		expect(switchCopy(sourceMode, cross)).toEqual(switchCopy(to, cross));
		expect(switchCopy(to, cross)).toMatchObject({ title: to === "chat" ? "Switching to Chat" : "Switching to Terminal", message: switchPhaseLabel(to, move.phase) });
	});

	it("asks Cloud, and says its refusals in Cloud's words, never a machine's", async () => {
		const client = {
			getInterfaceTransition: vi.fn(async () => ({ supported: true, targetMode: "tui" })),
			startInterfaceTransition: vi.fn(async () => ({ transition: transition("requested") })),
			cancelInterfaceTransition: vi.fn(async () => ({ ok: true })),
			acknowledgeInterfaceTransitionNotice: vi.fn(async () => ({ ok: true })),
		};
		const backend = cloudInterfaceTransitionBackend(client as unknown as CloudClient, "org");
		// Terminal UI starts on the chat's model and effort; Cloud refuses them for a switch to Chat.
		expect(await backend.start("s1", "tui", "drain", { model: "claude-opus-5-5", reasoningEffort: "high" })).toMatchObject({ id: "t-1", phase: "requested" });
		expect(client.startInterfaceTransition).toHaveBeenLastCalledWith("org", "s1", { targetMode: "tui", policy: "drain", model: "claude-opus-5-5", reasoningEffort: "high" });
		await backend.start("s1", "chat", "interrupt", { model: "claude-opus-5-5" });
		expect(client.startInterfaceTransition).toHaveBeenLastCalledWith("org", "s1", { targetMode: "chat", policy: "interrupt" });
		expect(await backend.acknowledgeNotice("s1", "t-1")).toBeUndefined();
		// A 401 from Cloud is a sign-in to renew, not "rejected this phone's password".
		const refused = backend.describe(new CloudError("Your session expired. Sign in again.", { status: 401, code: "UNAUTHORIZED" }));
		expect(refused.status).toBe(401);
		expect(refused.message).not.toMatch(/password/);
	});

	// Seen on the Pixel: a drain from an idle Cloud terminal sat at "finishing
	// current work", since Cloud cannot see a terminal's turn end. The desktop
	// stops an idle terminal directly and asks only when it is at work.
	it("stops an idle terminal directly, and asks first when it is at work", () => {
		expect(cloudTerminalBusy({ activityState: "idle", status: "ready" })).toBe(false);
		expect(cloudTerminalBusy({ activityState: "active", status: "ready" })).toBe(true);
		expect(cloudTerminalBusy({ activityState: "waiting_input", status: "ready" })).toBe(true);
		expect(cloudTerminalBusy({ activityState: "idle", status: "working" })).toBe(true);
		expect(cloudSwitchNoticeShown({ sourceMode: "tui", targetMode: "chat", errorCode: "SOURCE_DRAIN_FAILED" })).toBe(false);
		expect(cloudSwitchNoticeShown({ sourceMode: "chat", targetMode: "tui", errorCode: "SOURCE_DRAIN_FAILED" })).toBe(true);
		expect(cloudSwitchNoticeShown(undefined)).toBe(true);
	});

	it("reads each phase in the words a machine's Chat and Terminal screens use", () => {
		expect(interfaceModeName("tui")).toBe("Terminal UI");
		expect(switchPhaseShortLabel("draining")).toBe("finishing current work");
		expect(switchPhaseLabel("tui", "source_stopping")).toBe("Stopping the Chat controller before the terminal starts.");
		expect(switchPhaseLabel("chat", "source_stopping")).toBe("Stopping the terminal controller before Chat starts.");
		expect(switchPhaseLabel("chat", "completed")).toBe("Chat is ready. Opening it now.");
		expect(switchPhaseLabel("tui", undefined)).toBe("Checking that the terminal can resume this agent's native conversation.");
	});

	it("keeps a failed switch's notice until it is dismissed", () => {
		expect(switchNotice(transition("failed"))).toEqual({ text: "The interface switch failed; the current interface remains available.", recovered: false });
		expect(switchNotice(transition("recovery_required", { errorCode: "DAEMON_RESTARTED" }))?.recovered).toBe(true);
		expect(switchNotice(transition("failed", { errorDetail: "The terminal could not resume." }))?.text).toBe("The terminal could not resume.");
		expect(switchNotice(transition("failed", { noticeAcknowledgedAt: "2026-11-09T10:01:00Z" }))).toBeUndefined();
		expect(switchNotice(transition("completed"))).toBeUndefined();
	});
});

describe("the session switch hook", () => {
	let renderer: ReactTestRenderer | undefined;
	let hook: ReturnType<typeof useInterfaceTransitionWith>;
	function Probe({ client }: { client?: CloudClient }) {
		const backend = useMemo(() => client ? cloudInterfaceTransitionBackend(client, "org") : daemonInterfaceTransitionBackend({ hostId: "paired" } as ServerConfig), [client]);
		hook = useInterfaceTransitionWith(backend, "s1");
		return null;
	}
	const settle = () => act(async () => { for (let tick = 0; tick < 4; tick++) await new Promise((resolve) => setTimeout(resolve, 0)); });
	beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
	afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.unstubAllGlobals(); });

	describe.each(["paired", "cloud"])("%s late status and start responses", (environment) => {
		const conflict = () => environment === "cloud"
			? new CloudError("Too late to cancel", { status: 409 })
			: Object.assign(new Error("Too late to cancel"), { status: 409 });
		const mount = async (read: () => Promise<unknown>, start: () => Promise<SessionInterfaceTransition>, cancel = vi.fn()) => {
			paired.getSessionInterfaceTransition.mockImplementation(read);
			paired.startSessionInterfaceTransition.mockImplementation(start);
			paired.cancelSessionInterfaceTransition.mockImplementation(cancel);
			const cloud = { cancelInterfaceTransition: cancel, getInterfaceTransition: read, startInterfaceTransition: async () => ({ transition: await start() }) };
			await act(async () => { renderer = create(<Probe client={environment === "cloud" ? cloud as unknown as CloudClient : undefined} />); });
		};

		it("keeps a failed cancellation actionable and releases the switch after retry", async () => {
			const idle = { supported: true, targetMode: "tui" };
			const read = vi.fn().mockResolvedValueOnce({ ...idle, transition: transition("draining") })
				.mockResolvedValue({ ...idle, transition: transition("cancelled") });
			const cancel = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ok: true });
			await mount(read, async () => transition("requested"), cancel);
			await act(async () => { await expect(hook.cancel()).rejects.toThrow("offline"); });
			expect(hook.transition?.phase).toBe("draining");
			expect(hook.cancelling).toBe(false);
			await act(async () => hook.cancel());
			expect(hook.transition?.phase).toBe("cancelled");
			expect(hook.error).toBeUndefined();
			expect(hook.cancelling).toBe(false);
			expect(cancel).toHaveBeenCalledTimes(2);
		});

		it.each(["cancelled", "completed"] as const)("reads the durable %s status immediately after a stale cancellation (409)", async (phase) => {
			const status = { supported: true, targetMode: "tui" };
			const read = vi.fn().mockResolvedValueOnce({ ...status, transition: transition("draining") })
				.mockResolvedValue({ ...status, transition: transition(phase) });
			const cancel = vi.fn().mockRejectedValue(conflict());
			await mount(read, async () => transition("requested"), cancel);
			await act(async () => { await expect(hook.cancel()).rejects.toMatchObject({ status: 409 }); });
			expect(hook.transition?.phase).toBe(phase);
			expect(hook.cancelling).toBe(false);
			expect(hook.error).toBeUndefined();
			await act(async () => { await hook.refresh(); });
			expect(hook.transition?.phase).toBe(phase);
			expect(cancel).toHaveBeenCalledOnce();
		});

		it("keeps retry available if the status read after a 409 fails", async () => {
			const status = { supported: true, targetMode: "tui" };
			const read = vi.fn().mockResolvedValueOnce({ ...status, transition: transition("draining") })
				.mockRejectedValueOnce(new Error("offline"))
				.mockResolvedValue({ ...status, transition: transition("completed") });
			await mount(read, async () => transition("requested"), vi.fn().mockRejectedValue(conflict()));
			await act(async () => { await hook.cancel().catch(() => {}); });
			expect(hook.fetchFailed).toBe(true);
			expect(hook.cancelling).toBe(false);
			expect(hook.transition?.phase).toBe("draining");
			await act(async () => { await hook.refresh(); });
			expect(hook.fetchFailed).toBe(false);
			expect(hook.transition?.phase).toBe("completed");
		});

		it.each(["cancel", "start"])("ignores a late %s after changing environments with the same session id", async (action) => {
			const pending = Promise.withResolvers<void>();
			const read = vi.fn().mockResolvedValue({ supported: true, targetMode: "tui", transition: transition("draining") });
			await mount(read, async () => { await pending.promise; return transition("requested"); }, vi.fn(() => pending.promise));
			act(() => { void (action === "cancel" ? hook.cancel() : hook.start("tui", "drain")).catch(() => {}); });
			const next = async () => ({ supported: true, targetMode: "tui", transition: transition("requested", { id: "next" }) });
			paired.getSessionInterfaceTransition.mockImplementation(next);
			const client = environment === "paired" ? { getInterfaceTransition: next } as unknown as CloudClient : undefined;
			await act(async () => { renderer!.update(<Probe client={client} />); });
			expect(hook.cancelling).toBe(false);
			expect(hook.starting).toBe(false);
			await act(async () => { if (action === "cancel") pending.reject(conflict()); else pending.resolve(); });
			expect(hook.transition?.id).toBe("next");
			expect(hook.error).toBeUndefined();
			expect(read).toHaveBeenCalledOnce();
		});

		it("keeps a switch when an idle poll started before it answers last", async () => {
			const old = Promise.withResolvers<unknown>();
			await mount(() => old.promise, async () => transition("requested"));
			await act(async () => hook.start("tui", "drain"));
			await act(async () => old.resolve({ supported: true, targetMode: "tui" }));
			expect(hook.transition?.phase).toBe("requested");
			expect(hook.loading).toBe(false);
		});

		it("never reopens a cancelled transition from a delayed start response", async () => {
			const started = Promise.withResolvers<SessionInterfaceTransition>();
			const status = vi.fn().mockResolvedValueOnce({ supported: true, targetMode: "tui" })
				.mockResolvedValue({ supported: true, targetMode: "tui", transition: transition("cancelled") });
			await mount(status, () => started.promise);
			act(() => { void hook.start("tui", "drain"); });
			await act(async () => { await hook.refresh(); });
			await act(async () => started.resolve(transition("requested")));
			expect(hook.transition?.phase).toBe("cancelled");
		});
	});

	it.each(["completed", "cancelled"] as const)("reconciles an HTTP 409 with Cloud's durable %s response", async (phase) => {
		const methods: string[] = [];
		const client = createCloudClient({
			baseUrl: "https://api.example.test",
			getToken: async () => "fixture",
			newKey: () => "fixture",
			fetch: async (_url, init) => {
				methods.push(init?.method ?? "GET");
				if (init?.method === "DELETE") return Response.json({ message: "Too late to cancel" }, { status: 409 });
				return Response.json({ supported: true, targetMode: "tui", transition: transition(methods.length === 1 ? "draining" : phase) });
			},
		});
		await act(async () => { renderer = create(<Probe client={client} />); });
		await act(async () => { await expect(hook.cancel()).rejects.toMatchObject({ status: 409 }); });
		expect(methods).toEqual(["GET", "DELETE", "GET"]);
		expect(hook.transition?.phase).toBe(phase);
		expect(hook.error).toBeUndefined();
	});

	// Cloud answers a dismissal with only "ok": the notice clears once the status is read again.
	it("reads the status again after dismissing a notice", async () => {
		const status = { supported: true, targetMode: "tui", transition: transition("failed") };
		const client = {
			getInterfaceTransition: vi.fn(async () => status),
			acknowledgeInterfaceTransitionNotice: vi.fn(async () => {
				status.transition = transition("failed", { noticeAcknowledgedAt: "2026-11-09T10:01:00Z" });
				return { ok: true };
			}),
		} as unknown as CloudClient;
		act(() => { renderer = create(<Probe client={client} />); });
		await settle();
		expect(switchNotice(hook.transition)).toBeDefined();
		await act(async () => { await hook.acknowledgeNotice("t-1"); });
		expect(switchNotice(hook.transition)).toBeUndefined();
	});

	it("follows a transition another request started, but not back from what a poll already saw", async () => {
		const idle = { supported: true, targetMode: "tui" };
		const done = { ...idle, transition: transition("completed") };
		let answer = Promise.resolve<unknown>(idle);
		const read = () => answer;
		act(() => { renderer = create(<Probe client={{ getInterfaceTransition: read } as unknown as CloudClient} />); });
		await settle();
		answer = new Promise(() => {});
		act(() => hook.adopt(transition("source_stopping")));
		expect(hook.transition?.phase).toBe("source_stopping");
		answer = Promise.resolve(done);
		await act(async () => { await hook.refresh(); });
		answer = new Promise(() => {});
		act(() => hook.adopt(transition("source_stopping")));
		expect(hook.transition?.phase).toBe("completed");
	});

	// Every agent switch counted as a handoff to Chat.
	it("counts a switch of interface as a handoff, and an agent switch not", async () => {
		const status = { supported: true, targetMode: "chat" };
		const client = {
			getInterfaceTransition: vi.fn(async () => status),
			startInterfaceTransition: vi.fn(async () => ({ transition: transition("completed", { targetMode: "chat" }) })),
		} as unknown as CloudClient;
		telemetry.tracked.length = 0;
		act(() => { renderer = create(<Probe client={client} />); });
		await settle();
		await act(async () => { await hook.start("chat", "drain", { targetHarness: "codex" }); });
		expect(telemetry.tracked).toEqual([]);
		await act(async () => { await hook.start("tui", "drain"); });
		expect(telemetry.tracked).toEqual(["handoff"]);
	});
});

// Seen on the iPhone: a yellow "Switching to…" banner sat over an idle chat for
// seconds before the card, while Cloud's sandbox picked the request up.
describe("when the switch card covers a cloud session", () => {
	it("covers the screen from the tap, unless a drain is waiting on the agent's turn", () => {
		expect(cloudSwitchCovers(undefined, { launching: true, sourceBusy: false })).toBe(true);
		expect(cloudSwitchCovers(undefined, { launching: false, sourceBusy: false })).toBe(false);
		expect(cloudSwitchCovers(transition("requested"), { launching: false, sourceBusy: false })).toBe(true);
		expect(cloudSwitchCovers(transition("draining"), { launching: false, sourceBusy: false })).toBe(true);
		// "Finish, then switch": the conversation stays readable behind a banner until the turn ends.
		expect(cloudSwitchCovers(transition("requested"), { launching: false, sourceBusy: true })).toBe(false);
		expect(cloudSwitchCovers(transition("draining"), { launching: false, sourceBusy: true })).toBe(false);
		expect(cloudSwitchCovers(transition("draining", { policy: "interrupt" }), { launching: false, sourceBusy: true })).toBe(true);
		expect(cloudSwitchCovers(transition("source_stopping"), { launching: false, sourceBusy: true })).toBe(true);
		expect(cloudSwitchCovers(transition("failed"), { launching: false, sourceBusy: false })).toBe(false);
	});
});

// Seen on the Pixel: a finished switch vanished from Cloud's status, and the
// screen sat on the old interface until the session's next poll. Then on the
// iPhone: once the card dropped, the terminal it had just stopped read "Agent
// terminal ended" until the session was read again.
describe("a cloud switch's handoff to the new interface", () => {
	type Props = { transition?: SessionInterfaceTransition; mode: "chat" | "tui"; started?: number; applied?: number };
	let renderer: ReactTestRenderer | undefined;
	let handoff: ReturnType<typeof useCloudSwitchHandoff>;
	let finishRead: () => void;
	const ended = vi.fn(() => new Promise<void>((resolve) => { finishRead = resolve; }));
	function Watch({ transition: current, mode, started = 0, applied = 0 }: Props) {
		handoff = useCloudSwitchHandoff(current, mode, ended, { started, applied });
		return null;
	}
	const render = (props: Props) => act(() => { if (renderer) renderer.update(<Watch {...props} />); else renderer = create(<Watch {...props} />); });
	const toChat = (phase: SessionInterfaceTransition["phase"]) => transition(phase, { sourceMode: "tui", targetMode: "chat", policy: "interrupt" });
	beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); ended.mockClear(); });
	afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); });

	it.each(["chat", "tui"] as const)("refreshes a finished %s account move without waiting on the other interface", (mode) => {
		const move = transition("target_starting", { sourceMode: mode, targetMode: mode, targetAccountId: "work" });
		render({ transition: move, mode });
		render({ mode });
		expect(ended).toHaveBeenCalledTimes(1);
		expect(handoff.pending).toBe(false);
	});

	it("reads the session once after a harness switch without showing an interface handoff", () => {
		render({ transition: transition("activating", { targetMode: "chat", targetHarness: "codex" }), mode: "chat" });
		render({ mode: "chat" });
		render({ mode: "chat", started: 1, applied: 1 });
		expect(ended).toHaveBeenCalledOnce();
		expect(handoff.pending).toBe(false);
	});

	it.each(["cancelled", "completed"] as const)("reads a durable %s seen without the active phase just once", (phase) => {
		render({ mode: "tui" });
		render({ transition: toChat(phase), mode: "tui" });
		render({ transition: toChat(phase), mode: "tui", started: 1, applied: 1 });
		expect(ended).toHaveBeenCalledOnce();
		expect(handoff.pending).toBe(false);
	});

	it("does not hold the previous mode switch when a different move already completed", () => {
		render({ transition: toChat("draining"), mode: "tui" });
		render({ transition: transition("completed", { id: "another", sourceMode: "tui", targetMode: "tui", targetAccountId: "work" }), mode: "tui" });
		expect(ended).toHaveBeenCalledOnce();
		expect(handoff.pending).toBe(false);
	});

	it("holds the card until the screen shows the new interface and the session has been read again", async () => {
		render({ mode: "tui" });
		render({ transition: toChat("source_stopping"), mode: "tui" });
		expect(ended).not.toHaveBeenCalled();
		expect(handoff.pending).toBe(false);
		render({ mode: "tui" });
		expect(ended).toHaveBeenCalledTimes(1);
		expect(handoff.pending).toBe(true);
		render({ mode: "chat" });
		expect(handoff.pending).toBe(true);
		await act(async () => { finishRead(); });
		expect(handoff.pending).toBe(false);
		render({ mode: "chat" });
		expect(ended).toHaveBeenCalledTimes(1);
		expect(handoff.pending).toBe(false);
	});

	it("releases the old screen when a vanished drain is confirmed cancelled by a fresh source row", async () => {
		render({ transition: toChat("draining"), mode: "tui" });
		render({ mode: "tui", started: 1 });
		await act(async () => { finishRead(); });
		render({ mode: "tui", started: 2, applied: 1 });
		expect(handoff.pending).toBe(true);
		render({ mode: "tui", started: 3, applied: 3 });
		expect(handoff.pending).toBe(false);
	});

	it.each(["cancelled", "failed", "recovery_required"] as const)("releases a vanished switch when its %s status arrives late", async (phase) => {
		render({ transition: toChat("draining"), mode: "tui" });
		render({ mode: "tui" });
		render({ transition: toChat(phase), mode: "tui" });
		await act(async () => { finishRead(); });
		expect(handoff.pending).toBe(false);
	});

	it("waits for the target after explicit completion even when a session read is behind", async () => {
		render({ transition: toChat("activating"), mode: "tui" });
		render({ transition: toChat("completed"), mode: "tui" });
		await act(async () => { finishRead(); });
		render({ mode: "tui", started: 1, applied: 1 });
		expect(handoff.pending).toBe(true);
		render({ mode: "chat", started: 2, applied: 2 });
		expect(handoff.pending).toBe(false);
	});

	it("remembers a late explicit completion when the status disappears again", async () => {
		render({ transition: toChat("activating"), mode: "tui" });
		render({ mode: "tui" });
		render({ transition: toChat("completed"), mode: "tui" });
		await act(async () => { finishRead(); });
		render({ mode: "tui", started: 1, applied: 1 });
		expect(handoff.pending).toBe(true);
		render({ mode: "chat", started: 2, applied: 2 });
		expect(handoff.pending).toBe(false);
	});

	it("holds nothing for a switch that failed, and still reads the session again", () => {
		render({ transition: toChat("target_starting"), mode: "tui" });
		render({ transition: toChat("failed"), mode: "tui" });
		expect(ended).toHaveBeenCalledTimes(1);
		expect(handoff.pending).toBe(false);
	});

	it("offers a way on once the new interface is slow to show", async () => {
		vi.useFakeTimers();
		render({ transition: toChat("activating"), mode: "tui" });
		render({ mode: "tui" });
		await act(async () => { finishRead(); });
		expect(handoff).toEqual({ pending: true, stalled: false });
		act(() => { vi.advanceTimersByTime(INTERFACE_HANDOFF_WAIT_MS); });
		expect(handoff).toEqual({ pending: true, stalled: true });
		render({ mode: "chat" });
		expect(handoff).toEqual({ pending: false, stalled: false });
	});
});

describe("resuming the held Cloud turn", () => {
	const pick = { harness: "codex", model: "next", modelLabel: "Next" };
	const client = { resumeAgentUsageLimit: vi.fn(), setAgentUsageLimitAutoResume: vi.fn().mockResolvedValue({ sessionId: "s1" }) };
	const refresh = vi.fn(async () => {});
	const start = vi.fn(async (_pick: PendingAgentSwitch, _stillHeld: () => boolean) => {});
	const shareModel = vi.fn(async () => {});
	let renderer: ReactTestRenderer;
	let recovery: ReturnType<typeof useCloudTurnRecovery>;
	function Held({ epoch = 1, chosen = false, restored = false, heldAt = "first", harness = "cursor", switching = false, failed = false, id = "turn" }: { epoch?: number; chosen?: boolean; restored?: boolean; heldAt?: string; switching?: boolean; failed?: boolean; harness?: string; id?: string }) {
		recovery = useCloudTurnRecovery({ client, orgId: "org", sessionId: "s1", limitedTurnId: id, heldAt, harness, workerEpoch: epoch,
			pick: chosen ? pick : undefined, useSessionSettings: restored, switching, switchFailed: failed, start, shareModel, refresh });
		return null;
	}
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.clearAllMocks();
	});
	afterEach(() => { act(() => renderer.unmount()); vi.unstubAllGlobals(); });

	it("drops a prepared Resume if a worker changes during cancellation, even on returning to A", async () => {
		const cancel = Promise.withResolvers<void>();
		client.setAgentUsageLimitAutoResume.mockReturnValueOnce(cancel.promise);
		act(() => { renderer = create(<Held />); });
		const stopping = recovery!.setAutoResume("turn", false);
		const waking = recovery!.resume("turn").catch((error: unknown) => error);
		await act(async () => {});
		act(() => renderer.update(<Held epoch={2} />));
		act(() => renderer.update(<Held epoch={1} />));
		cancel.resolve();
		await stopping;
		expect(await waking).toBeInstanceOf(Error);
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
		await recovery!.resume("turn");
		expect(client.resumeAgentUsageLimit).toHaveBeenCalledOnce();
	});

	it("drops manual preparation when the same turn hits a new usage hold", async () => {
		const save = Promise.withResolvers<void>();
		shareModel.mockReturnValueOnce(save.promise);
		act(() => { renderer = create(<Held />); });
		const first = recovery!.resume("turn");
		act(() => renderer.update(<Held heldAt="later" />));
		await act(async () => { save.resolve(); await first; });
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
		await recovery!.resume("turn");
		expect(client.resumeAgentUsageLimit).toHaveBeenCalledExactlyOnceWith("org", "s1", "turn");
	});

	it("waits for schedule cancellation before waking and drops the wake if the hold changed", async () => {
		const save = Promise.withResolvers<void>();
		const cancel = Promise.withResolvers<void>();
		shareModel.mockReturnValueOnce(save.promise);
		client.setAgentUsageLimitAutoResume.mockReturnValueOnce(cancel.promise);
		act(() => { renderer = create(<Held />); });
		const waking = recovery!.resume("turn");
		const stopping = recovery!.setAutoResume("turn", false);
		await act(async () => save.resolve());
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
		act(() => renderer.update(<Held heldAt="later" />));
		await act(async () => { cancel.resolve(); await Promise.all([stopping, waking]); });
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
	});

	it("does not send a cancellation behind a dispatched wake", async () => {
		const wake = Promise.withResolvers<void>();
		client.resumeAgentUsageLimit.mockReturnValueOnce(wake.promise);
		act(() => { renderer = create(<Held />); });
		const waking = recovery!.resume("turn");
		await act(async () => { await Promise.resolve(); });
		expect(client.resumeAgentUsageLimit).toHaveBeenCalledOnce();
		await expect(recovery!.setAutoResume("turn", false)).rejects.toThrow(/already resuming/i);
		expect(client.setAgentUsageLimitAutoResume).not.toHaveBeenCalled();
		await act(async () => {
			wake.reject(new Error("Wake refused"));
			await expect(waking).rejects.toThrow("Wake refused");
		});
		await recovery!.setAutoResume("turn", false);
		expect(client.setAgentUsageLimitAutoResume).toHaveBeenCalledExactlyOnceWith("org", "s1", "turn", false);
	});

	it("invalidates the switch before dispatch when the hold changes during model lookup", async () => {
		const catalog = Promise.withResolvers<void>();
		start.mockImplementationOnce(async (_, stillHeld) => {
			expect(stillHeld()).toBe(true);
			await catalog.promise;
			expect(stillHeld()).toBe(false);
		});
		act(() => { renderer = create(<Held chosen />); });
		const waking = recovery!.resume("turn");
		act(() => renderer.update(<Held chosen heldAt="later" />));
		await act(async () => { catalog.resolve(); await waking; });
		expect(start).toHaveBeenCalledOnce();
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
	});

	it("checks the session choice before resuming a restored turn", async () => {
		act(() => { renderer = create(<Held restored />); });
		expect(recovery?.useSessionSettings).toBe(true);
		await recovery!.resume("turn");
		expect(shareModel).toHaveBeenCalledOnce();
		expect(client.resumeAgentUsageLimit).toHaveBeenCalledExactlyOnceWith("org", "s1", "turn");
	});

	it("keeps a restored turn held when its session model is unavailable", async () => {
		act(() => { renderer = create(<Held restored />); });
		shareModel.mockRejectedValueOnce(new Error("Choose another model"));
		await expect(recovery!.resume("turn")).rejects.toThrow("Choose another model");
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
	});

	it("waits for the picked harness to take over and resumes the same turn once", async () => {
		act(() => { renderer = create(<Held chosen />); });
		expect(recovery?.resumeOn).toBe("Codex");
		const started = Promise.withResolvers<void>();
		start.mockReturnValueOnce(started.promise);
		let result!: Promise<void>;
		act(() => { result = recovery!.resume("turn"); void recovery!.resume("turn"); });
		expect(start).toHaveBeenCalledExactlyOnceWith(pick, expect.any(Function));
		await act(async () => { renderer.update(<Held switching />); started.resolve(); });
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
		await act(async () => renderer.update(<Held harness="codex" />));
		await result;
		expect(client.resumeAgentUsageLimit).toHaveBeenCalledExactlyOnceWith("org", "s1", "turn");
		expect(shareModel).not.toHaveBeenCalled();
		expect(refresh).toHaveBeenCalledOnce();
	});

	it("leaves the turn held when the switch ends on the original harness", async () => {
		act(() => { renderer = create(<Held chosen />); });
		const result = recovery!.resume("turn").catch((error: Error) => error);
		await act(async () => renderer.update(<Held switching />));
		await act(async () => renderer.update(<Held />));
		expect(await result).toBeInstanceOf(Error);
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
	});

	it("ends a blocked confirmation without resuming, including when a late read sees the target", async () => {
		act(() => { renderer = create(<Held chosen />); });
		let result!: Promise<void | Error>;
		await act(async () => {
			result = recovery!.resume("turn").catch((error: Error) => error);
			renderer.update(<Held switching />);
		});
		await act(async () => renderer.update(<Held switching failed />));
		expect(await result).toBeInstanceOf(Error);
		await act(async () => renderer.update(<Held harness="codex" />));
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
	});

	it("leaves auto-resume on its original route and ignores a callback from a previous turn", async () => {
		act(() => { renderer = create(<Held chosen />); });
		const previous = recovery!;
		await previous.setAutoResume("turn", true);
		expect(client.setAgentUsageLimitAutoResume).toHaveBeenCalledExactlyOnceWith("org", "s1", "turn", true);
		act(() => renderer.update(<Held id="other" />));
		await previous.resume("turn");
		expect(start).not.toHaveBeenCalled();
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
	});

	it("keeps a failed model save retryable and never resumes another turn", async () => {
		act(() => { renderer = create(<Held />); });
		shareModel.mockRejectedValueOnce(new Error("offline"));
		await expect(recovery!.resume("turn")).rejects.toThrow("offline");
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
		const save = Promise.withResolvers<void>();
		shareModel.mockReturnValueOnce(save.promise);
		const result = recovery!.resume("turn");
		act(() => renderer.update(<Held id="next-turn" />));
		await act(async () => save.resolve());
		await result;
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
		await recovery!.resume("next-turn");
		expect(client.resumeAgentUsageLimit).toHaveBeenCalledExactlyOnceWith("org", "s1", "next-turn");
	});
});
