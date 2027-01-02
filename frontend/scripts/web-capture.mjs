import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	buildSampleApiFixtures,
	clearProcessAoEnv,
	createPreviewVitePlugin,
	fetchReadOnlyDaemonSnapshot,
} from "./web-preview-bridge.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const frontendDir = path.resolve(path.dirname(scriptPath), "..");
const previewStateDir = path.join(frontendDir, ".web-preview");
const SERVER_STATE_FILE = "server.json";
const STOP_COMMAND = "npm run web:preview -- --stop";

const HELP_TEXT = `Usage: node scripts/web-capture.mjs [options]

Start the desktop renderer in a headless or interactive browser on a free port
against sample workspaces or a read-only snapshot from an isolated dev daemon.

Server & data:
  --serve                 Keep the Vite preview server running until Ctrl+C,
                          or reuse the one already running for this worktree
  --stop                  Stop the preview server and captures recorded for
                          this worktree (never pkill or kill by name)
  --open                  With --serve, open a visible browser window
  --url <url>             Reuse an already-running web:preview server
  --port <n>              Bind a specific loopback port (default: free port)
  --daemon <url>          Read-only snapshot from an isolated daemon (refuses 3001)
  --sample <v1|v2>        Sample data (default: v1). v2 shows Orchestrator V2 bots,
                          their workers and a live bot chat at /orchestrators/web-app

Theme & viewport:
  --route <path>          Initial hash route (default: /projects/ao-demo)
  --theme <dark|light>    Appearance mode (default: dark)
  --style <id>            Color palette id (default: rose-pine)
  --viewport <WxH>        Fixed viewport (default: 1440x900)
  --dpr <n>               Device pixel ratio for PNG and GIF (default: 2)
  --browser <path>        Explicit Chromium/Chrome binary path

Capture & steps:
  --out <path>            Output .png screenshot or .gif recording
  --screenshot <path>     Output .png screenshot
  --gif <path>            Output .gif recording (CDP screencast + ffmpeg)
  --gif-width <px>        Max GIF output width (default: 2880)
  --fps <n>               Max GIF frames per second (default: 10)
  --duration <ms>         Idle recording time for GIFs without steps (default: 1200)
  --full-page             Capture full scrollable page for PNG screenshots
  --wait <ms>             Settle delay before screenshot (default: 400)
  --timeout <ms>          Render readiness timeout in ms (default: 90000)
  --wait-for <selector>   Wait for selector before capturing
  --wait-text <text>      Wait for visible text before capturing
  --steps <file.json>     JSON array of interaction steps
  --goto <route>          Step: navigate to another hash route
  --click <selector>      Step: click selector
  --hover <selector>      Step: hover selector
  --fill <sel>=<val>      Step: fill input selector with value
  --press <key>           Step: press keyboard key
  --pause <ms>            Step: wait ms
  --metrics               Print startup timing and peak RSS JSON to stdout
  --verbose               Print stage timestamps to stderr
  -h, --help              Show this help
`;

export function normalizeRoute(raw) {
	const trimmed = (raw || "/").trim().replace(/^#/, "");
	return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function parseViewport(raw) {
	const match = /^(\d+)x(\d+)$/i.exec((raw || "").trim());
	if (!match) throw new Error(`Invalid --viewport "${raw}". Expected WxH such as 1440x900.`);
	const width = Number(match[1]);
	const height = Number(match[2]);
	if (width < 320 || height < 240 || width > 7680 || height > 4320) {
		throw new Error(`Viewport ${width}x${height} is outside supported bounds.`);
	}
	return { width, height };
}

function splitFillArg(raw) {
	let bracketDepth = 0;
	let quote = null;
	for (let i = 0; i < raw.length; i += 1) {
		const ch = raw[i];
		if (ch === "\\" && i + 1 < raw.length) {
			i += 1;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "\"" || ch === "'") quote = ch;
		else if (ch === "[") bracketDepth += 1;
		else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
		else if (ch === "=" && bracketDepth === 0 && i > 0) {
			return { selector: raw.slice(0, i), value: raw.slice(i + 1) };
		}
	}
	throw new Error(`--fill expects selector=value, got "${raw}"`);
}

function parsePreviewUrl(raw) {
	let parsed;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error(`Invalid --url "${raw}". Expected http://127.0.0.1:<port>.`);
	}
	if (parsed.protocol !== "http:" || parsed.username || parsed.password) {
		throw new Error(`--url must be a plain http:// loopback URL without credentials, got "${raw}".`);
	}
	if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
		throw new Error(`--url must target loopback with an explicit port, got "${raw}".`);
	}
	const explicitPort = parsed.port || (/:80(?:\/|$)/.test(raw.trim()) ? "80" : "");
	if (!explicitPort) {
		throw new Error(`--url must target loopback with an explicit port, got "${raw}".`);
	}
	return `http://${parsed.hostname}:${explicitPort}`;
}

function parseNumberOption(raw, flag, { min, max, integer = false }) {
	const value = Number(raw);
	if (!Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
		throw new Error(`Invalid ${flag} "${raw}". Expected a number between ${min} and ${max}.`);
	}
	return value;
}

export function parseCliArgs(argv) {
	const options = {
		serve: false,
		stop: false,
		open: false,
		help: false,
		url: null,
		port: null,
		daemon: null,
		sample: "v1",
		route: "/projects/ao-demo",
		theme: "dark",
		style: "rose-pine",
		viewport: { width: 1440, height: 900 },
		dpr: 2,
		browser: null,
		screenshot: null,
		gif: null,
		gifWidth: 2880,
		fps: 10,
		duration: 1200,
		fullPage: false,
		wait: 400,
		timeout: 90_000,
		waitFor: null,
		waitText: null,
		metrics: false,
		verbose: false,
		steps: [],
	};

	const nextValue = (index, flag) => {
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) {
			throw new Error(`${flag} requires a value`);
		}
		return value;
	};

	let routeGiven = false;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "-h" || arg === "--help") options.help = true;
		else if (arg === "--serve") options.serve = true;
		else if (arg === "--stop") options.stop = true;
		else if (arg === "--open") options.open = true;
		else if (arg === "--full-page") options.fullPage = true;
		else if (arg === "--metrics") options.metrics = true;
		else if (arg === "--verbose") options.verbose = true;
		else if (arg === "--url") {
			options.url = parsePreviewUrl(nextValue(i, arg));
			i += 1;
		} else if (arg === "--port") {
			options.port = parseNumberOption(nextValue(i, arg), arg, { min: 1, max: 65535, integer: true });
			i += 1;
		} else if (arg === "--daemon") {
			options.daemon = nextValue(i, arg);
			i += 1;
		} else if (arg === "--sample") {
			const sample = nextValue(i, arg);
			if (sample !== "v1" && sample !== "v2") throw new Error(`--sample must be "v1" or "v2"`);
			options.sample = sample;
			i += 1;
		} else if (arg === "--route") {
			options.route = normalizeRoute(nextValue(i, arg));
			routeGiven = true;
			i += 1;
		} else if (arg === "--theme") {
			const theme = nextValue(i, arg);
			if (theme !== "dark" && theme !== "light") throw new Error(`--theme must be "dark" or "light"`);
			options.theme = theme;
			i += 1;
		} else if (arg === "--style") {
			options.style = nextValue(i, arg);
			i += 1;
		} else if (arg === "--viewport") {
			options.viewport = parseViewport(nextValue(i, arg));
			i += 1;
		} else if (arg === "--dpr") {
			options.dpr = Number(nextValue(i, arg));
			if (!Number.isFinite(options.dpr) || options.dpr < 1 || options.dpr > 3) {
				throw new Error(`--dpr must be between 1 and 3`);
			}
			i += 1;
		} else if (arg === "--browser") {
			options.browser = nextValue(i, arg);
			i += 1;
		} else if (arg === "--out") {
			const target = path.resolve(nextValue(i, arg));
			if (target.toLowerCase().endsWith(".gif")) options.gif = target;
			else options.screenshot = target;
			i += 1;
		} else if (arg === "--screenshot") {
			options.screenshot = path.resolve(nextValue(i, arg));
			i += 1;
		} else if (arg === "--gif") {
			options.gif = path.resolve(nextValue(i, arg));
			i += 1;
		} else if (arg === "--gif-width") {
			options.gifWidth = parseNumberOption(nextValue(i, arg), arg, { min: 160, max: 3840, integer: true });
			i += 1;
		} else if (arg === "--fps") {
			options.fps = parseNumberOption(nextValue(i, arg), arg, { min: 1, max: 30, integer: true });
			i += 1;
		} else if (arg === "--duration") {
			options.duration = parseNumberOption(nextValue(i, arg), arg, { min: 0, max: 300_000, integer: true });
			i += 1;
		} else if (arg === "--wait") {
			options.wait = parseNumberOption(nextValue(i, arg), arg, { min: 0, max: 300_000, integer: true });
			i += 1;
		} else if (arg === "--timeout") {
			options.timeout = parseNumberOption(nextValue(i, arg), arg, { min: 1_000, max: 600_000, integer: true });
			i += 1;
		} else if (arg === "--wait-for") {
			options.waitFor = nextValue(i, arg);
			i += 1;
		} else if (arg === "--wait-text") {
			options.waitText = nextValue(i, arg);
			i += 1;
		} else if (arg === "--steps") {
			const filePath = path.resolve(nextValue(i, arg));
			const parsed = JSON.parse(readFileSync(filePath, "utf8"));
			if (!Array.isArray(parsed)) throw new Error(`--steps file must contain a JSON array`);
			options.steps.push(
				...parsed.map((step) =>
					step && step.type === "screenshot" && typeof step.path === "string"
						? { ...step, path: path.resolve(step.path) }
						: step,
				),
			);
			i += 1;
		} else if (arg === "--goto") {
			options.steps.push({ type: "route", route: normalizeRoute(nextValue(i, arg)) });
			i += 1;
		} else if (arg === "--click") {
			options.steps.push({ type: "click", selector: nextValue(i, arg) });
			i += 1;
		} else if (arg === "--hover") {
			options.steps.push({ type: "hover", selector: nextValue(i, arg) });
			i += 1;
		} else if (arg === "--fill") {
			const raw = nextValue(i, arg);
			const parsed = splitFillArg(raw);
			options.steps.push({ type: "fill", selector: parsed.selector, value: parsed.value });
			i += 1;
		} else if (arg === "--press") {
			options.steps.push({ type: "press", key: nextValue(i, arg) });
			i += 1;
		} else if (arg === "--pause") {
			options.steps.push({
				type: "wait",
				ms: parseNumberOption(nextValue(i, arg), arg, { min: 0, max: 300_000, integer: true }),
			});
			i += 1;
		} else {
			throw new Error(`Unknown option: ${arg}`);
		}
	}

	if (options.sample === "v2") {
		if (options.daemon || options.url) {
			throw new Error("--sample v2 cannot be combined with --daemon or --url; pass it when starting web:preview instead.");
		}
		if (!routeGiven) options.route = "/orchestrators/web-app";
	}

	return options;
}

async function allocateFreePort() {
	const probe = createNetServer();
	await new Promise((resolve, reject) => {
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", resolve);
	});
	const address = probe.address();
	const port = typeof address === "object" && address ? address.port : 0;
	await new Promise((resolve) => probe.close(resolve));
	return port;
}

function assertFfmpegAvailable() {
	const result = spawnSync("ffmpeg", ["-version"], { stdio: "ignore", windowsHide: true });
	if (result.error || result.status !== 0) {
		throw new Error("GIF recording requires ffmpeg on PATH (e.g. `brew install ffmpeg`).");
	}
}

async function launchChromium(chromium, { headless, executablePath, viewport, dpr }) {
	const args = viewport ? [`--window-size=${viewport.width},${viewport.height}`] : [];
	// The screencast ignores the page's deviceScaleFactor and records at the browser's own scale.
	if (dpr) args.push(`--force-device-scale-factor=${dpr}`);
	const attempts = [];
	if (executablePath) {
		attempts.push({ headless, executablePath, args });
	} else {
		if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
			attempts.push({ headless, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args });
		}
		const bundledPath = typeof chromium.executablePath === "function" ? chromium.executablePath() : "";
		if (bundledPath && existsSync(bundledPath)) {
			attempts.push({ headless, args });
		}
		attempts.push({ headless, channel: "chrome", args });
		attempts.push({ headless, channel: "msedge", args });
		for (const candidate of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"]) {
			if (existsSync(candidate)) attempts.push({ headless, executablePath: candidate, args });
		}
	}

	let lastError;
	for (const launchOptions of attempts) {
		try {
			return await chromium.launch(launchOptions);
		} catch (error) {
			lastError = error;
		}
	}
	throw new Error(
		`Could not launch Chromium or Chrome (${lastError instanceof Error ? lastError.message : String(lastError)}). ` +
			`Run \`npx playwright install chromium\` in frontend/ or pass --browser <path>.`,
	);
}

function readProcessTreeRssBytes(rootPids) {
	if (process.platform === "win32") return process.memoryUsage().rss;
	try {
		const raw = execFileSync("ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8" });
		const rows = [];
		for (const line of raw.split("\n")) {
			const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
			if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), rssKb: Number(match[3]) });
		}
		const included = new Set(rootPids.filter((pid) => Number.isInteger(pid) && pid > 0));
		let grew = true;
		while (grew) {
			grew = false;
			for (const row of rows) {
				if (included.has(row.ppid) && !included.has(row.pid)) {
					included.add(row.pid);
					grew = true;
				}
			}
		}
		let totalKb = 0;
		for (const row of rows) {
			if (included.has(row.pid)) totalKb += row.rssKb;
		}
		return totalKb * 1024;
	} catch {
		return process.memoryUsage().rss;
	}
}

async function waitForAppReady(page, options) {
	await page.waitForFunction(
		() => {
			const root = document.getElementById("root");
			return Boolean(root && root.childElementCount > 0 && (document.body.innerText || "").trim().length > 20);
		},
		undefined,
		{ timeout: options.timeout },
	);
	await page.evaluate(() => document.fonts?.ready).catch(() => undefined);
	if (options.waitFor) {
		await page.locator(options.waitFor).first().waitFor({ state: "visible", timeout: options.timeout });
	}
	if (options.waitText) {
		await page.getByText(options.waitText, { exact: false }).first().waitFor({ state: "visible", timeout: options.timeout });
	}
	if (options.wait > 0) {
		await page.waitForTimeout(options.wait);
	}
}

async function runStep(page, step) {
	switch (step.type) {
		case "route": {
			const route = normalizeRoute(step.route);
			await page.evaluate((next) => {
				window.location.hash = `#${next}`;
			}, route);
			await page.waitForTimeout(step.wait ?? 350);
			break;
		}
		case "click":
			await page.locator(step.selector).first().click({ timeout: 10_000 });
			if (step.wait) await page.waitForTimeout(step.wait);
			break;
		case "hover":
			await page.locator(step.selector).first().hover({ timeout: 10_000 });
			if (step.wait) await page.waitForTimeout(step.wait);
			break;
		case "fill":
			await page.locator(step.selector).first().fill(step.value ?? "", { timeout: 10_000 });
			if (step.wait) await page.waitForTimeout(step.wait);
			break;
		case "press":
			await page.keyboard.press(step.key);
			if (step.wait) await page.waitForTimeout(step.wait);
			break;
		case "wait":
			await page.waitForTimeout(step.ms ?? 300);
			break;
		case "waitFor":
			await page.locator(step.selector).first().waitFor({ state: "visible", timeout: 15_000 });
			break;
		case "screenshot": {
			const outPath = path.resolve(step.path);
			mkdirSync(path.dirname(outPath), { recursive: true });
			await page.screenshot({ path: outPath, fullPage: Boolean(step.fullPage) });
			break;
		}
		default:
			throw new Error(`Unsupported step type "${step.type}"`);
	}
}

function encodeGifFromFrames(frames, outputPath, { fps, gifWidth, frameWidth, frameHeight }) {
	const workDir = mkdtempSync(path.join(tmpdir(), "ao-web-gif-"));
	try {
		const minStepMs = Math.round(1000 / fps);
		const sampled = [];
		for (const frame of frames) {
			const prev = sampled[sampled.length - 1];
			if (!prev || frame.timeMs - prev.timeMs >= minStepMs) {
				sampled.push(frame);
			}
		}
		const last = frames[frames.length - 1];
		if (last && sampled[sampled.length - 1] !== last) sampled.push(last);
		if (sampled.length === 0) throw new Error("No frames captured for GIF.");

		const targetWidth = Math.min(gifWidth, frameWidth);
		const targetHeight = Math.round((targetWidth * frameHeight) / frameWidth);
		const normalizeFilter = `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1`;

		const concatLines = ["ffconcat version 1.0"];
		for (let i = 0; i < sampled.length; i += 1) {
			const rawFile = path.join(workDir, `raw-${String(i).padStart(4, "0")}.png`);
			const normFile = path.join(workDir, `frame-${String(i).padStart(4, "0")}.png`);
			writeFileSync(rawFile, sampled[i].buffer);
			execFileSync("ffmpeg", ["-y", "-i", rawFile, "-vf", normalizeFilter, normFile], {
				stdio: "pipe",
				windowsHide: true,
			});
			concatLines.push(`file '${normFile.replace(/'/g, "'\\''")}'`);
			const next = sampled[i + 1];
			const durationSec = next
				? Math.max(0.05, Math.min(2.0, (next.timeMs - sampled[i].timeMs) / 1000))
				: 0.7;
			concatLines.push(`duration ${durationSec.toFixed(3)}`);
		}
		const lastFile = path.join(workDir, `frame-${String(sampled.length - 1).padStart(4, "0")}.png`);
		concatLines.push(`file '${lastFile.replace(/'/g, "'\\''")}'`);

		const concatPath = path.join(workDir, "frames.ffconcat");
		writeFileSync(concatPath, `${concatLines.join("\n")}\n`);

		const palettePath = path.join(workDir, "palette.png");

		mkdirSync(path.dirname(outputPath), { recursive: true });
		execFileSync(
			"ffmpeg",
			["-y", "-f", "concat", "-safe", "0", "-i", concatPath, "-vf", "palettegen=stats_mode=diff", palettePath],
			{ stdio: "pipe", windowsHide: true },
		);
		execFileSync(
			"ffmpeg",
			[
				"-y",
				"-f",
				"concat",
				"-safe",
				"0",
				"-i",
				concatPath,
				"-i",
				palettePath,
				"-lavfi",
				"[0:v][1:v]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle",
				"-loop",
				"0",
				outputPath,
			],
			{ stdio: "pipe", windowsHide: true },
		);
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

async function startVitePreviewServer(options) {
	const port = options.port ?? (await allocateFreePort());
	let workspaces = null;
	let apiFixtures = buildSampleApiFixtures(new Date(), { sample: options.sample });
	let expandedProjectIds = options.sample === "v2" ? ["web-app", "docs-site"] : ["ao-demo", "docs-site"];
	let mode = options.sample === "v2" ? "sample-v2" : "sample";

	if (options.daemon) {
		const snapshot = await fetchReadOnlyDaemonSnapshot(options.daemon);
		workspaces = snapshot.workspaces;
		apiFixtures = snapshot.apiFixtures;
		expandedProjectIds = snapshot.expandedProjectIds;
		mode = `daemon-readonly:${snapshot.daemonUrl}`;
	}

	process.env.VITE_NO_ELECTRON = "1";
	process.env.VITE_AO_API_BASE_URL = "";
	const viteEntry = pathToFileURL(path.join(frontendDir, "node_modules/vite/dist/node/index.js")).href;
	const { createServer } = await import(viteEntry);

	process.chdir(frontendDir);
	const previewPlugin = createPreviewVitePlugin({
		port,
		theme: options.theme,
		style: options.style,
		workspaces,
		expandedProjectIds,
		apiFixtures,
		sample: options.sample,
		preserveStorage: options.serve,
	});

	const server = await createServer({
		configFile: path.join(frontendDir, "vite.renderer.config.ts"),
		root: frontendDir,
		logLevel: "error",
		server: {
			host: "127.0.0.1",
			port,
			strictPort: true,
			...(options.serve ? {} : { watch: null }),
		},
		plugins: [previewPlugin],
	});
	try {
		await server.listen();
	} catch (error) {
		await server.close().catch(() => undefined);
		throw error;
	}
	return { server, url: `http://127.0.0.1:${port}`, port, mode };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function realpathOrSelf(target) {
	try {
		return realpathSync(target);
	} catch {
		return target;
	}
}

function readStateRecord(file) {
	try {
		const record = JSON.parse(readFileSync(file, "utf8"));
		return record && Number.isInteger(record.pid) && record.pid > 0 ? record : null;
	} catch {
		return null;
	}
}

function writeStateRecord(file, record) {
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(record)}\n`);
	renameSync(tmp, file);
}

function removeStateRecordIfPid(file, pid) {
	if (file && readStateRecord(file)?.pid === pid) rmSync(file, { force: true });
}

function processExists(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

export function readProcessInfo(pid) {
	try {
		if (process.platform === "linux") {
			return {
				argv: readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean),
				cwd: readlinkSync(`/proc/${pid}/cwd`),
				exactArgv: true,
			};
		}
		if (process.platform === "darwin") {
			const command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim();
			const cwdLine = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8" })
				.split("\n")
				.find((line) => line.startsWith("n"));
			return { argv: command.split(/\s+/), cwd: cwdLine ? cwdLine.slice(1) : "", exactArgv: false };
		}
		return null;
	} catch {
		return null;
	}
}

export function inspectStateRecord(record, ownerDir, inspect = readProcessInfo) {
	const owner = realpathOrSelf(ownerDir);
	if (!record || realpathOrSelf(String(record.frontendDir)) !== owner || !processExists(record.pid)) return "stale";
	const info = inspect(record.pid);
	if (!info) return processExists(record.pid) ? "unverified" : "stale";
	const [executable = "", ...args] = info.argv;
	const executableName = path.basename(executable);
	const isNode = /^node(?:js)?(?:\.exe)?$/i.test(executableName) || executableName === path.basename(process.execPath);
	const ownScript = path.join(owner, "scripts", "web-capture.mjs");
	const runsHere = Boolean(info.cwd) && realpathOrSelf(info.cwd) === owner;
	const bases = [info.cwd, ...(runsHere && typeof record.launchCwd === "string" ? [record.launchCwd] : [])].filter(Boolean);
	const isOwnScript = (arg) => bases.some((base) => realpathOrSelf(path.resolve(base, arg)) === ownScript);
	if (isNode && args[0] && isOwnScript(args[0])) return "owned";
	if (!info.argv.join(" ").includes("web-capture.mjs")) return "stale";
	const runsForeignScript = info.exactArgv === true && isNode && path.basename(args[0] ?? "") === "web-capture.mjs";
	return runsForeignScript ? "stale" : "unverified";
}

async function waitForProcessExit(pid, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (processExists(pid)) {
		if (Date.now() >= deadline) return false;
		await sleep(100);
	}
	return true;
}

function sendSignal(pid, signal) {
	try {
		process.kill(pid, signal);
		return true;
	} catch (error) {
		if (error?.code === "ESRCH") return true;
		return false;
	}
}

export async function stopRecordedPreviews({
	stateDir = previewStateDir,
	ownerDir = frontendDir,
	inspect = readProcessInfo,
	graceMs = 10_000,
} = {}) {
	const result = { stopped: [], stale: [], unverified: [] };
	let names = [];
	try {
		names = readdirSync(stateDir).filter((name) => name.endsWith(".json"));
	} catch (error) {
		if (error?.code === "ENOENT") return result;
		throw new Error(`Could not read ${stateDir}: ${error instanceof Error ? error.message : String(error)}`);
	}
	for (const name of names) {
		const file = path.join(stateDir, name);
		const record = readStateRecord(file);
		if (record?.pid === process.pid) continue;
		const entry = { file: name, pid: record?.pid ?? null, ...(record?.url ? { url: record.url } : {}) };
		const status = inspectStateRecord(record, ownerDir, inspect);
		if (status === "owned") {
			const signalled = sendSignal(record.pid, "SIGTERM");
			if (signalled && !(await waitForProcessExit(record.pid, graceMs))) {
				if (inspectStateRecord(record, ownerDir, inspect) === "owned") sendSignal(record.pid, "SIGKILL");
				await waitForProcessExit(record.pid, 2_000);
			}
			if (processExists(record.pid) && inspectStateRecord(record, ownerDir, inspect) !== "stale") {
				result.unverified.push(entry);
				continue;
			}
			result.stopped.push(entry);
		} else if (status === "unverified") {
			result.unverified.push(entry);
			continue;
		} else {
			result.stale.push(entry);
		}
		if (record) removeStateRecordIfPid(file, record.pid);
		else rmSync(file, { force: true });
	}
	return result;
}

export async function claimPreviewServer(
	record,
	{ stateDir = previewStateDir, ownerDir = frontendDir, inspect = readProcessInfo, timeoutMs = 90_000 } = {},
) {
	mkdirSync(stateDir, { recursive: true });
	const file = path.join(stateDir, SERVER_STATE_FILE);
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(record)}\n`);
		try {
			linkSync(tmp, file);
			return { file };
		} catch (error) {
			if (error?.code !== "EEXIST") throw error;
		} finally {
			rmSync(tmp, { force: true });
		}
		const existing = readStateRecord(file);
		const status = inspectStateRecord(existing, ownerDir, inspect);
		if (status === "stale") {
			if (existing) removeStateRecordIfPid(file, existing.pid);
			else rmSync(file, { force: true });
			continue;
		}
		if (status === "unverified") {
			throw new Error(
				`${file} names PID ${existing.pid}, which could not be verified as this worktree's preview. ` +
					`Stop that server with Ctrl+C, or delete the file if no preview is running.`,
			);
		}
		if (existing.url) return { existing };
		if (Date.now() >= deadline) {
			throw new Error(`Timed out waiting for this worktree's web preview (PID ${existing.pid}) to start.`);
		}
		await sleep(250);
	}
}

function assertReusablePreview(existing, options) {
	const differences = [];
	if (options.port !== null && existing.port !== options.port) differences.push(`port ${existing.port}`);
	if ((options.daemon ?? null) !== (existing.daemon ?? null)) {
		differences.push(existing.daemon ? `--daemon ${existing.daemon}` : "sample data");
	}
	if (options.theme !== existing.theme) differences.push(`--theme ${existing.theme}`);
	if (options.style !== existing.style) differences.push(`--style ${existing.style}`);
	if (options.sample !== (existing.sample ?? "v1")) differences.push(`--sample ${existing.sample ?? "v1"}`);
	if (differences.length > 0) {
		throw new Error(
			`This worktree already has a web preview at ${existing.url} with ${differences.join(", ")}. ` +
				`Reuse it, or stop it first with \`${STOP_COMMAND}\`.`,
		);
	}
}

async function main() {
	clearProcessAoEnv();
	const options = parseCliArgs(process.argv.slice(2));
	if (options.help) {
		process.stdout.write(HELP_TEXT);
		return;
	}
	if (options.stop) {
		const result = await stopRecordedPreviews();
		console.log(JSON.stringify(result));
		if (result.unverified.length > 0) {
			console.error("Some recorded previews could not be verified as this worktree's and were left running.");
			process.exitCode = 1;
		}
		return;
	}
	if (options.url && options.daemon) {
		throw new Error("--daemon cannot be combined with --url; pass --daemon when starting web:preview instead.");
	}
	if (!options.serve && !options.screenshot && !options.gif && options.steps.every((s) => s.type !== "screenshot")) {
		throw new Error("Specify --serve, --out <file.png|file.gif>, --screenshot <file.png>, or --gif <file.gif>. Run with --help for usage.");
	}
	if (options.gif) assertFfmpegAvailable();

	const launchCwd = process.cwd();
	process.chdir(frontendDir);
	const stateRecord = {
		kind: options.serve && !options.url ? "serve" : "capture",
		pid: process.pid,
		frontendDir,
		launchCwd,
		startedAt: new Date().toISOString(),
		daemon: options.daemon,
		theme: options.theme,
		style: options.style,
		sample: options.sample,
		port: options.port,
	};
	let stateFile = null;
	if (stateRecord.kind === "serve") {
		const claim = await claimPreviewServer(stateRecord, { timeoutMs: options.timeout });
		if (claim.existing) {
			assertReusablePreview(claim.existing, options);
			if (!options.open) {
				console.log(
					JSON.stringify({
						url: claim.existing.url,
						routeUrl: `${claim.existing.url}/#${options.route}`,
						port: claim.existing.port,
						mode: claim.existing.mode,
						theme: claim.existing.theme,
						style: claim.existing.style,
						reused: true,
						stopCommand: STOP_COMMAND,
					}),
				);
				return;
			}
			options.url = claim.existing.url;
			stateRecord.kind = "capture";
		} else {
			stateFile = claim.file;
		}
	}
	if (!stateFile) {
		mkdirSync(previewStateDir, { recursive: true });
		stateFile = path.join(previewStateDir, `capture-${process.pid}.json`);
		writeStateRecord(stateFile, stateRecord);
	}
	process.on("exit", () => removeStateRecordIfPid(stateFile, process.pid));

	const startedAt = Date.now();
	const trace = (msg) => {
		if (options.verbose) process.stderr.write(`[web-capture +${Date.now() - startedAt}ms] ${msg}\n`);
	};
	let viteHandle = null;
	let browser = null;
	let peakRssBytes = process.memoryUsage().rss;
	const sampleMemory = () => {
		const browserPid = browser?.process?.()?.pid;
		const rss = readProcessTreeRssBytes([process.pid, ...(browserPid ? [browserPid] : [])]);
		if (rss > peakRssBytes) peakRssBytes = rss;
	};

	const cleanup = async () => {
		if (browser) {
			const b = browser;
			browser = null;
			await b.close().catch(() => undefined);
		}
		if (viteHandle) {
			const s = viteHandle.server;
			viteHandle = null;
			await s.close().catch(() => undefined);
		}
	};

	const onSignal = (signal) => {
		const exitCode = signal === "SIGINT" ? 130 : 143;
		const hardExit = setTimeout(() => process.exit(exitCode), 5_000);
		hardExit.unref();
		void cleanup().finally(() => {
			clearTimeout(hardExit);
			process.exit(exitCode);
		});
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	try {
		const require = createRequire(import.meta.url);
		const needsBrowser = !options.serve || options.open;
		const playwright = needsBrowser ? require(path.join(frontendDir, "node_modules/playwright")) : null;

		trace("starting server and browser");
		const serverPromise = options.url
			? Promise.resolve({ server: null, url: options.url, port: Number(new URL(options.url).port), mode: "external" })
			: startVitePreviewServer(options).then((res) => {
					viteHandle = res;
					writeStateRecord(stateFile, { ...stateRecord, url: res.url, port: res.port, mode: res.mode });
					trace(`vite ready at ${res.url}`);
					return res;
				});

		const browserPromise = needsBrowser
			? launchChromium(playwright.chromium, {
					headless: !options.open,
					executablePath: options.browser,
					viewport: options.viewport,
					dpr: options.gif ? options.dpr : undefined,
				}).then((res) => {
					browser = res;
					trace("browser launched");
					return res;
				})
			: Promise.resolve(null);

		const [serverResult, browserResult] = await Promise.allSettled([serverPromise, browserPromise]);
		if (serverResult.status === "rejected") throw serverResult.reason;
		if (browserResult.status === "rejected") throw browserResult.reason;
		const startedServer = serverResult.value;
		const serverReadyMs = Date.now() - startedAt;
		sampleMemory();
		trace("creating page and navigating");

		const targetUrl = `${startedServer.url}/#${options.route}`;

		const openContext = async () => {
			const ctx = await browser.newContext({
				viewport: options.viewport,
				deviceScaleFactor: options.dpr,
				colorScheme: options.theme,
			});
			if (options.url) {
				await ctx.addInitScript(
					({ theme, style }) => {
						try {
							localStorage.setItem("ao.theme", theme);
							localStorage.setItem("ao.theme-style", style);
							localStorage.setItem("ao.windowTranslucency", "false");
						} catch {}
					},
					{ theme: options.theme, style: options.style },
				);
			}
			return ctx;
		};

		if (options.serve) {
			console.log(
				JSON.stringify({
					url: startedServer.url,
					routeUrl: targetUrl,
					port: startedServer.port,
					mode: startedServer.mode,
					theme: options.theme,
					style: options.style,
					stopCommand: STOP_COMMAND,
				}),
			);
			if (browser) {
				const context = await openContext();
				const page = await context.newPage();
				await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
				await new Promise((resolve) => browser.once("disconnected", resolve));
				await cleanup();
				return;
			}
			await new Promise(() => undefined);
			return;
		}

		const context = await openContext();
		const page = await context.newPage();
		const pageErrors = [];
		page.on("pageerror", (error) => {
			pageErrors.push(error.message);
			trace(`pageerror: ${error.message}`);
		});
		if (options.verbose) {
			page.on("console", (msg) => {
				if (msg.type() === "error") trace(`console.error: ${msg.text().slice(0, 200)}`);
			});
		}

		await page.goto(targetUrl, { waitUntil: "commit", timeout: options.timeout });
		trace("committed navigation, waiting for app ready");
		await waitForAppReady(page, options);
		trace("app ready");
		const firstRenderMs = Date.now() - startedAt;
		sampleMemory();

		if (options.gif) {
			const cdp = await context.newCDPSession(page);
			const frames = [];
			const frameWidth = Math.round(options.viewport.width * options.dpr);
			const frameHeight = Math.round(options.viewport.height * options.dpr);
			const captureStart = Date.now();
			const recordFrame = (buffer) => {
				frames.push({ timeMs: Date.now() - captureStart, buffer });
			};

			cdp.on("Page.screencastFrame", (event) => {
				recordFrame(Buffer.from(event.data, "base64"));
				void cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => undefined);
			});

			recordFrame(await page.screenshot({ type: "png" }));
			await cdp.send("Page.startScreencast", {
				format: "png",
				everyNthFrame: 1,
				maxWidth: frameWidth,
				maxHeight: frameHeight,
			});

			if (options.steps.length > 0) {
				for (const step of options.steps) {
					await runStep(page, step);
					sampleMemory();
				}
			} else if (options.duration > 0) {
				await page.waitForTimeout(options.duration);
			}

			await page.waitForTimeout(250);
			await cdp.send("Page.stopScreencast").catch(() => undefined);
			recordFrame(await page.screenshot({ type: "png" }));
			sampleMemory();
			trace(`encoding gif from ${frames.length} frames`);

			encodeGifFromFrames(frames, options.gif, {
				fps: options.fps,
				gifWidth: options.gifWidth,
				frameWidth,
				frameHeight,
			});
			trace("gif encoded");
		} else {
			for (const step of options.steps) {
				await runStep(page, step);
				sampleMemory();
			}
		}

		if (options.screenshot) {
			mkdirSync(path.dirname(options.screenshot), { recursive: true });
			await page.screenshot({ path: options.screenshot, fullPage: options.fullPage });
			sampleMemory();
		}

		const totalMs = Date.now() - startedAt;
		const summary = {
			route: options.route,
			mode: startedServer.mode,
			theme: options.theme,
			style: options.style,
			viewport: `${options.viewport.width}x${options.viewport.height}`,
			...(options.screenshot ? { screenshot: options.screenshot } : {}),
			...(options.gif ? { gif: options.gif } : {}),
			pageErrors,
			...(options.metrics
				? {
						metrics: {
							serverReadyMs,
							firstRenderMs,
							totalMs,
							peakRssMB: Number((peakRssBytes / (1024 * 1024)).toFixed(1)),
						},
					}
				: {}),
		};
		console.log(JSON.stringify(summary));
	} finally {
		await cleanup();
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
