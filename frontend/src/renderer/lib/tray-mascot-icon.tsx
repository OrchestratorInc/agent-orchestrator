import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BotMascot } from "../components/bots/BotMascot";
import { botColorVar } from "./bot-palette";
import { TRAY_MENU_ICON_POINTS, type TrayOrchestratorIcon } from "../../shared/tray";

const drawn = new Map<string, Promise<TrayOrchestratorIcon | undefined>>();

function resolveCssVars(markup: string): string {
	const style = getComputedStyle(document.documentElement);
	return markup.replace(/var\((--[\w-]+)\)/g, (match, name: string) => style.getPropertyValue(name).trim() || match);
}

function mascotMarkup(look: string): string | undefined {
	const host = document.createElement("div");
	const root = createRoot(host);
	flushSync(() => root.render(<BotMascot color={look} size="xs" />));
	const svg = host.querySelector("svg");
	const markup = svg ? new XMLSerializer().serializeToString(svg) : undefined;
	root.unmount();
	return markup && resolveCssVars(markup);
}

async function rasterize(markup: string, scale: number): Promise<string> {
	const px = TRAY_MENU_ICON_POINTS * scale;
	const image = new Image();
	image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup.replace("<svg", `<svg width="${px}" height="${px}"`))}`;
	await image.decode();
	const canvas = document.createElement("canvas");
	canvas.width = px;
	canvas.height = px;
	canvas.getContext("2d")?.drawImage(image, 0, 0, px, px);
	return canvas.toDataURL("image/png");
}

async function draw(look: string): Promise<TrayOrchestratorIcon | undefined> {
	// Leaves React's commit first: flushSync cannot run inside an effect.
	await Promise.resolve();
	const markup = mascotMarkup(look);
	if (!markup) return undefined;
	const [x1, x2] = await Promise.all([rasterize(markup, 1), rasterize(markup, 2)]);
	return { x1, x2 };
}

/** A bot's mascot as a menu icon, in the colours the app shows now. Undefined when it cannot be drawn. */
export function trayMascotIcon(look: string): Promise<TrayOrchestratorIcon | undefined> {
	const key = `${look}\n${resolveCssVars(botColorVar(look))}`;
	let icon = drawn.get(key);
	if (!icon) {
		icon = draw(look).catch(() => {
			drawn.delete(key);
			return undefined;
		});
		drawn.set(key, icon);
	}
	return icon;
}
