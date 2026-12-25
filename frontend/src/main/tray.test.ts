// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TraySessionEntry } from "../shared/tray";

type MenuItem = {
	label?: string;
	sublabel?: string;
	enabled?: boolean;
	type?: string;
	role?: string;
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

function setup() {
	const openSession = vi.fn();
	const focusWindow = vi.fn();
	const quitCompletely = vi.fn();
	const controller = createTrayController({ focusWindow, openSession, quitCompletely, locale: "en" });
	if (!controller) throw new Error("expected a tray controller");
	const tray = trayInstances[trayInstances.length - 1];
	return { controller, tray, openSession, focusWindow, quitCompletely };
}

const sessionItems = (tray: { template: MenuItem[] }) =>
	tray.template.filter(
		(item) =>
			typeof item.click === "function" &&
			item.label !== "Show Orchestrator" &&
			item.label !== "Quit Orchestrator Completely",
	);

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
		expect(tray.template.some((i) => i.label === "Stay Awake: keeping this Mac awake" && i.enabled === false)).toBe(true);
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

	it("renders an empty state with no title before any session needs attention", () => {
		const { tray } = setup();
		expect(tray.title).toBe("");
		expect(tray.template.some((i) => i.label === "No sessions need attention" && i.enabled === false)).toBe(true);
		expect(tray.template.some((i) => i.label === "Quit Orchestrator Completely")).toBe(true);
	});

	it("hands the explicit quit action to the quitCompletely delegate", () => {
		const { tray, quitCompletely } = setup();
		const quit = tray.template.find((item) => item.label === "Quit Orchestrator Completely");
		expect(quit?.role).toBeUndefined();
		quit?.click?.();
		expect(quitCompletely).toHaveBeenCalledTimes(1);
	});

	it("hands the show action to the focusWindow delegate", () => {
		const { tray, focusWindow } = setup();
		tray.template.find((item) => item.label === "Show Orchestrator")?.click?.();
		expect(focusWindow).toHaveBeenCalledTimes(1);
	});

	it("uses grammatically correct singular for exactly one attention session", () => {
		const { controller, tray } = setup();
		controller.setState({ sessions: [entry({ sessionId: "s1", zone: "action" })] });
		expect(tray.tooltip).toBe("1 session needs attention");
	});

	it("shows the count and orders merge-ready sessions above needs-you", () => {
		const { controller, tray } = setup();
		controller.setState({
			sessions: [
				entry({ sessionId: "needs", title: "needs you", zone: "action" }),
				entry({ sessionId: "ready", title: "ready", zone: "merge" }),
			],
		});
		expect(tray.title).toBe("");
		expect(tray.tooltip).toBe("2 sessions need attention");
		const labels = tray.template.map((i) => i.label);
		expect(labels).toContain("Ready to merge");
		expect(labels).toContain("Needs you");
		expect(labels.indexOf("Ready to merge")).toBeLessThan(labels.indexOf("Needs you"));
		expect(sessionItems(tray).map((i) => i.label)).toEqual(["ready  ·  note-tauri", "needs you  ·  note-tauri"]);
	});

	it("keeps a literal ampersand in session titles and project names", () => {
		const { controller, tray } = setup();
		controller.setState({ sessions: [entry({ sessionId: "s1", title: "Fix R&D export", projectName: "Q&A" })] });
		expect(sessionItems(tray).map((i) => i.label)).toEqual(["Fix R&&D export  ·  Q&&A"]);
	});

	it("hands a session click to the openSession delegate", () => {
		const { controller, tray, openSession } = setup();
		controller.setState({ sessions: [entry({ sessionId: "s1", title: "one" })] });
		sessionItems(tray)[0].click?.();
		expect(openSession).toHaveBeenCalledWith({ projectId: "proj-1", sessionId: "s1" });
	});

	it("marks the icon as a macOS template so the menu bar can tint it", () => {
		setup();
		expect(setTemplateImage).toHaveBeenCalledWith(true);
	});

	it("caps the menu and notes the overflow", () => {
		const { controller, tray } = setup();
		const many = Array.from({ length: 11 }, (_, i) => entry({ sessionId: `s${i}`, title: `s${i}` }));
		controller.setState({ sessions: many });
		expect(sessionItems(tray)).toHaveLength(8);
		const more = tray.template.find((i) => i.label?.startsWith("More"));
		expect(more?.submenu).toHaveLength(3);
	});

	it("clears back to the empty state", () => {
		const { controller, tray } = setup();
		controller.setState({ sessions: [entry({ sessionId: "s1" })] });
		expect(tray.title).toBe("");
		controller.clear();
		expect(tray.title).toBe("");
		expect(tray.template.some((i) => i.label === "No sessions need attention")).toBe(true);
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
		expect(tray.template.some((i) => i.label === "Needs you")).toBe(true);

		controller.setLocale("zh-CN");
		expect(tray.tooltip).toBe("1 个会话需要关注");
		expect(tray.template.some((i) => i.label === "需要你处理")).toBe(true);
		expect(tray.template.some((i) => i.label === "显示 Orchestrator")).toBe(true);
		expect(tray.template.some((i) => i.label === "完全退出 Orchestrator")).toBe(true);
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
