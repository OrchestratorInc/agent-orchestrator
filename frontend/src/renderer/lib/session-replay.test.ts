import { afterEach, describe, expect, it, vi } from "vitest";
import type recorder from "posthog-js/dist/recorder";
import { bindSessionReplay, SESSION_REPLAY_FLAG } from "./session-replay";
import { buildPostHogConfig, stopPostHogForOptOut } from "./telemetry";

type Recorder = typeof recorder;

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
		setFlag(false);
		expect(client.stopSessionRecording).toHaveBeenCalled();
		analytics = false;
		client.startSessionRecording.mockClear();
		setFlag(true);
		expect(client.startSessionRecording).not.toHaveBeenCalled();
	});

	it("never records a development renderer even if the flag is enabled", () => {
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

it("records masked snapshots and mutations for inputs, editors, terminal text and same-origin frames, then stops on opt-out", async () => {
	await import("posthog-js/dist/recorder");
	const record = (window as unknown as { __PosthogExtensions__: { rrweb: { record: Recorder } } }).__PosthogExtensions__.rrweb.record;
	const root = document.createElement("main");
	root.innerHTML = '<textarea aria-label="PLANTED_LABEL">PLANTED_TEXTAREA</textarea><div contenteditable="true">PLANTED_EDITOR</div><div class="xterm-screen" title="PLANTED_PATH">PLANTED_TERMINAL</div><iframe></iframe>';
	document.body.append(root);
	const frame = root.querySelector("iframe")!;
	frame.contentDocument!.body.innerHTML = '<textarea>PLANTED_FRAME_INPUT</textarea><p>PLANTED_FRAME_TEXT</p>';
	const events: unknown[] = [];
	const options = buildPostHogConfig("ins_test").session_recording!;
	const stop = record({
		maskAllInputs: options.maskAllInputs,
		maskTextSelector: options.maskTextSelector ?? undefined,
		maskAllElementAttributes: options.maskAllElementAttributes,
		recordCrossOriginIframes: options.recordCrossOriginIframes,
		emit: (event) => { events.push(event); },
	});
	expect(stop).toBeTypeOf("function");
	try {
		await new Promise((resolve) => setTimeout(resolve, 100));
		root.querySelector('[contenteditable]')!.textContent = "PLANTED_EDITOR_MUTATION";
		root.querySelector("textarea")!.value = "PLANTED_INPUT_MUTATION";
		root.querySelector("textarea")!.dispatchEvent(new Event("input", { bubbles: true }));
		frame.contentDocument!.querySelector("p")!.textContent = "PLANTED_FRAME_MUTATION";
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(events.some((event) => (event as { type: number }).type === 2)).toBe(true);
		expect(events.some((event) => (event as { type: number }).type === 3)).toBe(true);
		const output = JSON.stringify(events);
		expect(output).toContain("iframe");
		expect(output.match(/"tagName":"textarea"/g)?.length).toBeGreaterThanOrEqual(2);
		expect(output).not.toContain("PLANTED_");
		const { client } = clientHarness();
		client.stopSessionRecording.mockImplementation(() => stop!());
		stopPostHogForOptOut(client);
		expect(client.set_config).toHaveBeenCalledWith({ disable_session_recording: true });
		const count = events.length;
		root.append(document.createTextNode("PLANTED_AFTER_OPTOUT"));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(events).toHaveLength(count);
	} finally { stop?.(); }
});
