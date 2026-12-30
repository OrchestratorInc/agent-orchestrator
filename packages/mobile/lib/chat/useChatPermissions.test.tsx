import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalMode, ChatConfigOption, ChatModel, ConversationSnapshot } from "./types";

vi.mock("react-native", () => ({ BackHandler: { addEventListener: () => ({ remove: () => {} }) }, Keyboard: { addListener: () => ({ remove: () => {} }) } }));

import { toSnapshot, type WireSnapshot } from "./wire";
import { turnSettingsRows, turnSettingWrite } from "./turnSettingsModel";
import { pendingSwitchChoices, permissionChoices, permissionsFixed, switchBackMode, useChatPermissions } from "./useChatPermissions";

const snapshot = (over: Partial<ConversationSnapshot> = {}): ConversationSnapshot => ({
	conversationId: "c",
	sessionId: "s",
	harness: "claude-code",
	mode: "chat",
	controller: { state: "ready" },
	latestSequence: 0,
	oldestSequence: 0,
	hasMoreBefore: false,
	turns: [],
	items: [],
	settings: { model: "opus", approvalMode: "auto" },
	capabilities: [],
	...over,
});

let renderer: ReactTestRenderer | undefined;
let permissions: ReturnType<typeof useChatPermissions>;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.unstubAllGlobals(); });

function render(over: { snapshot?: ConversationSnapshot; disabled?: boolean; pendingSwitch?: Parameters<typeof useChatPermissions>[0]["pendingSwitch"] } = {}) {
	const onSettings = vi.fn(() => Promise.resolve());
	const onOption = vi.fn(() => Promise.resolve([] as ChatConfigOption[]));
	function Harness() {
		permissions = useChatPermissions({ snapshot: over.snapshot ?? snapshot(), models: [], options: [], disabled: over.disabled, onSettings, onOption, pendingSwitch: over.pendingSwitch });
		return null;
	}
	act(() => { renderer = create(<Harness />); });
	return { onSettings, onOption };
}

describe("chat permissions", () => {
	it("fixes a V2 orchestrator's permissions only when its agent can bypass them", () => {
		expect(permissionsFixed(true, "claude-code")).toBe(true);
		expect(permissionsFixed(true, undefined)).toBe(true);
		expect(permissionsFixed(true, "agy")).toBe(false);
		expect(permissionsFixed(false, "claude-code")).toBe(false);
	});

	it("offers the modes in desktop's words, each with the look of what it does", () => {
		render();
		expect(permissions.choices.map((choice) => [choice.value, choice.label, choice.selected, choice.look])).toEqual([
			["default", "Use agent permissions", false, "default"],
			["accept-edits", "Accept edits", false, "accept-edits"],
			["auto", "Auto-approve", true, "auto"],
			["bypass-permissions", "Bypass permissions", false, "bypass-permissions"],
		]);
	});

	// Codex's default is full access, so it looks like bypassing.
	it("gives Codex's full access the look of bypassing", () => {
		render({ snapshot: snapshot({ harness: "codex", settings: { model: "opus" } }) });
		expect(permissions.choices[0]).toMatchObject({ label: "Full access", look: "bypass-permissions", selected: true });
	});

	// Antigravity is not offered bypass-permissions, yet an older chat can be
	// saved with it; the button must still show it, in the warning look.
	it("keeps an Antigravity chat's saved bypass mode selected, with its warning look", () => {
		render({ snapshot: snapshot({ harness: "agy", settings: { model: "opus", approvalMode: "bypass-permissions" } }) });
		expect(permissions.choices.filter((choice) => choice.selected)).toEqual([
			expect.objectContaining({ value: "bypass-permissions", label: "Bypass permissions", look: "bypass-permissions" }),
		]);
		// Not a second "Auto-approve" beside `auto`.
		expect(permissions.choices.filter((choice) => choice.label === "Auto-approve").map((choice) => choice.value)).toEqual(["auto"]);
	});

	// A mode newer than this app.
	it.each([["codex", "some-new-mode", "Some new mode"], ["claude-code", "some-new-mode", "Some new mode"]])("shows a %s chat's unrecognised mode %s as the one in force, and keeps it in other saves", (harness, mode, label) => {
		const unrecognised = snapshot({ harness, settings: { model: "opus", approvalMode: mode as ApprovalMode } });
		const { onSettings } = render({ snapshot: unrecognised });
		expect(permissions.choices).toHaveLength(5);
		expect(permissions.choices.filter((choice) => choice.selected)).toEqual([
			expect.objectContaining({ value: mode, label, description: undefined }),
		]);
		act(() => permissions.choose(mode));
		expect(onSettings).not.toHaveBeenCalled();
		const model = turnSettingsRows(unrecognised, [{ id: "opus", displayName: "Opus" }, { id: "sonnet", displayName: "Sonnet" }] as ChatModel[], []).find((row) => row.id === "model")!;
		expect(turnSettingWrite(unrecognised.settings, model, "sonnet")).toMatchObject({ settings: { model: "sonnet", approvalMode: mode } });
	});

	it("names an unrecognised mode when the picked agent cannot run in it", () => {
		const pick = pendingSwitchChoices({ harness: "pi", label: "Pi", modes: ["default"], onPick: () => {} }, "some-new-mode" as ApprovalMode);
		expect(pick.mode).toBe("default");
		expect(pick.note).toBe("Pi can't run in Some new mode. It will start in Use agent permissions.");
	});

	it("saves a new mode and leaves the one in force alone", () => {
		const { onSettings } = render();
		act(() => permissions.choose("auto"));
		expect(onSettings).not.toHaveBeenCalled();
		act(() => permissions.choose("bypass-permissions"));
		expect(onSettings).toHaveBeenCalledExactlyOnceWith({ model: "opus", approvalMode: "bypass-permissions" });
	});

	it("is busy while the conversation cannot take a change", () => {
		render({ disabled: true });
		expect(permissions.busy).toBe(true);
	});

	// Don't Ask refuses what is not allowed: AO has no mode for it, and it must
	// not share Manual's hand, so it is marked to take its own icon.
	it("marks Claude's Don't Ask, and only it, as refusing", () => {
		const options: ChatConfigOption[] = [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", choices: [
			{ value: "default", name: "Manual", permissionMode: "default" },
			{ value: "dontAsk", name: "Don't Ask" },
			{ value: "bypassPermissions", name: "Bypass Permissions", permissionMode: "bypass-permissions" },
		] }];
		const { choices } = permissionChoices(snapshot({ capabilities: ["config_options"] }), [], options);
		expect(choices.map((choice) => [choice.value, Boolean(choice.refuses), choice.look])).toEqual([
			["default", false, "default"],
			["dontAsk", true, undefined],
			["bypassPermissions", false, "bypass-permissions"],
		]);
	});

	// Another agent picked for the next message: its modes, as desktop's picker
	// shows them, and the one it will start in.
	it("shows the picked agent's modes, the one it will start in selected", () => {
		const pick = { harness: "codex", label: "Codex", onPick: () => {} };
		// The chat's own mode, where the agent runs it.
		expect(pendingSwitchChoices(pick, "auto").choices.map((choice) => [choice.value, choice.label, choice.selected])).toEqual([
			["default", "Full access", false],
			["accept-edits", "Ask for approval", false],
			["auto", "Approve for me", true],
			["bypass-permissions", "Bypass permissions", false],
		]);
		// One picked for the switch wins.
		expect(pendingSwitchChoices({ ...pick, approvalMode: "default" }, "auto").mode).toBe("default");
	});

	it("offers a read-only Codex no looser mode, running or picked", () => {
		const readOnly = [expect.objectContaining({ label: "Read only", selected: true })];
		// What this daemon sends, then what 0.16.2 sends for a Codex subagent.
		for (const settings of [{ readOnly: true }, { approvalMode: "ask" }]) {
			render({ snapshot: toSnapshot({ ...snapshot({ harness: "codex" }), settings } as unknown as WireSnapshot) });
			expect(permissions.choices).toEqual(readOnly);
			act(() => renderer?.unmount());
		}
		const running = render({ snapshot: snapshot({ harness: "codex", codexReadOnly: true, settings: { readOnly: true } }) });
		expect(permissions.choices).toEqual(readOnly);
		expect(permissions.note).toContain("Start a new session");
		act(() => permissions.choose("ask"));
		expect(running.onSettings).not.toHaveBeenCalled();
		act(() => renderer?.unmount());

		// No switch marker loaded, and Claude in a mode of its own since.
		const onPick = vi.fn();
		render({ snapshot: snapshot({ codexReadOnly: true, settings: { approvalMode: "bypass-permissions" } }), pendingSwitch: { harness: "codex", label: "Codex", onPick } });
		expect(permissions.choices).toEqual(readOnly);
		expect(permissions.note).toContain("Start a new session");
		act(() => permissions.choose("ask"));
		expect(onPick).not.toHaveBeenCalled();
	});

	it("offers the mode the chat had before this agent came in, while the agent keeps the one it started in", () => {
		const marker = (detail: Record<string, unknown>) => ({ kind: "activity" as const, id: "switch", sequence: 1, revision: 1, activityKind: "system" as const, status: "completed" as const, summary: "", createdAt: "", detail: { event: "provider_switch", ...detail } });
		const items = [marker({ targetHarness: "pi", permissionMode: "bypass-permissions", chatPermissionMode: "default" })];
		expect(switchBackMode({ harness: "pi", items }, "bypass-permissions")).toBe("default");
		expect(switchBackMode({ harness: "pi", items }, "auto")).toBeUndefined();
		expect(switchBackMode({ harness: "codex", items }, "bypass-permissions")).toBeUndefined();
		const reset = [...items, marker({ event: "context_reset", targetHarness: "pi", permissionMode: "bypass-permissions" })];
		expect(switchBackMode({ harness: "pi", items: reset }, "bypass-permissions")).toBeUndefined();
	});

	it("starts an agent that cannot run the chat's mode in its first, and says so", () => {
		const pi = pendingSwitchChoices({ harness: "pi", label: "Pi", modes: ["bypass-permissions"], onPick: () => {} }, "auto");
		expect(pi.mode).toBe("bypass-permissions");
		expect(pi.note).toBe("Pi can't run in Auto-approve. It will start in Bypass permissions.");
		expect(pi.choices.filter((choice) => choice.disabled).map((choice) => choice.value)).toEqual(["default", "accept-edits", "auto"]);
		expect(pi.choices.find((choice) => choice.value === "auto")?.description).toBe("Pi can't run in this mode");
	});

	it("saves a pick to the switch, not the chat, and never one the agent cannot run", () => {
		const onPick = vi.fn();
		const { onSettings, onOption } = render({ pendingSwitch: { harness: "pi", label: "Pi", modes: ["auto", "bypass-permissions"], onPick } });
		act(() => permissions.choose("default"));
		expect(onPick).not.toHaveBeenCalled();
		act(() => permissions.choose("bypass-permissions"));
		expect(onPick).toHaveBeenCalledExactlyOnceWith("bypass-permissions");
		expect(onSettings).not.toHaveBeenCalled();
		expect(onOption).not.toHaveBeenCalled();
	});

	it("offers nothing for a picked agent whose mode the switch cannot carry", () => {
		const { onSettings, onOption } = render({ pendingSwitch: null });
		expect(permissions.choices).toEqual([]);
		act(() => permissions.choose("default"));
		expect(onSettings).not.toHaveBeenCalled();
		expect(onOption).not.toHaveBeenCalled();
	});
});
