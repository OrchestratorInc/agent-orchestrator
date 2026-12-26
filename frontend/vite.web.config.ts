import { fileURLToPath, URL } from "node:url";
import type { Plugin, PluginOption } from "vite";
import { defineConfig } from "vitest/config";
import renderer, { CLOUD_CP_ORIGINS, inlineScriptHashes, SHARE_CONTENT_ORIGINS } from "./vite.renderer.config";

const DESKTOP_ENTRY = "/src/renderer/main.tsx";
const FONT_PRELOAD = /<link rel="preload"[^>]*>/;
const MAC_TRANSLUCENCY = "if (isMac && ";

function webContentSecurityPolicy(scriptHashes: readonly string[]): string {
	return [
		"default-src 'self'",
		["script-src 'self' 'wasm-unsafe-eval'", ...scriptHashes].join(" "),
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob: https:",
		["media-src 'self' blob:", ...CLOUD_CP_ORIGINS, ...SHARE_CONTENT_ORIGINS].join(" "),
		"font-src 'self' data:",
		"connect-src 'self' data: blob:",
		"object-src 'none'",
		"base-uri 'self'",
		"form-action 'self'",
		["frame-src 'self'", ...CLOUD_CP_ORIGINS, ...SHARE_CONTENT_ORIGINS].join(" "),
	].join("; ");
}

function replaceOnce(html: string, from: string, to: string): string {
	if (html.split(from).length !== 2) throw new Error(`index.html no longer has exactly one ${JSON.stringify(from)}`);
	return html.replace(from, to);
}

const webPage: Plugin[] = [
	{
		name: "ao-web-entry",
		transformIndexHtml: {
			order: "pre",
			handler: (html) => replaceOnce(replaceOnce(html, DESKTOP_ENTRY, "/src/web/main.ts"), MAC_TRANSLUCENCY, "if (false && ").replace(FONT_PRELOAD, ""),
		},
	},
	{
		name: "ao-web-csp",
		apply: "build",
		transformIndexHtml: {
			order: "post",
			handler: (html) => [{
				tag: "meta",
				attrs: { "http-equiv": "Content-Security-Policy", content: webContentSecurityPolicy(inlineScriptHashes(html)) },
				injectTo: "head-prepend",
			}],
		},
	},
];

const DESKTOP_PLUGINS = ["inject-csp-meta", "ao-dev-api-without-target"];
const isDesktopOnly = (plugin: PluginOption) => typeof plugin === "object" && plugin !== null && "name" in plugin && DESKTOP_PLUGINS.includes(plugin.name);

/** The hosted web app: the desktop renderer, started by src/web/main.ts behind packages/web-gateway. */
export default defineConfig({
	...renderer,
	define: { ...renderer.define, "import.meta.env.VITE_AO_WEB": JSON.stringify("1") },
	server: {
		...renderer.server,
		host: "127.0.0.1",
		proxy: Object.fromEntries(["/auth", "/machines", "/api/cloud", "/host", "/preview"].map((path) => [
			path,
			{ target: process.env.AO_WEB_GATEWAY ?? "http://127.0.0.1:3000", ws: true },
		])),
	},
	build: {
		...renderer.build,
		outDir: "dist-web",
		rollupOptions: { input: fileURLToPath(new URL("./index.html", import.meta.url)) },
	},
	plugins: [...(renderer.plugins ?? []).filter((plugin) => !isDesktopOnly(plugin)), ...webPage],
});
