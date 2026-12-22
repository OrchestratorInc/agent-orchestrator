import { afterEach, describe, expect, it, vi } from "vitest";
import { computerUseSteps } from "./computerUse";
import { computerUseScreenshot, getComputerUseTimeline, type ComputerUseEntry } from "./api";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));

const cfg = { host: "lab.test", httpPort: "3011", muxPort: "3011", secure: true, password: "secret12", hostId: "host-a" };
const headers = { Authorization: "Bearer secret12", "X-AO-Expected-Host-ID": "host-a" };
const entry: ComputerUseEntry = { id: "1", at: "2026-11-30T12:30:00Z", tool: "click", ok: true, screenshots: ["one.png", "two.png"] };

describe("Computer use", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("sends credentials and the expected host only in headers, including for screenshots", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({ entries: [entry] })));
		expect(await getComputerUseTimeline(cfg, "s/1", new AbortController().signal)).toEqual([entry]);
		expect(fetch).toHaveBeenCalledWith("https://lab.test:3011/api/v1/computer-use/sessions/s%2F1/timeline", expect.objectContaining({ headers: expect.objectContaining(headers) }));
		expect(computerUseScreenshot(cfg, "s/1", "a#1.png")).toEqual({
			uri: "https://lab.test:3011/api/v1/computer-use/sessions/s%2F1/screenshots/a%231.png",
			headers,
		});
	});

	it("shows newest first and keeps the last available screenshot when a later call fails", () => {
		const steps = computerUseSteps([entry, { ...entry, id: "2", tool: "run_steps", arguments: { app: "Safari", steps: [{}, {}] }, ok: false, error: "Window closed", screenshots: [] }]);
		expect(steps[0]).toMatchObject({ label: "Stopped in Safari", error: "Window closed" });
		expect(steps.find((step) => step.screenshot)?.screenshot).toBe("two.png");
	});

	it("names steps as the chat does, with an app's bundle id and a shortcut's modifiers", () => {
		const labels = computerUseSteps([
			{ ...entry, id: "a", tool: "launch_app", arguments: { bundle_id: "com.apple.calculator" } },
			{ ...entry, id: "b", tool: "launch_app", arguments: { name: "/Applications/TextEdit.app" } },
			{ ...entry, id: "c", tool: "press_key", arguments: { key: "q", modifiers: ["cmd"] } },
			{ ...entry, id: "d", tool: "press_key", arguments: { key: "return" } },
			{ ...entry, id: "e", tool: "click", arguments: { x: 1, y: 2, modifier: ["cmd"] } },
		]).map((step) => step.label);
		expect(labels).toEqual(["⌘-clicked", "Pressed Return", "Pressed ⌘Q", "Opened TextEdit", "Opened Calculator"]);
	});

	it("never displays typed text, including in an error with no message", () => {
		expect(computerUseSteps([{ ...entry, tool: "type_text", arguments: { text: "private" }, ok: false }])[0]).toMatchObject({ label: "Couldn't type", error: "Action failed" });
	});
});
