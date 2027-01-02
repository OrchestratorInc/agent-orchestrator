// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TrayOrchestratorEntry, TraySessionEntry } from "../shared/tray";

type MenuItem = {
	label?: string;
	sublabel?: string;
	enabled?: boolean;
	type?: string;
	role?: string;
	accelerator?: string;
	checked?: boolean;
	registerAccelerator?: boolean;
	icon?: { reps: { scaleFactor: number; dataURL: string }[]; setTemplateImage: ReturnType<typeof vi.fn> };
	click?: () => void;
	submenu?: MenuItem[];
};

const { FakeTray, trayInstances } = vi.hoisted(() => {
	const trayInstances: FakeTray[] = [];
	class FakeTray {
		title = "";
		tooltip = "";
		template: MenuItem[] = [];
		destroyed = false;
		constructor(public icon: unknown) {
			trayInstances.push(this);
		}
		setImage(icon: unknown) {
			this.icon = icon;
		}
		setTitle(title: string) {
			this.title = title;
		}
		setToolTip(tooltip: string) {
			this.tooltip = tooltip;
		}
		setContextMenu(menu: { template: MenuItem[] }) {
			this.template = menu.template;
		}
		on() {}
		destroy() {
			this.destroyed = true;
		}
	}
	return { FakeTray, trayInstances };
});

const setTemplateImage = vi.hoisted(() => vi.fn());
const accessibility = vi.hoisted(() => ({ enabled: false, listeners: new Map<string, () => void>() }));

vi.mock("electron", () => ({
	app: {
		isPackaged: false,
		getVersion: () => "0.0.0-test",
		isAccessibilitySupportEnabled: () => accessibility.enabled,
		on: (event: string, listener: () => void) => accessibility.listeners.set(event, listener),
		removeListener: (event: string) => accessibility.listeners.delete(event),
	},
	nativeImage: {
		createFromPath: (path: string) => ({
			path,
			resize() {
				return this;
			},
			isEmpty: () => false,
			setTemplateImage,
			getSize: () => ({ width: 20, height: 20 }),
			toBitmap: ({ scaleFactor }: { scaleFactor: number }) => Buffer.alloc(20 * scaleFactor * 20 * scaleFactor * 4),
		}),
		createEmpty: () => {
			const reps: unknown[] = [];
			return {
				reps,
				addRepresentation: (rep: unknown) => reps.push(rep),
				isEmpty: () => reps.length === 0,
				setTemplateImage: vi.fn(),
			};
		},
	},
	Tray: FakeTray,
	Menu: { buildFromTemplate: (template: MenuItem[]) => ({ template }) },
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return { ...actual, existsSync: () => true };
});

import { createTrayController } from "./tray";

function entry(overrides: Partial<TraySessionEntry> & { sessionId: string }): TraySessionEntry {
	return { projectId: "proj-1", projectName: "note-tauri", title: overrides.sessionId, zone: "action", ...overrides };
}

const PNG = "data:image/png;base64,iVBORw0KGgo=";

function bot(name: string, overrides: Partial<TrayOrchestratorEntry> = {}): TrayOrchestratorEntry {
	return { projectId: name, name, icon: { x1: `${PNG}1-${name}`, x2: `${PNG}2-${name}` }, ...overrides };
}

function setup() {
	const openOrchestrator = vi.fn();
	const openSettings = vi.fn();
	const focusWindow = vi.fn();
	const quitCompletely = vi.fn();
	const setStayAwake = vi.fn();
	const controller = createTrayController({ focusWindow, openOrchestrator, openSettings, settingsAccelerator: () => "Command+,", setStayAwake, quitCompletely, locale: "en" });
	if (!controller) throw new Error("expected a tray controller");
	const tray = trayInstances[trayInstances.length - 1];
	return { controller, tray, openOrchestrator, openSettings, setStayAwake, focusWindow, quitCompletely };
}

const labels = (tray: { template: MenuItem[] }) => tray.template.map((item) => item.label ?? item.type);

afterEach(() => {
	trayInstances.length = 0;
	accessibility.enabled = false;
	accessibility.listeners.clear();
	vi.clearAllMocks();
});

describe("createTrayController", () => {
	it("lists Cloud sessions using this computer with Stop", () => {
		const { controller, tray } = setup();
		const stop = vi.fn();
		controller.setLendInUse([{ title: "Cloud session 1a2b3c4d" }], stop);
		expect(tray.template[0]).toMatchObject({ label: "In use by “Cloud session 1a2b3c4d” (screen)", enabled: false });
		const item = tray.template.find((i) => i.label === "Stop Cloud sessions using this computer");
		item?.click?.();
		expect(stop).toHaveBeenCalled();
		controller.setLendInUse([], stop);
		expect(tray.template.some((i) => i.label?.startsWith("In use by"))).toBe(false);
	});

	it("keeps the awake indicator independent of attention counts and renderer resets", () => {
		const { controller, tray } = setup();
		controller.setAwakeState(true);
		expect(tray.title).toBe("");
		expect(tray.icon).toMatchObject({ path: expect.stringContaining("trayAwakeIconTemplate.png") });
		expect(tray.tooltip).toContain("keeping this Mac awake");
		controller.setState({ sessions: [entry({ sessionId: "s1" })] });
		expect(tray.title).toBe("");
		expect(tray.icon).toMatchObject({ reps: expect.any(Array) });
		controller.clear();
		expect(tray.title).toBe("");
		expect(tray.icon).toMatchObject({ path: expect.stringContaining("trayAwakeIconTemplate.png") });
		controller.setAwakeState(null);
		expect(tray.title).toBe("");
		expect(tray.icon).toMatchObject({ reps: expect.any(Array) });
		expect(tray.tooltip).toContain("status unavailable");
		controller.setAwakeState(false);
		expect(tray.title).toBe("");
		expect(tray.tooltip).toBe("Orchestrator");
		expect(tray.icon).toMatchObject({ path: expect.stringContaining("trayIconTemplate.png") });
	});

	it("shows Open, Settings and Quit with no title before any orchestrator or attention", () => {
		const { tray } = setup();
		expect(tray.title).toBe("");
		expect(labels(tray)).toEqual(["Open Orchestrator", "Settings", "separator", "Quit Orchestrator Completely"]);
	});

	it("opens Settings with the settings shortcut shown but not registered globally", () => {
		const { tray, openSettings } = setup();
		const settings = tray.template.find((item) => item.label === "Settings");
		expect(settings).toMatchObject({ accelerator: "Command+,", registerAccelerator: false });
		settings?.click?.();
		expect(openSettings).toHaveBeenCalledTimes(1);
	});

	it("shows Stay Awake with a coffee or check icon only where this Mac supports it", () => {
		const { controller, tray, setStayAwake } = setup();
		controller.setAwakeToggle({ supported: false, on: false });
		expect(labels(tray)).not.toContain("Stay Awake");
		controller.setAwakeToggle({ supported: true, on: true });
		expect(tray.template.find((i) => i.label === "Stay Awake")).toMatchObject({ type: "checkbox", checked: true });
		controller.setState({ sessions: [], stayAwakeIcons: { off: { x1: `${PNG}1-off`, x2: `${PNG}2-off` }, on: { x1: `${PNG}1-on`, x2: `${PNG}2-on` } } });
		const item = tray.template.find((i) => i.label === "Stay Awake");
		expect(item?.type).toBeUndefined();
		expect(item?.icon?.reps.map((rep) => rep.dataURL)).toEqual([`${PNG}1-on`, `${PNG}2-on`]);
		expect(labels(tray)).toEqual(["Stay Awake", "separator", "Open Orchestrator", "Settings", "separator", "Quit Orchestrator Completely"]);
		item?.click?.();
		expect(setStayAwake).toHaveBeenCalledWith(false);
		const flipped = tray.template.find((i) => i.label === "Stay Awake");
		expect(flipped?.icon?.reps.map((rep) => rep.dataURL)).toEqual([`${PNG}1-off`, `${PNG}2-off`]);
		flipped?.click?.();
		expect(setStayAwake).toHaveBeenLastCalledWith(true);
		controller.setAwakeToggle(null);
		expect(labels(tray)).not.toContain("Stay Awake");
	});

	it("hands the explicit quit action to the quitCompletely delegate", () => {
		const { tray, quitCompletely } = setup();
		const quit = tray.template.find((item) => item.label === "Quit Orchestrator Completely");
		expect(quit?.role).toBeUndefined();
		quit?.click?.();
		expect(quitCompletely).toHaveBeenCalledTimes(1);
	});

	it("hands the open action to the focusWindow delegate", () => {
		const { tray, focusWindow } = setup();
		tray.template.find((item) => item.label === "Open Orchestrator")?.click?.();
		expect(focusWindow).toHaveBeenCalledTimes(1);
	});

	it("uses grammatically correct singular for exactly one attention session", () => {
		const { controller, tray } = setup();
		controller.setState({ sessions: [entry({ sessionId: "s1", zone: "action" })] });
		expect(tray.tooltip).toBe("1 session needs attention");
	});

	it("lists orchestrators in the given order above Open, each with its coloured mascot", () => {
		const { controller, tray } = setup();
		controller.setState({ sessions: [entry({ sessionId: "s1" }), entry({ sessionId: "s2" })], orchestrators: [bot("rsrch"), bot("meow")] });
		expect(tray.tooltip).toBe("2 sessions need attention");
		expect(labels(tray)).toEqual(["rsrch", "meow", "separator", "Open Orchestrator", "Settings", "separator", "Quit Orchestrator Completely"]);
		const icon = tray.template[0].icon;
		expect(icon?.reps).toEqual([{ scaleFactor: 1, dataURL: `${PNG}1-rsrch` }, { scaleFactor: 2, dataURL: `${PNG}2-rsrch` }]);
		expect(icon?.setTemplateImage).not.toHaveBeenCalled();
	});

	it("keeps a literal ampersand in orchestrator names and drops an icon that is not a PNG", () => {
		const { controller, tray } = setup();
		controller.setState({ sessions: [], orchestrators: [bot("R&D", { icon: { x1: "javascript:alert(1)", x2: "file:///etc/passwd" } })] });
		expect(tray.template[0].label).toBe("R&&D");
		expect(tray.template[0].icon).toBeUndefined();
	});

	it("hands an orchestrator click to the openOrchestrator delegate", () => {
		const { controller, tray, openOrchestrator } = setup();
		controller.setState({ sessions: [], orchestrators: [bot("diet", { projectId: "proj-9", hostId: "host-2" })] });
		tray.template[0].click?.();
		expect(openOrchestrator).toHaveBeenCalledWith({ projectId: "proj-9", hostId: "host-2" });
	});

	it("marks the icon as a macOS template so the menu bar can tint it", () => {
		setup();
		expect(setTemplateImage).toHaveBeenCalledWith(true);
	});

	it("clears the orchestrators", () => {
		const { controller, tray } = setup();
		controller.setState({ sessions: [entry({ sessionId: "s1" })], orchestrators: [bot("meow")] });
		controller.clear();
		expect(tray.title).toBe("");
		expect(labels(tray)).toEqual(["Open Orchestrator", "Settings", "separator", "Quit Orchestrator Completely"]);
	});

	it("keeps a readable text title for assistive tech instead of drawing the count", () => {
		accessibility.enabled = true;
		const { controller, tray } = setup();
		controller.setAwakeState(true);
		controller.setAwakeState(null);
		controller.setState({ sessions: [entry({ sessionId: "s1" })] });
		expect(tray.title).toBe("? 1");
		expect(tray.icon).toMatchObject({ path: expect.stringContaining("trayAwakeIconTemplate.png") });

		accessibility.enabled = false;
		accessibility.listeners.get("accessibility-support-changed")?.();
		expect(tray.title).toBe("");
		expect(tray.icon).toMatchObject({ reps: expect.any(Array) });
	});

	it("stops listening for accessibility changes when disposed", () => {
		const { controller } = setup();
		expect(accessibility.listeners.has("accessibility-support-changed")).toBe(true);
		controller.dispose();
		expect(accessibility.listeners.has("accessibility-support-changed")).toBe(false);
	});

	it("destroys the tray on dispose", () => {
		const { controller, tray } = setup();
		controller.dispose();
		expect(tray.destroyed).toBe(true);
	});

	it("relocalizes menu labels when setLocale is called", () => {
		const { controller, tray } = setup();
		controller.setState({ sessions: [entry({ sessionId: "s1", zone: "action" })] });
		controller.setLocale("zh-CN");
		expect(tray.tooltip).toBe("1 个会话需要关注");
		expect(labels(tray)).toEqual(["打开 Orchestrator", "设置", "separator", "完全退出 Orchestrator"]);
	});

	it("uses the Russian few and many plural forms in the tooltip", () => {
		const { controller, tray } = setup();
		controller.setLocale("ru");
		const tooltipFor = (count: number) => {
			controller.setState({ sessions: Array.from({ length: count }, (_, i) => entry({ sessionId: `s${i}` })) });
			return tray.tooltip;
		};
		expect([1, 2, 5, 21].map(tooltipFor)).toEqual([
			"1 сессия требует внимания",
			"2 сессии требуют внимания",
			"5 сессий требуют внимания",
			"21 сессия требует внимания",
		]);
	});
});
