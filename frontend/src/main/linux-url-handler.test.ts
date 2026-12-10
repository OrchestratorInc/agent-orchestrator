import { describe, expect, it } from "vitest";
import {
	LINUX_URL_HANDLER_ENTRY,
	desktopExecPath,
	ensureLinuxUrlHandler,
	isAppImageMountPath,
	linuxUrlHandlerEntry,
	stableLinuxAppPath,
	systemToolEnv,
	type LinuxUrlHandlerDeps,
} from "./linux-url-handler";

const HOME = "/home/dev";
const ENTRY_FILE = `${HOME}/.local/share/applications/${LINUX_URL_HANDLER_ENTRY}`;
const APPIMAGE = "/home/dev/Apps/agent-orchestrator.AppImage";
const MOUNT_EXEC = "/tmp/.mount_agentaacDpP/agent-orchestrator";

// A fake system: files on disk, and xdg-mime's defaults per scheme.
function fakeSystem(options: {
	env?: Record<string, string | undefined>;
	execPath?: string;
	files?: Record<string, string>;
	defaults?: Record<string, string>;
	xdgMimeMissing?: boolean;
	ignoreDefault?: boolean;
}) {
	const files = new Map(Object.entries(options.files ?? {}));
	const defaults = new Map(Object.entries(options.defaults ?? {}));
	const commands: string[] = [];
	const deps: LinuxUrlHandlerDeps = {
		env: options.env ?? { APPIMAGE },
		execPath: options.execPath ?? MOUNT_EXEC,
		homeDir: HOME,
		fileExists: async (file) => files.has(file) || file === APPIMAGE,
		readFile: async (file) => files.get(file) ?? null,
		writeFile: async (file, contents) => {
			files.set(file, contents);
		},
		run: async (command, args) => {
			commands.push([command, ...args].join(" "));
			if (command === "xdg-mime" && options.xdgMimeMissing) {
				throw Object.assign(new Error("spawn xdg-mime ENOENT"), { code: "ENOENT" });
			}
			if (command === "xdg-mime" && args[0] === "query") {
				return { code: 0, stdout: `${defaults.get(args[2]) ?? ""}\n` };
			}
			if (command === "xdg-mime" && args[0] === "default" && !options.ignoreDefault) {
				defaults.set(args[2], args[1]);
			}
			return { code: 0, stdout: "" };
		},
	};
	return { deps, files, defaults, commands };
}

describe("stableLinuxAppPath", () => {
	const exists = async (file: string) => file === APPIMAGE;

	it("prefers the .AppImage file over the binary inside its temporary mount", async () => {
		expect(await stableLinuxAppPath({ APPIMAGE }, MOUNT_EXEC, exists)).toBe(APPIMAGE);
	});

	it("never returns a temporary mount path", async () => {
		expect(await stableLinuxAppPath({}, MOUNT_EXEC, exists)).toBeNull();
		expect(await stableLinuxAppPath({ APPIMAGE: "/home/dev/gone.AppImage" }, MOUNT_EXEC, exists)).toBeNull();
		expect(await stableLinuxAppPath({ APPIMAGE: "relative.AppImage" }, MOUNT_EXEC, exists)).toBeNull();
	});

	it("uses the installed binary of a deb or rpm install", async () => {
		expect(await stableLinuxAppPath({}, "/opt/Agent Orchestrator/agent-orchestrator", exists)).toBe(
			"/opt/Agent Orchestrator/agent-orchestrator",
		);
	});

	it("recognizes an AppImage mount anywhere in the path", () => {
		expect(isAppImageMountPath(MOUNT_EXEC)).toBe(true);
		expect(isAppImageMountPath("/run/user/1000/.mount_abc/agent-orchestrator")).toBe(true);
		expect(isAppImageMountPath(APPIMAGE)).toBe(false);
		expect(isAppImageMountPath("/opt/app/.mountain/agent-orchestrator")).toBe(false);
	});
});

describe("linuxUrlHandlerEntry", () => {
	it("launches the app with the link and claims both schemes", () => {
		const entry = linuxUrlHandlerEntry(APPIMAGE);
		expect(entry).toContain(`Exec="${APPIMAGE}" %u\n`);
		expect(entry).toContain("MimeType=x-scheme-handler/ao-app;x-scheme-handler/ao;\n");
		expect(entry).toContain("NoDisplay=true\n");
	});

	it("quotes a path as `ao start` does, so the two write the same entry", () => {
		expect(desktopExecPath('/home/dev/My "Apps"/a$b`c%d\\e.AppImage')).toBe(
			'"/home/dev/My \\"Apps\\"/a\\$b\\`c%%d\\\\e.AppImage"',
		);
	});
});

describe("ensureLinuxUrlHandler", () => {
	it("repairs an entry `ao start` left pointing at a temporary mount, and makes it the default", async () => {
		const stale = linuxUrlHandlerEntry(MOUNT_EXEC);
		const system = fakeSystem({ files: { [ENTRY_FILE]: stale }, defaults: { "x-scheme-handler/ao-app": LINUX_URL_HANDLER_ENTRY } });

		await expect(ensureLinuxUrlHandler(system.deps)).resolves.toEqual({ status: "registered" });

		expect(system.files.get(ENTRY_FILE)).toBe(linuxUrlHandlerEntry(APPIMAGE));
		expect(system.defaults.get("x-scheme-handler/ao-app")).toBe(LINUX_URL_HANDLER_ENTRY);
		expect(system.defaults.get("x-scheme-handler/ao")).toBe(LINUX_URL_HANDLER_ENTRY);
		expect(system.commands).toContain(`update-desktop-database ${HOME}/.local/share/applications`);
	});

	it("changes nothing when the entry and both defaults are already right", async () => {
		const system = fakeSystem({
			files: { [ENTRY_FILE]: linuxUrlHandlerEntry(APPIMAGE) },
			defaults: { "x-scheme-handler/ao-app": LINUX_URL_HANDLER_ENTRY, "x-scheme-handler/ao": LINUX_URL_HANDLER_ENTRY },
		});

		await expect(ensureLinuxUrlHandler(system.deps)).resolves.toEqual({ status: "unchanged" });

		expect(system.commands.filter((command) => !command.startsWith("xdg-mime query"))).toEqual([]);
	});

	it("takes the default back from another app's entry", async () => {
		const system = fakeSystem({
			files: { [ENTRY_FILE]: linuxUrlHandlerEntry(APPIMAGE) },
			defaults: { "x-scheme-handler/ao-app": "agent-orchestrator.desktop", "x-scheme-handler/ao": LINUX_URL_HANDLER_ENTRY },
		});

		await expect(ensureLinuxUrlHandler(system.deps)).resolves.toEqual({ status: "registered" });

		expect(system.commands).toContain(`xdg-mime default ${LINUX_URL_HANDLER_ENTRY} x-scheme-handler/ao-app`);
		expect(system.commands).not.toContain(`xdg-mime default ${LINUX_URL_HANDLER_ENTRY} x-scheme-handler/ao`);
	});

	it("writes under XDG_DATA_HOME when it is set", async () => {
		const system = fakeSystem({ env: { APPIMAGE, XDG_DATA_HOME: "/data/dev" } });

		await ensureLinuxUrlHandler(system.deps);

		expect(system.files.get(`/data/dev/applications/${LINUX_URL_HANDLER_ENTRY}`)).toBe(linuxUrlHandlerEntry(APPIMAGE));
	});

	it("never registers a temporary mount path", async () => {
		const system = fakeSystem({ env: {}, files: { [ENTRY_FILE]: linuxUrlHandlerEntry(APPIMAGE) } });

		await expect(ensureLinuxUrlHandler(system.deps)).resolves.toEqual({ status: "skipped", reason: "temporary_path" });

		expect(system.files.get(ENTRY_FILE)).toBe(linuxUrlHandlerEntry(APPIMAGE));
		expect(system.commands).toEqual([]);
	});

	it("reports a missing xdg-mime instead of throwing", async () => {
		const system = fakeSystem({ xdgMimeMissing: true });

		await expect(ensureLinuxUrlHandler(system.deps)).resolves.toEqual({ status: "failed", reason: "xdg_mime_missing" });
	});

	it("reports a default that does not stick", async () => {
		const system = fakeSystem({ ignoreDefault: true });

		await expect(ensureLinuxUrlHandler(system.deps)).resolves.toEqual({ status: "failed", reason: "not_default" });
	});

	it("reports an entry it cannot write", async () => {
		const system = fakeSystem({});
		system.deps.writeFile = async () => {
			throw Object.assign(new Error("read-only"), { code: "EROFS" });
		};

		await expect(ensureLinuxUrlHandler(system.deps)).resolves.toEqual({ status: "failed", reason: "write_failed" });
	});
});

describe("systemToolEnv", () => {
	it("keeps an AppImage's own libraries away from system tools", () => {
		const env = { APPDIR: "/tmp/.mount_x", LD_LIBRARY_PATH: "/tmp/.mount_x/usr/lib", LD_PRELOAD: "x.so", PATH: "/usr/bin", HOME: HOME };
		expect(systemToolEnv(env)).toEqual({ APPDIR: "/tmp/.mount_x", PATH: "/usr/bin", HOME: HOME });
	});

	it("leaves an installed app's environment as it is", () => {
		const env = { LD_LIBRARY_PATH: "/opt/lib", PATH: "/usr/bin" };
		expect(systemToolEnv(env)).toBe(env);
	});
});
