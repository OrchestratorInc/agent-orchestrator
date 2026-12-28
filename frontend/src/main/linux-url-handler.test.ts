// @vitest-environment node
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	LINUX_URL_HANDLER_ENTRY,
	desktopExecPath,
	ensureLinuxUrlHandler,
	execPathFromEntry,
	isAppImageMountPath,
	linuxUrlHandlerEntry,
	runningAppImagePath,
	systemToolEnv,
	writeEntryFile,
	type LinuxUrlHandlerDeps,
} from "./linux-url-handler";

const HOME = "/home/dev";
const ENTRY_FILE = `${HOME}/.local/share/applications/${LINUX_URL_HANDLER_ENTRY}`;
const APPIMAGE = "/home/dev/Apps/agent-orchestrator.AppImage";
const MOUNT_EXEC = "/tmp/.mount_agentaacDpP/agent-orchestrator";
const DEB_EXEC = "/opt/Agent Orchestrator/agent-orchestrator";

function fakeSystem(options: {
	env?: Record<string, string | undefined>;
	execPath?: string;
	files?: Record<string, string>;
	defaults?: Record<string, string>;
	xdgMimeMissing?: boolean;
	ignoreDefault?: boolean;
	existing?: string[];
}) {
	const files = new Map(Object.entries(options.files ?? {}));
	const defaults = new Map(Object.entries(options.defaults ?? {}));
	const commands: string[] = [];
	const deps: LinuxUrlHandlerDeps = {
		env: options.env ?? { APPIMAGE },
		execPath: options.execPath ?? MOUNT_EXEC,
		homeDir: HOME,
		fileExists: async (file) => files.has(file) || file === APPIMAGE || file === DEB_EXEC || (options.existing ?? []).includes(file),
		readFile: async (file) => files.get(file) ?? null,
		writeFile: async (file, contents) => {
			files.set(file, contents);
		},
		removeFile: async (file) => {
			files.delete(file);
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

describe("runningAppImagePath", () => {
	const exists = (file: string) => file === APPIMAGE;

	it("is the .AppImage file while the executable runs from its mount", () => {
		expect(runningAppImagePath({ APPIMAGE }, MOUNT_EXEC, exists)).toBe(APPIMAGE);
	});

	it("is null without a usable APPIMAGE", () => {
		expect(runningAppImagePath({}, MOUNT_EXEC, exists)).toBeNull();
		expect(runningAppImagePath({ APPIMAGE: "/home/dev/gone.AppImage" }, MOUNT_EXEC, exists)).toBeNull();
		expect(runningAppImagePath({ APPIMAGE: "relative.AppImage" }, MOUNT_EXEC, exists)).toBeNull();
	});

	it("ignores an APPIMAGE another application passed to an installed binary", () => {
		expect(runningAppImagePath({ APPIMAGE }, DEB_EXEC, exists)).toBeNull();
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
		expect(entry).toContain(`Exec=${APPIMAGE} %u\n`);
		expect(entry).toContain("MimeType=x-scheme-handler/ao-app;x-scheme-handler/ao;\n");
		expect(entry).toContain("NoDisplay=true\n");
	});

	it("quotes only a path that needs it, since xdg-open on Hyprland cannot find a quoted one", () => {
		expect(desktopExecPath("/home/dev/Apps/AO-1.0_x64.AppImage")).toBe("/home/dev/Apps/AO-1.0_x64.AppImage");
		expect(desktopExecPath("/home/dev/My Apps/AO.AppImage")).toBe('"/home/dev/My Apps/AO.AppImage"');
	});

	it("escapes both Desktop Entry layers as `ao start` does (a $ is \\\\$, a backslash four)", () => {
		expect(desktopExecPath("/home/dev/d$x/AO.AppImage")).toBe('"/home/dev/d\\\\$x/AO.AppImage"');
		expect(desktopExecPath('/home/dev/My "Apps"/a$b`c%d\\e.AppImage')).toBe(
			'"/home/dev/My \\\\"Apps\\\\"/a\\\\$b\\\\`c%%d\\\\\\\\e.AppImage"',
		);
	});

	it("reads back the path it wrote", () => {
		for (const file of [APPIMAGE, '/home/dev/My "Apps"/a$b`c%d\\e.AppImage', "/tmp/Agent Orchestrator 100%.AppImage"]) {
			expect(execPathFromEntry(linuxUrlHandlerEntry(file))).toBe(file);
		}
		expect(execPathFromEntry(`[Desktop Entry]\nExec="${APPIMAGE}" %u\n`)).toBe(APPIMAGE);
		expect(execPathFromEntry("[Desktop Entry]\nExec=other --flag\n")).toBeNull();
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

		await expect(ensureLinuxUrlHandler(system.deps)).resolves.toEqual({ status: "skipped", reason: "not_appimage" });

		expect(system.files.get(ENTRY_FILE)).toBe(linuxUrlHandlerEntry(APPIMAGE));
		expect(system.commands).toEqual([]);
	});

	it("leaves a deb/rpm build to its package's registration, even with an inherited APPIMAGE", async () => {
		const system = fakeSystem({ env: { APPIMAGE }, execPath: DEB_EXEC });

		await expect(ensureLinuxUrlHandler(system.deps)).resolves.toEqual({ status: "skipped", reason: "not_appimage" });

		expect(system.files.has(ENTRY_FILE)).toBe(false);
		expect(system.commands).toEqual([]);
	});

	it("removes its own entry once the executable it names is gone (deleted AppImage, removed package)", async () => {
		const system = fakeSystem({ env: {}, execPath: DEB_EXEC, files: { [ENTRY_FILE]: linuxUrlHandlerEntry("/home/dev/Old/gone.AppImage") } });

		await expect(ensureLinuxUrlHandler(system.deps)).resolves.toEqual({ status: "removed_stale" });

		expect(system.files.has(ENTRY_FILE)).toBe(false);
	});

	it("keeps an entry with that name that is not one of ours", async () => {
		const foreign = "[Desktop Entry]\nType=Application\nName=Something else\nExec=\"/home/dev/gone\" %u\n";
		const system = fakeSystem({ env: {}, execPath: DEB_EXEC, files: { [ENTRY_FILE]: foreign } });

		await expect(ensureLinuxUrlHandler(system.deps)).resolves.toEqual({ status: "skipped", reason: "not_appimage" });

		expect(system.files.get(ENTRY_FILE)).toBe(foreign);
	});

	it.each(["/home/dev/a\nb.AppImage", "/home/dev/Agent Orchestrator 100%.AppImage"])(
		"refuses a path no launcher can run from an Exec line (%j)",
		async (unsafe) => {
			const system = fakeSystem({ env: { APPIMAGE: unsafe }, existing: [unsafe] });

			await expect(ensureLinuxUrlHandler(system.deps)).resolves.toEqual({ status: "skipped", reason: "unsafe_path" });

			expect(system.files.has(ENTRY_FILE)).toBe(false);
		},
	);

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

describe("writeEntryFile", () => {
	it("writes the entry world-readable (0644), like `ao start`", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-url-handler-"));
		try {
			const file = path.join(dir, "applications", LINUX_URL_HANDLER_ENTRY);
			await writeEntryFile(file, linuxUrlHandlerEntry(APPIMAGE));
			expect((await stat(file)).mode & 0o777).toBe(0o644);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("removes its temporary file when the rename fails", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-url-handler-"));
		try {
			const file = path.join(dir, LINUX_URL_HANDLER_ENTRY);
			await mkdir(file);
			await writeFile(path.join(file, "keep"), "x");
			await expect(writeEntryFile(file, "entry")).rejects.toThrow();
			expect((await readdir(dir)).filter((name) => name.includes(".tmp-"))).toEqual([]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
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
