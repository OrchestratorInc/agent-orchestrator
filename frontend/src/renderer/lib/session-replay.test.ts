import { afterEach, describe, expect, it, vi } from "vitest";
import { PostHog } from "posthog-js/dist/module.full.no-external";
import { Terminal } from "@xterm/xterm";
import { bindSessionReplay, SESSION_REPLAY_FLAG } from "./session-replay";
import { buildPostHogConfig, stopPostHogForOptOut } from "./telemetry";

function clientHarness() {
	let flag: boolean | undefined;
	let changed: (flags: string[], variants: Record<string, string | boolean>, context?: { errorsLoading?: boolean }) => void = () => {};
	const client = {
		set_config: vi.fn(), stopSessionRecording: vi.fn(), startSessionRecording: vi.fn(),
		onFeatureFlags: vi.fn((callback: typeof changed) => { changed = callback; return () => {}; }),
		isFeatureEnabled: vi.fn(() => flag),
		opt_out_capturing: vi.fn(), opt_in_capturing: vi.fn(), reset: vi.fn(), reloadFeatureFlags: vi.fn(),
	};
	return { client, setFlag(value: boolean | undefined, errorsLoading = false) { flag = value; changed([], {}, { errorsLoading }); } };
}

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

describe("replay activation", () => {
	it("fails closed while flags load, starts only with the dedicated flag, and stops on withdrawal", () => {
		const { client, setFlag } = clientHarness();
		let analytics = true;
		bindSessionReplay(client, true, () => analytics);
		expect(client.startSessionRecording).not.toHaveBeenCalled();
		setFlag(false);
		expect(client.startSessionRecording).not.toHaveBeenCalled();
		setFlag(true);
		expect(client.isFeatureEnabled).toHaveBeenCalledWith(SESSION_REPLAY_FLAG, { send_event: false });
		expect(client.startSessionRecording).toHaveBeenCalledWith(); // no sampling override
		client.stopSessionRecording.mockClear();
		setFlag(true, true);
		expect(client.stopSessionRecording).toHaveBeenCalled();
		client.stopSessionRecording.mockClear();
		setFlag(false);
		expect(client.stopSessionRecording).toHaveBeenCalled();
		analytics = false;
		client.startSessionRecording.mockClear();
		setFlag(true);
		expect(client.startSessionRecording).not.toHaveBeenCalled();
	});

	it("never records a build without the official release stamp even if the flag is enabled", () => {
		const { client, setFlag } = clientHarness();
		setFlag(true);
		bindSessionReplay(client, false, () => true);
		expect(client.startSessionRecording).not.toHaveBeenCalled();
	});
});

it("redacts only snapshot metadata URLs and leaves DOM/CSS payloads untouched", () => {
	const data = { text: "  app://renderer/assets/style.css  ", css: "x".repeat(20_000) };
	const events = [{ type: 4, data: { href: "app://renderer/#/projects/private?token=secret" } }, { type: 2, data }];
	const event = { event: "$snapshot", properties: { $current_url: "app://renderer/private", $snapshot_data: events } };
	const send = buildPostHogConfig("ins_test").before_send as (event: unknown) => typeof event;
	const result = send(event);
	expect(result).toBe(event);
	expect(event.properties.$current_url).toBe("app://renderer/");
	expect(events[0].data).toEqual({ href: "app://renderer/" });
	expect(events[1].data).toBe(data);
	expect(data.text).toBe("  app://renderer/assets/style.css  ");
	expect(data.css).toHaveLength(20_000);
});

// Drives the real PostHog client and its recorder, so the SDK's own mapping of
// session_recording options onto rrweb is what gets tested, with a real xterm.
it("records a real page fully masked through the SDK, captures each kind of change, and stops on opt-out", async () => {
	vi.useFakeTimers();
	// jsdom has no canvas; xterm only uses it to measure a character's width.
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ measureText: () => ({ width: 8, fontBoundingBoxAscent: 12, fontBoundingBoxDescent: 4 }), font: "" } as never);
	const root = document.createElement("main");
	root.innerHTML = '<textarea aria-label="PLANTED_LABEL">PLANTED_TEXTAREA</textarea><div contenteditable="true">PLANTED_EDITOR</div><div id="terminal" title="PLANTED_PATH"></div><a href="https://github.com/acme/PLANTED_REPO">PLANTED_LINK</a><iframe></iframe>';
	document.body.append(root);
	const frame = root.querySelector("iframe")!;
	frame.contentDocument!.body.innerHTML = "<textarea>PLANTED_FRAME_INPUT</textarea><p>PLANTED_FRAME_TEXT</p>";
	const terminal = new Terminal({ cols: 40, rows: 4 });
	terminal.open(root.querySelector<HTMLElement>("#terminal")!);
	terminal.write("PLANTED_TERMINAL\r\n");
	await vi.advanceTimersByTimeAsync(1_000);
	expect(root.querySelector(".xterm-rows")?.textContent).toContain("PLANTED_TERMINAL");

	const config = buildPostHogConfig("ins_replay-test");
	const snapshots: { type: number; data: { source?: number } }[] = [];
	const beforeSend = config.before_send as (event: unknown) => unknown;
	config.before_send = ((event: { event: string; properties: { $snapshot_data: typeof snapshots } }) => {
		const out = beforeSend(event);
		if (event.event === "$snapshot" && out) snapshots.push(...[event.properties.$snapshot_data].flat());
		return out;
	}) as never;
	// Plain JSON so planted strings are searchable, and every session sampled in.
	Object.assign(config.session_recording!, { compress_events: false, sampleRate: 1 });
	const client = new PostHog();
	const step = async (change: () => void) => {
		const before = snapshots.length;
		change();
		await vi.advanceTimersByTimeAsync(5_000);
		return snapshots.slice(before);
	};
	try {
		client.init("phc_test", config);
		(client as unknown as { _send_request: (options: unknown) => void })._send_request = () => {};
		(client as unknown as { sessionRecording: { onRemoteConfig: (result: unknown) => void } }).sessionRecording.onRemoteConfig({ ok: true, config: { sessionRecording: { endpoint: "/s/" } } });
		// Off at init, even though the project allows recording.
		expect(await step(() => {})).toEqual([]);
		expect(client.sessionRecordingStarted()).toBe(false);

		await step(() => client.startSessionRecording());
		// The SDK holds its buffer until the page sees an interaction.
		const first = await step(() => root.querySelector("textarea")!.dispatchEvent(new Event("input", { bubbles: true })));
		expect(first.some((event) => event.type === 2)).toBe(true);
		const page = JSON.stringify(first);
		for (const piece of ['"tagName":"textarea"', '"tagName":"iframe"', "xterm-rows".replace(/./g, "*")]) expect(page).toContain(piece);
		expect(page).toMatch(/"textContent":"\*{5,}"/);

		// Each kind of change is recorded on its own: 0 is a DOM mutation, 5 an input.
		const changed = (events: typeof snapshots, source: number) => events.some((event) => event.type === 3 && event.data.source === source);
		expect(changed(await step(() => { root.querySelector("[contenteditable]")!.textContent = "PLANTED_EDITOR_MUTATION"; }), 0)).toBe(true);
		expect(changed(await step(() => terminal.write("PLANTED_TERMINAL_MUTATION\r\n")), 0)).toBe(true);
		expect(changed(await step(() => { frame.contentDocument!.querySelector("p")!.textContent = "PLANTED_FRAME_MUTATION"; }), 0)).toBe(true);
		expect(changed(await step(() => {
			const textarea = root.querySelector("textarea")!;
			textarea.value = "PLANTED_INPUT_MUTATION";
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		}), 5)).toBe(true);

		const recorded = JSON.stringify(snapshots);
		expect(recorded).not.toContain("PLANTED_");
		expect(recorded).not.toContain("acme");

		stopPostHogForOptOut(client);
		expect(client.sessionRecordingStarted()).toBe(false);
		expect(await step(() => { root.append(document.createTextNode("PLANTED_AFTER_OPTOUT")); })).toEqual([]);
	} finally {
		client.stopSessionRecording();
		terminal.dispose();
		vi.useRealTimers();
	}
});
