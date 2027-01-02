import { describe, expect, it, vi } from "vitest";
import { appI18n, createAppI18n, enMessages } from "../i18n";
import ja from "../i18n/ja.json";
import { useUiStore } from "../stores/ui-store";
import { buildChoiceCommands, buildSettingsCommands, buildShortcutCommands, choiceValue, searchSettings, type PalettePreferences } from "./palette-registry";
import { filterCommands } from "./command-palette";

const { captureRendererEventMock } = vi.hoisted(() => ({
	captureRendererEventMock: vi.fn().mockResolvedValue(true),
}));

vi.mock("./telemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("./telemetry")>()),
	captureRendererEvent: captureRendererEventMock,
}));

const t = appI18n.t.bind(appI18n);

describe("palette registry", () => {
	it("offers shortcut actions by their localized names, search-only", () => {
		const items = buildShortcutCommands(t);
		const sidebar = items.find((item) => item.id === "shortcut:toggle-sidebar");
		expect(sidebar).toMatchObject({ title: "Toggle sidebar", searchOnly: true, action: { kind: "run-shortcut", shortcut: "toggle-sidebar" } });
		// The palette's own openers and actions it already lists are left out.
		for (const id of ["command-palette", "quick-open-file", "jump-to-session", "open-settings", "new-session", "open-orchestrator"]) {
			expect(items.some((item) => item.id === `shortcut:${id}`)).toBe(false);
		}
	});

	it("offers session commands only while a session is on screen", () => {
		const offSession = buildShortcutCommands(t).map((item) => item.id);
		const local = buildShortcutCommands(t, { session: "local" }).map((item) => item.id);
		const elsewhere = buildShortcutCommands(t, { session: "elsewhere" }).map((item) => item.id);
		for (const id of ["toggle-diff", "archive-session", "open-in-editor", "new-shell-terminal", "close-shell-terminal", "previous-tab"]) {
			expect(offSession).not.toContain(`shortcut:${id}`);
			expect(local).toContain(`shortcut:${id}`);
		}
		// Only a session on this machine has a worktree path to copy.
		expect(local).toContain("shortcut:copy-session-path");
		expect(elsewhere).not.toContain("shortcut:copy-session-path");
		expect(elsewhere).toContain("shortcut:toggle-diff");
		// App-wide commands are always there.
		expect(offSession).toContain("shortcut:toggle-sidebar");
		expect(offSession).toContain("shortcut:previous-session");
	});

	it("leaves out Toggle browser DevTools, which only the main process can run", () => {
		expect(buildShortcutCommands(t, { session: "local" }).some((item) => item.id === "shortcut:toggle-browser-devtools")).toBe(false);
	});

	it("offers the split shortcuts only while split panes are on", () => {
		const off = buildShortcutCommands(t, { session: "local" }).map((item) => item.id);
		const on = buildShortcutCommands(t, { splitPanes: true, session: "local" }).map((item) => item.id);
		expect(off).not.toContain("shortcut:split-shell-terminal");
		expect(off).not.toContain("shortcut:split-shell-terminal-down");
		expect(on).toContain("shortcut:split-shell-terminal");
		expect(on).toContain("shortcut:split-shell-terminal-down");
	});

	it("follows the settings catalog's visibility rules", () => {
		const regular = buildSettingsCommands(t, { developerMode: false, diagnostics: false }).map((item) => item.id);
		const developer = buildSettingsCommands(t, { developerMode: true, diagnostics: true }).map((item) => item.id);
		expect(regular).toContain("setting:harness");
		expect(regular).toContain("setting:remote-hosts");
		expect(regular).not.toContain("setting:diagnostics");
		expect(developer).toContain("setting:harness");
		expect(developer).toContain("setting:remote-hosts");
		expect(developer).toContain("setting:diagnostics");
	});

	it("offers Developer Mode rows only in Developer Mode and Window translucency only on macOS", () => {
		const regular = buildSettingsCommands(t, { developerMode: false, diagnostics: false }).map((item) => item.id);
		const developerMac = buildSettingsCommands(t, { developerMode: true, diagnostics: false, mac: true }).map((item) => item.id);
		for (const id of ["split-panes", "transparency"]) {
			expect(regular).not.toContain(`setting:${id}`);
			expect(developerMac).toContain(`setting:${id}`);
		}
		expect(regular).toContain("setting:cli-link");
		expect(regular).not.toContain("setting:interface-v2");
		expect(regular).toContain("setting:pointer-cursor");
		expect(regular).toContain("setting:open-orchestrator-on-project-click");
		expect(buildSettingsCommands(t, { developerMode: false, diagnostics: false, windows: true }).map((command) => command.id)).not.toContain("setting:cli-link");
		// Side chats have no setting: they are always on.
		expect(regular).not.toContain("setting:side-chats");
		expect(developerMac).not.toContain("setting:side-chats");
	});

	it("lists only rows the settings pages still show", () => {
		const ids = buildSettingsCommands(t, { developerMode: true, diagnostics: true, mac: true }).map((item) => item.id);
		// Closed-lid keep awake is part of Keep this Mac awake.
		expect(ids).not.toContain("setting:keep-awake-lid");
		expect(ids).toContain("setting:color-theme");
		expect(ids).toContain("setting:computer-use");
	});

	it("names a row's page beside it and keeps page keywords on the page row", () => {
		const items = buildSettingsCommands(t, { developerMode: false, diagnostics: false });
		const tailscale = items.find((item) => item.id === "setting:use-tailscale");
		expect(tailscale?.title).toBe("Use Tailscale");
		expect(tailscale?.subtitle).toBe(t("settings.mobile"));
		expect(tailscale?.action).toEqual({ kind: "open-settings-section", section: "mobile", focus: t("mobile.useTailscale.label") });
		// Accounts live on the Harness page, so an accounts search lands there.
		expect(filterCommands(items, "codex accounts")[0]?.action).toMatchObject({ kind: "open-settings-section", section: "harness" });
		// API keys are set from a harness's Account, so a key search lands there too.
		for (const query of ["api key", "agent login"]) expect(filterCommands(items, query)[0]?.id).toBe("setting:harness");
		for (const query of ["tailnet", "tls"]) expect(filterCommands(items, query)[0]?.id).toBe("setting:use-tailscale");
		expect(filterCommands(items, "pair phone")[0]?.id).toBe("setting:mobile");
		for (const query of ["tunnel", "cloudflared", "encryption"]) expect(filterCommands(items, query)[0]?.id, query).toBe("setting:mobile");
		// "lan" also starts "Language", which ranks first.
		expect(filterCommands(items, "lan").slice(0, 2).map((item) => item.id)).toEqual(["setting:language", "setting:mobile"]);
		expect(filterCommands(items, "color theme")[0]?.id).toBe("setting:color-theme");
		expect(filterCommands(items, "dark mode")[0]?.id).toBe("setting:theme");
		// Sound lives with the rest of this computer's notifications.
		expect(items.find((item) => item.id === "setting:sound")?.subtitle).toBe(t("settings.notifications"));
		expect(filterCommands(items, "mentions")[0]?.id).toBe("setting:notifications");
		expect(items.find((item) => item.id === "setting:manage-notifications")?.action).toEqual({ kind: "open-settings-section", section: "notifications", focus: t("settings.notifications.manage") });
	});

	it("leaves out Sound and Manage notifications while notifications are off, as their page does", () => {
		const ids = buildSettingsCommands(t, { developerMode: false, diagnostics: false, notificationsEnabled: false }).map((item) => item.id);
		expect(ids).toContain("setting:notifications");
		expect(ids).not.toContain("setting:sound");
		expect(ids).not.toContain("setting:manage-notifications");
	});

	it("lands a row on itself and a page on its top", () => {
		const items = buildSettingsCommands(t, { developerMode: false, diagnostics: false });
		expect(items.find((item) => item.id === "setting:theme")?.action).toEqual({ kind: "open-settings-section", section: "general", focus: t("settings.theme") });
		expect(items.find((item) => item.id === "setting:updates")?.action).toEqual({ kind: "open-settings-section", section: "updates" });
	});

	const prefs: PalettePreferences = {
		themePreference: "dark",
		themeStyle: "nord",
		locale: "en",
		terminalClickMode: "app",
		chatSendKeyMode: "enter",
		chatFollowUpMode: "queue",
		toggles: { "render-math": true, sound: false },
	};

	it("flips a switch in place and shows it as a switch", () => {
		const items = buildSettingsCommands(t, { developerMode: false, diagnostics: false, prefs });
		const math = items.find((item) => item.id === "setting:render-math");
		const sound = items.find((item) => item.id === "setting:sound");
		expect(math).toMatchObject({ toggled: true, keepOpen: true, action: { kind: "run" } });
		expect(sound).toMatchObject({ toggled: false, keepOpen: true, action: { kind: "run" } });
	});

	it("opens Orchestrator V2's row rather than flipping it, so its pop-up still asks", () => {
		const command = buildSettingsCommands(t, { developerMode: false, diagnostics: false, prefs }).find((item) => item.id === "setting:orchestrator-v2");
		expect(command?.action).toEqual({ kind: "open-settings-section", section: "general", focus: "Orchestrator V2" });
	});

	it("records telemetry when toggling open-orchestrator-on-project-click from the palette", () => {
		captureRendererEventMock.mockClear();
		useUiStore.setState({ openOrchestratorOnProjectClick: true });
		try {
			const offCmd = buildSettingsCommands(t, {
				developerMode: false,
				diagnostics: false,
				prefs: { ...prefs, toggles: { "open-orchestrator-on-project-click": true } },
			}).find((item) => item.id === "setting:open-orchestrator-on-project-click");
			expect(offCmd?.action?.kind).toBe("run");
			if (offCmd?.action?.kind === "run") offCmd.action.run();
			expect(useUiStore.getState().openOrchestratorOnProjectClick).toBe(false);
			expect(captureRendererEventMock).toHaveBeenCalledWith("ao.projects.click_target_changed", {
				opens_orchestrator: false,
				source: "cmdk",
			});

			const onCmd = buildSettingsCommands(t, {
				developerMode: false,
				diagnostics: false,
				prefs: { ...prefs, toggles: { "open-orchestrator-on-project-click": false } },
			}).find((item) => item.id === "setting:open-orchestrator-on-project-click");
			expect(onCmd?.action?.kind).toBe("run");
			if (onCmd?.action?.kind === "run") onCmd.action.run();
			expect(useUiStore.getState().openOrchestratorOnProjectClick).toBe(true);
			expect(captureRendererEventMock).toHaveBeenCalledWith("ao.projects.click_target_changed", {
				opens_orchestrator: true,
				source: "cmdk",
			});
		} finally {
			useUiStore.setState({ openOrchestratorOnProjectClick: true });
		}
	});

	it("opens a choice list from its setting, naming the current choice", () => {
		const items = buildSettingsCommands(t, { developerMode: false, diagnostics: false, prefs });
		expect(items.find((item) => item.id === "setting:theme")).toMatchObject({
			state: t("settings.theme.dark"),
			action: { kind: "open-view", view: { mode: "choices", menu: "theme" } },
		});
		expect(items.find((item) => item.id === "setting:chat-follow-up")).toMatchObject({
			state: t("settings.chatFollowUp.queue"),
			action: { kind: "open-view", view: { mode: "choices", menu: "chat-follow-up" } },
		});
		const followUpChoices = buildChoiceCommands("chat-follow-up", t, prefs);
		expect(followUpChoices.map((choice) => ({ id: choice.id, checked: choice.checked }))).toEqual([
			{ id: "choice:chat-follow-up:queue", checked: true },
			{ id: "choice:chat-follow-up:steer", checked: false },
		]);
		expect(items.find((item) => item.id === "setting:color-theme")?.state).toBe("Nord");
	});

	it("checks the current choice and keeps the list open after a pick", () => {
		const rows = buildChoiceCommands("theme", t, prefs);
		expect(rows.map((row) => row.id)).toEqual(["choice:theme:light", "choice:theme:dark", "choice:theme:system"]);
		expect(rows.filter((row) => row.checked).map((row) => row.id)).toEqual(["choice:theme:dark"]);
		expect(rows.every((row) => row.keepOpen)).toBe(true);
		expect(choiceValue("choice:color-theme:nord")).toBe("nord");
		expect(choiceValue("setting:theme")).toBeUndefined();
	});

	it("finds a list by one of its options rather than listing the option", () => {
		const items = buildSettingsCommands(t, { developerMode: false, diagnostics: false, prefs });
		expect(filterCommands(items, "nord")[0]?.id).toBe("setting:color-theme");
		expect(items.some((item) => item.id.startsWith("choice:"))).toBe(false);
	});

	describe("settings search", () => {
		const general = { id: "general" as const, label: "General" };
		const regular = { developerMode: false, diagnostics: false };

		it("finds a row by a synonym and lands on it, on its page", () => {
			expect(searchSettings(t, "dark mode", [general], regular)[0]).toEqual({ id: "setting:theme", section: "general", title: "Theme", focus: "Theme" });
		});

		it("finds and targets the localized row by either its English or displayed title", () => {
			const jaT = createAppI18n("ja", { en: enMessages, ja }).getFixedT("ja");
			const pages = [{ ...general, label: jaT("settings.general") }];
			const title = "チャットの送信キー";
			for (const query of ["Chat send key", title]) {
				expect(searchSettings(jaT, query, pages, regular)[0]).toEqual({
					id: "setting:chat-send-key", section: "general", title, focus: title,
				});
			}
		});

		it("searches only the pages the rail shows and the rows those pages show", () => {
			const diagnostics = { id: "diagnostics" as const, label: "Diagnostics" };
			const developer = { developerMode: true, diagnostics: true };
			expect(searchSettings(t, "diagnostics", [general], developer)).toEqual([]);
			expect(searchSettings(t, "diagnostics", [general, diagnostics], developer)[0]).toMatchObject({ section: "diagnostics", focus: undefined });
			expect(searchSettings(t, "split panes", [general], regular)).toEqual([]);
			expect(searchSettings(t, "split panes", [general], developer)[0]).toMatchObject({ section: "general", focus: "Split panes" });
			// Updates shows the Feature build row only in Developer mode.
			const updates = { id: "updates" as const, label: "Updates" };
			expect(searchSettings(t, "preview build", [updates], regular)).toEqual([]);
			expect(searchSettings(t, "preview build", [updates], developer)[0]).toMatchObject({ section: "updates", focus: "Feature build" });
		});

		it("finds a page the index does not name by its rail label", () => {
			expect(searchSettings(t, "upgr", [general, { id: "billing", label: "Upgrade" }], regular)[0]).toEqual({ id: "setting:billing", section: "billing", title: "Upgrade", focus: undefined });
		});
	});
});
