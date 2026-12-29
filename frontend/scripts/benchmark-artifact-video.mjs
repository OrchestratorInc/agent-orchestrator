import { execFileSync } from "node:child_process";
import { createReadStream, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import tailwindcss from "@tailwindcss/vite";
import { _electron as electron } from "playwright";
import { build, preview } from "vite";

process.chdir(resolve(import.meta.dirname, ".."));
const webm = process.argv.includes("--webm");
const directory = await mkdtemp(join(tmpdir(), "ao-video-"));
const name = webm ? "clip.webm" : "clip.mp4";
const file = join(directory, name);
const harness = "e2e/media-preview/harness.html";
const requests = [];
let stall = "";
let version = 0;

async function serveClip(req, res) {
	const size = statSync(file).size;
	const etag = '"' + version + '-' + size + '"';
	const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
	const start = Number(range?.[1] ?? 0);
	const end = Number(range?.[2] || size - 1);
	const phase = stall;
	const entry = { method: req.method, start, end, bytes: 0 };
	requests.push(entry);
	res.setHeader("Accept-Ranges", "bytes");
	res.setHeader("Cache-Control", "private, no-cache");
	res.setHeader("ETag", etag);
	if (phase === "before") await wait(1800);
	if (res.destroyed) return;
	if (req.headers["if-none-match"] === etag) {
		entry.status = 304;
		res.writeHead(304).end();
		return;
	}
	if (range) res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
	res.setHeader("Content-Type", webm ? "video/webm" : "video/mp4");
	res.setHeader("Content-Length", end - start + 1);
	entry.status = range ? 206 : 200;
	res.writeHead(entry.status);
	if (req.method === "HEAD") return res.end();
	res.flushHeaders();
	if (phase === "headers") await wait(1800);
	for await (const chunk of createReadStream(file, { start, end, highWaterMark: 32768 })) {
		if (res.destroyed) break;
		res.write(chunk);
		entry.bytes += chunk.length;
		await wait(phase === "body" && entry.bytes === chunk.length ? 1800 : 14);
	}
	res.end();
}

const config = {
	configFile: false,
	envFile: false,
	logLevel: "error",
	resolve: { alias: { "@": resolve("src/renderer"), "@aoagents/product-ui": resolve("../packages/product-ui/src/index.ts") } },
	build: { outDir: join(directory, "dist"), rollupOptions: { input: resolve(harness) } },
	plugins: [tailwindcss(), {
		name: "generated-video",
		configurePreviewServer(server) {
			server.middlewares.use("/e2e/media-preview/" + name, (req, res, next) => serveClip(req, res).catch(next));
		},
	}],
	preview: { host: "127.0.0.1", port: 0 },
};

let app;
let server;
try {
	execFileSync("ffmpeg", [
		"-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-t", "45", "-g", "300",
		"-vf", "drawtext=text='%{pts\\:hms}  F%{n}':fontcolor=white:fontsize=48:x=20:y=20:box=1:boxcolor=black",
		...(webm ? ["-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "8M"]
			: ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "17", "-movflags", "+faststart"]), file,
	]);
	await build(config);
	server = await preview(config);
	const url = `http://127.0.0.1:${server.httpServer.address().port}/${harness}?type=${webm ? "video" : "mp4"}`;
	const entry = join(directory, "main.cjs");
	await writeFile(entry, `
		const { app, BrowserWindow } = require("electron");
		app.setPath("userData", __dirname);
		app.whenReady().then(() => {
			global.win = new BrowserWindow({ width: 900, height: 640 });
			global.win.loadURL(${JSON.stringify(url)});
		});
	`);
	app = await electron.launch({ args: [entry] });
	const page = await app.firstWindow();
	page.on("pageerror", (error) => console.error(error.message));
	const video = page.locator("video");
	await page.waitForFunction(() => document.querySelector("video")?.ended, null, { timeout: 90000 });
	console.log(JSON.stringify({ action: "complete", requests }));
	for (const phase of ["replay", "before", "headers", "body"]) {
		if (phase !== "replay") {
			stall = "";
			version++;
			await page.reload();
			await page.waitForFunction(() => document.querySelector("video")?.currentTime > 0.8);
			await video.evaluate((v) => v.pause());
		}
		stall = phase === "replay" ? "before" : phase;
		requests.length = 0;
		const bar = await page.locator("[data-video-seek] input").boundingBox();
		const move = (f) => page.mouse.move(bar.x + 6 + f * (bar.width - 12), bar.y + bar.height / 2);
		if (phase !== "replay") {
			await move(0.81);
			await page.mouse.down();
			for (const f of [0.65, 0.45, 0.25, 0.07, 0]) await move(f);
		}
		await video.evaluate((v, replay) => {
			window.result = {};
			const measure = () => {
				const start = performance.now();
				const frame = (_, data) => {
					const ms = Math.round(Math.max(performance.now(), data.expectedDisplayTime) - start);
					if (data.mediaTime < 0.2) window.result.firstMs ??= ms;
					if (window.result.firstMs !== undefined && data.mediaTime >= 0.5) window.result.halfSecondMs = ms;
					else v.requestVideoFrameCallback(frame);
				};
				v.requestVideoFrameCallback(frame);
			};
			if (replay) {
				measure();
				document.querySelector('button[aria-label="Play"]').click();
			} else window.addEventListener("pointerup", measure, { capture: true, once: true });
		}, phase === "replay");
		if (phase !== "replay") {
			await page.mouse.up();
			await page.keyboard.press("k");
		}
		await wait(3000);
		const result = await video.evaluate((v) => ({
			...window.result, seeking: v.seeking, time: v.currentTime,
			status: document.querySelector("[data-video-status]")?.dataset.videoStatus,
		}));
		console.log(JSON.stringify({ action: phase, ...result, requests }));
	}
} finally {
	await app?.close();
	await server?.close();
	await rm(directory, { recursive: true, force: true });
}
