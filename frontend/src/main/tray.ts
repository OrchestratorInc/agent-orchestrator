import { existsSync } from "node:fs";
import path from "node:path";
import { app, Menu, nativeImage, Tray, type MenuItemConstructorOptions, type NativeImage } from "electron";
import { buildTrayIconWithLabel } from "./tray-badge";
// A tray-only catalog: importing the renderer's catalogs put every locale file
// (1.3 MB) into main.js. Regenerate with `node scripts/sync-tray-catalog.mjs`.
import { trayCatalogs, type TrayMessageKey } from "./tray-catalog.generated";
import type { AppLocale } from "../shared/ui-locale";
import type { AwakeToggleState } from "./awake-tray";

type MessageKey = TrayMessageKey;
type PluralMessageKey = TrayMessageKey extends infer Key extends string
	? Key extends `${infer Base}_${"one" | "other"}`
		? Base
		: never
	: never;

function catalogFor(locale: AppLocale): Record<TrayMessageKey, string> & Partial<Record<string, string>> {
	return trayCatalogs[locale] ?? trayCatalogs.en;
}
import type { TrayAttentionState, TrayOpenOrchestratorTarget, TrayOrchestratorEntry, TrayOrchestratorIcon, TrayStayAwakeIcons } from "../shared/tray";

function format(template: string, vars: Record<string, string | number>): string {
	return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => String(vars[key] ?? match));
}

function isPngDataUrl(value: unknown): value is string {
	return typeof value === "string" && value.startsWith("data:image/png;base64,");
}

function trayIconPath(name = "trayIconTemplate.png"): string | undefined {
	const candidate = app.isPackaged
		? path.join(process.resourcesPath, name)
		: path.join(__dirname, "../../assets", name);
	return existsSync(candidate) ? candidate : undefined;
}

export type TrayController = {
	setState(state: TrayAttentionState): void;
	setLocale(locale: AppLocale): void;
	setAwakeState(active: boolean | null): void;
	setAwakeToggle(state: AwakeToggleState | null): void;
	/** Cloud sessions using this computer's screen now, with Stop (ADR 0010). */
	setLendInUse(sessions: { title: string }[], stop: () => void): void;
	refreshMenu(): void;
	clear(): void;
	dispose(): void;
};

export type TrayControllerOptions = {
	focusWindow: () => void;
	openOrchestrator: (target: TrayOpenOrchestratorTarget) => void;
	openSettings: () => void;
	settingsAccelerator?: () => string | undefined;
	setStayAwake?: (on: boolean) => void;
	quitCompletely: () => void;
	locale: AppLocale;
	iconPath?: string;
};

export function createTrayController(options: TrayControllerOptions): TrayController | null {
	const iconPath = options.iconPath ?? trayIconPath();
	if (!iconPath) return null;
	const loadedIcon = nativeImage.createFromPath(iconPath);
	if (loadedIcon.isEmpty()) return null;
	const icon = process.platform === "linux" ? loadedIcon.resize({ width: 32, height: 32 }) : loadedIcon;
	icon.setTemplateImage(true);
	const awakeIconPath = options.iconPath ? undefined : trayIconPath("trayAwakeIconTemplate.png");
	const loadedAwakeIcon = awakeIconPath ? nativeImage.createFromPath(awakeIconPath) : icon;
	const awakeIcon = loadedAwakeIcon.isEmpty() ? icon : loadedAwakeIcon;
	awakeIcon.setTemplateImage(true);

	const tray = new Tray(icon);
	let attentionCount = 0;
	let orchestrators: TrayOrchestratorEntry[] = [];
	let orchestratorIcons = new Map<string, NativeImage>();
	let awake: boolean | null = false;
	let awakeToggle: AwakeToggleState | null = null;
	let stayAwakeIcons: TrayStayAwakeIcons | undefined;
	let lendInUse: { title: string }[] = [];
	let stopLend: () => void = () => undefined;
	let lastAwake = false;
	let locale = options.locale;
	let catalog = catalogFor(locale);

	const t = (key: MessageKey, vars?: Record<string, string | number>): string => {
		const raw = catalog[key] ?? key;
		return vars ? format(raw, vars) : raw;
	};

	const tPlural = (base: PluralMessageKey, count: number): string => {
		const form = new Intl.PluralRules(locale).select(count);
		return format(catalog[`${base}_${form}`] ?? catalog[`${base}_other`], { count });
	};

	const orchestratorIcon = (icon: TrayOrchestratorIcon | undefined): NativeImage | undefined => {
		if (!icon || !isPngDataUrl(icon.x1) || !isPngDataUrl(icon.x2)) return undefined;
		const cached = orchestratorIcons.get(icon.x2);
		if (cached) return cached;
		const image = nativeImage.createEmpty();
		image.addRepresentation({ scaleFactor: 1, dataURL: icon.x1 });
		image.addRepresentation({ scaleFactor: 2, dataURL: icon.x2 });
		if (image.isEmpty()) return undefined;
		orchestratorIcons.set(icon.x2, image);
		return image;
	};
	const keptIcons = () => new Set([...orchestrators.flatMap((entry) => (entry.icon ? [entry.icon.x2] : [])), stayAwakeIcons?.off.x2, stayAwakeIcons?.on.x2]);

	const orchestratorItem = (entry: TrayOrchestratorEntry): MenuItemConstructorOptions => {
		const icon = orchestratorIcon(entry.icon);
		return {
			label: entry.name.replaceAll("&", "&&"),
			...(icon ? { icon } : {}),
			click: () => options.openOrchestrator({ projectId: entry.projectId, hostId: entry.hostId }),
		};
	};

	const render = () => {
		const count = attentionCount;
		const baseIcon = lastAwake ? awakeIcon : icon;
		const badgeLabel = [lastAwake && awake === null ? "?" : "", count > 0 ? String(count) : ""].filter(Boolean).join(" ");
		// The drawn badge uses pre-rasterized SF Pro glyphs so it aligns with the
		// icon; keep the text title when a screen reader is active, because that
		// title is what VoiceOver reads.
		const accessibleText = app.isAccessibilitySupportEnabled?.() === true;
		const renderedIcon = accessibleText || options.iconPath ? baseIcon : buildTrayIconWithLabel(baseIcon, badgeLabel);
		tray.setImage(renderedIcon);
		tray.setTitle(accessibleText || renderedIcon === baseIcon ? badgeLabel : "");
		const awakeLabel = awake === true ? t("tray.awakeActive") : awake === null && lastAwake ? t("tray.awakeUnknown") : "";
		tray.setToolTip([count > 0 ? tPlural("tray.attentionTooltip", count) : "Orchestrator", awakeLabel].filter(Boolean).join(" — "));

		const items: MenuItemConstructorOptions[] = [];
		if (lendInUse.length > 0) {
			for (const session of lendInUse) {
				items.push({ label: t("cloudLend.inUse", { session: session.title }).replaceAll("&", "&&"), enabled: false });
			}
			items.push({ label: t("cloudLend.stop"), click: () => stopLend() }, { type: "separator" });
		}
		if (orchestrators.length > 0) {
			items.push(...orchestrators.map(orchestratorItem), { type: "separator" });
		}
		const stayAwake = awakeToggle;
		if (stayAwake?.supported && options.setStayAwake) {
			const setStayAwake = options.setStayAwake;
			// A checkbox adds macOS's state column to every row, so the icon shows the state; the checkbox is the fallback.
			const icon = orchestratorIcon(stayAwake.on ? stayAwakeIcons?.on : stayAwakeIcons?.off);
			items.push({
				label: t("awake.title"),
				...(icon ? { icon } : { type: "checkbox", checked: stayAwake.on }),
				click: () => {
					const on = !stayAwake.on;
					awakeToggle = { ...stayAwake, on };
					render();
					setStayAwake(on);
				},
			}, { type: "separator" });
		}
		const settingsAccelerator = options.settingsAccelerator?.();
		items.push(
			{ label: t("tray.open"), click: () => options.focusWindow() },
			{
				label: t("settings.title"),
				...(settingsAccelerator ? { accelerator: settingsAccelerator, registerAccelerator: false } : {}),
				click: () => options.openSettings(),
			},
			{ type: "separator" },
			{ label: t("tray.quit"), click: () => options.quitCompletely() },
		);
		tray.setContextMenu(Menu.buildFromTemplate(items));
	};

	// Re-render when a screen reader comes or goes so the title reflects the
	// accessible-text mode immediately instead of waiting for the next update.
	if (process.platform !== "darwin") tray.on("click", () => options.focusWindow());
	const onAccessibilityChange = () => render();
	app.on("accessibility-support-changed", onAccessibilityChange);
	render();

	return {
		setState(state) {
			attentionCount = state.sessions?.length ?? 0;
			orchestrators = state.orchestrators ?? [];
			if (state.stayAwakeIcons) stayAwakeIcons = state.stayAwakeIcons;
			const kept = keptIcons();
			orchestratorIcons = new Map([...orchestratorIcons].filter(([key]) => kept.has(key)));
			render();
		},
		setLocale(next) {
			locale = next;
			catalog = catalogFor(locale);
			render();
		},
		setAwakeState(active) {
			if (awake === active) return;
			awake = active;
			if (active !== null) lastAwake = active;
			render();
		},
		setAwakeToggle(state) {
			awakeToggle = state;
			render();
		},
		setLendInUse(next, stop) {
			lendInUse = next;
			stopLend = stop;
			render();
		},
		refreshMenu() {
			render();
		},
		clear() {
			attentionCount = 0;
			orchestrators = [];
			const kept = keptIcons();
			orchestratorIcons = new Map([...orchestratorIcons].filter(([key]) => kept.has(key)));
			render();
		},
		dispose() {
			app.removeListener("accessibility-support-changed", onAccessibilityChange);
			tray.destroy();
		},
	};
}
