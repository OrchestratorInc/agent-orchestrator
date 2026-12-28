// @vitest-environment node
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeCliLinkIo } from "../main/cli-link-fs";
import {
	CLI_LINK_DIRECTORY,
	CLI_LINK_MARKER_FILE,
	addCliLinkToPath,
	cliLinkPathSetup,
	inspectCliLink,
	linkCli,
	linkCliOnFirstLaunch,
	selectCliLinkDirectory,
	unlinkCli,
	type CliLinkIo,
	type CliLinkRequest,
} from "./cli-link";

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function layout() {
	const root = await mkdtemp(path.join(tmpdir(), "ao-cli-link-"));
	roots.push(root);
	const linkDirectory = path.join(root, "bin");
	const dataDir = path.join(root, "data");
	const apps = path.join(root, "apps");
	await mkdir(linkDirectory);
	await mkdir(apps, { recursive: true });
	return { root, linkDirectory, dataDir, apps };
}

async function executable(directory: string, name: string, version: string): Promise<string> {
	const file = path.join(directory, name);
	await mkdir(directory, { recursive: true });
	await writeFile(
		file,
		`#!/bin/sh\nif [ -n "$HOME" ]; then exit 4; fi\nif [ "$1" != version ]; then exit 2; fi\nprintf '%s\\n' '${version}'\n`,
	);
	await chmod(file, 0o755);
	return file;
}

function request(partial: Partial<CliLinkRequest> & Pick<CliLinkRequest, "appCliPath" | "linkDirectory" | "dataDir">): CliLinkRequest {
	return {
		platform: "darwin",
		isPackaged: true,
		...partial,
	};
}

function counting(io: CliLinkIo): CliLinkIo & { symlinks: number } {
	const counted = { symlinks: 0 };
	return {
		...io,
		symlinks: 0,
		symlink: async (target, link) => {
			counted.symlinks += 1;
			countedHolder.symlinks = counted.symlinks;
			await io.symlink(target, link);
		},
	};
}

const countedHolder = { symlinks: 0 };

describe("cli link", () => {
	it("refuses to inspect a real global bin directory from tests", async () => {
		await expect(inspectCliLink(nodeCliLinkIo(), request({
			appCliPath: "/tmp/ao",
			linkDirectory: CLI_LINK_DIRECTORY,
			dataDir: "/tmp/ao-cli-link-data",
		}))).rejects.toThrow(/real global CLI directory/);
	});

	it("hides the row on Windows and AppImage and explains an unpackaged checkout", async () => {
		const { linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(path.join(apps, "current"), "ao", "1.0.0");
		const base = request({ appCliPath, linkDirectory, dataDir });
		expect(await inspectCliLink(nodeCliLinkIo(), { ...base, platform: "win32" })).toMatchObject({
			ok: false,
			code: "unsupported",
			hidden: true,
		});
		expect(await inspectCliLink(nodeCliLinkIo(), { ...base, appImage: "/opt/AO.AppImage" })).toMatchObject({ ok: false, hidden: true });
		const unpackaged = await inspectCliLink(nodeCliLinkIo(), { ...base, isPackaged: false });
		expect(unpackaged).toMatchObject({ code: "unsupported" });
		expect(unpackaged.ok || unpackaged.hidden).toBeUndefined();
		expect(await lstat(path.join(linkDirectory, "ao")).catch(() => null)).toBeNull();
	});

	it("links a missing command, reports version from a clean environment, and is idempotent", async () => {
		const { linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(path.join(apps, "current"), "ao", "2.4.0");
		const io = counting(nodeCliLinkIo());
		countedHolder.symlinks = 0;
		const req = request({ appCliPath, linkDirectory, dataDir });
		const missing = await inspectCliLink(io, req);
		expect(missing).toMatchObject({ ok: true, status: { current: { kind: "missing" }, proposedVersion: "2.4.0" } });
		const linked = await linkCli(io, req);
		expect(linked).toMatchObject({ ok: true, changed: true, version: "2.4.0", targetPath: appCliPath });
		expect(await readlink(path.join(linkDirectory, "ao"))).toBe(appCliPath);
		const again = await linkCli(io, { ...req, confirmReplacement: true });
		expect(again).toMatchObject({ ok: true, changed: false, version: "2.4.0" });
		expect(countedHolder.symlinks).toBe(2);
		expect(await readFile(path.join(dataDir, CLI_LINK_MARKER_FILE), "utf8")).toContain(appCliPath);
	});

	it("does not replace an unrelated executable and will not unlink it", async () => {
		const { linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(path.join(apps, "current"), "ao", "3.0.0");
		const foreign = path.join(linkDirectory, "ao");
		await writeFile(foreign, "#!/bin/sh\nprintf 'other\\n'\n");
		await chmod(foreign, 0o755);
		const before = await readFile(foreign, "utf8");
		const req = request({ appCliPath, linkDirectory, dataDir, confirmReplacement: true });
		expect(await linkCli(nodeCliLinkIo(), req)).toMatchObject({ ok: false, code: "foreign" });
		expect(await unlinkCli(nodeCliLinkIo(), req)).toMatchObject({ ok: false, code: "foreign" });
		expect(await readFile(foreign, "utf8")).toBe(before);
	});

	it("requires confirmation before repairing a stale AO link and keeps the old binary", async () => {
		const { linkDirectory, dataDir, apps } = await layout();
		const oldCli = await executable(path.join(apps, "old"), "ao", "1.0.0");
		const appCliPath = await executable(path.join(apps, "current"), "ao", "4.0.0");
		const linkPath = path.join(linkDirectory, "ao");
		const io = nodeCliLinkIo();
		await io.symlink(oldCli, linkPath);
		await io.writeText(path.join(dataDir, CLI_LINK_MARKER_FILE), `${JSON.stringify({ version: 1, linkPath, targetPath: oldCli })}\n`);
		const req = request({ appCliPath, linkDirectory, dataDir });
		expect(await inspectCliLink(io, req)).toMatchObject({ ok: true, status: { current: { kind: "stale", target: oldCli }, proposedVersion: "4.0.0" } });
		expect(await linkCli(io, req)).toMatchObject({ ok: false, code: "confirmation-required" });
		expect(await readlink(linkPath)).toBe(oldCli);
		const repaired = await linkCli(io, { ...req, confirmReplacement: true, expectedTarget: oldCli });
		expect(repaired).toMatchObject({ ok: true, changed: true, version: "4.0.0", targetPath: appCliPath });
		expect(await readlink(linkPath)).toBe(appCliPath);
		expect(await readFile(oldCli, "utf8")).toContain("1.0.0");
	});

	it("repairs a dangling AO link and unlinks only that symlink", async () => {
		const { linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(path.join(apps, "current"), "ao", "5.0.0");
		const linkPath = path.join(linkDirectory, "ao");
		const gone = path.join(apps, "gone", "ao");
		const io = nodeCliLinkIo();
		await io.symlink(gone, linkPath);
		await io.writeText(path.join(dataDir, CLI_LINK_MARKER_FILE), `${JSON.stringify({ version: 1, linkPath, targetPath: gone })}\n`);
		const req = request({ appCliPath, linkDirectory, dataDir, confirmReplacement: true, expectedTarget: gone });
		expect(await linkCli(io, req)).toMatchObject({ ok: true, version: "5.0.0" });
		expect(await unlinkCli(io, { ...req, expectedTarget: appCliPath })).toMatchObject({ ok: true, changed: true });
		expect(await lstat(linkPath).catch(() => null)).toBeNull();
		expect(await lstat(appCliPath)).toBeTruthy();
		expect(await readFile(path.join(dataDir, CLI_LINK_MARKER_FILE), "utf8").catch(() => null)).toBeNull();
	});

	it("reports a permission failure and leaves the directory untouched", async () => {
		if (typeof process.getuid === "function" && process.getuid() === 0) return;
		const { linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(path.join(apps, "current"), "ao", "6.0.0");
		await chmod(linkDirectory, 0o555);
		try {
			const result = await linkCli(nodeCliLinkIo(), request({ appCliPath, linkDirectory, dataDir, confirmReplacement: true }));
			expect(result).toMatchObject({ ok: false, code: "permission" });
			expect(await lstat(path.join(linkDirectory, "ao")).catch(() => null)).toBeNull();
		} finally {
			await chmod(linkDirectory, 0o755);
		}
	});

	it("fails when the app CLI is missing", async () => {
		const { linkDirectory, dataDir, apps } = await layout();
		const result = await linkCli(nodeCliLinkIo(), request({
			appCliPath: path.join(apps, "missing", "ao"),
			linkDirectory,
			dataDir,
			confirmReplacement: true,
		}));
		expect(result).toMatchObject({ ok: false, code: "missing-app" });
	});

	it("shows a user made symlink to the app CLI as linked and never claims it", async () => {
		const { linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(apps, "ao", "1.0.0");
		const linkPath = path.join(linkDirectory, "ao");
		await symlink(appCliPath, linkPath);
		const req = request({ appCliPath, linkDirectory, dataDir, confirmReplacement: true, expectedTarget: appCliPath });
		expect(await inspectCliLink(nodeCliLinkIo(), req)).toMatchObject({ ok: true, status: { current: { kind: "linked", managed: false } } });
		expect(await linkCli(nodeCliLinkIo(), req)).toMatchObject({ ok: true, changed: false });
		expect(await unlinkCli(nodeCliLinkIo(), req)).toMatchObject({ ok: false, code: "foreign" });
		expect(await unlinkCli(nodeCliLinkIo(), { ...req, confirmReplacement: false })).toMatchObject({ ok: false, code: "foreign" });
		expect(await readlink(linkPath)).toBe(appCliPath);
		expect(await readFile(path.join(dataDir, CLI_LINK_MARKER_FILE)).catch(() => null)).toBeNull();
	});

	it("refuses a link replaced by the user after AO wrote its marker", async () => {
		const { linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(path.join(apps, "current"), "ao", "1.0.0");
		const userCli = await executable(path.join(apps, "user"), "ao", "2.0.0");
		const linkPath = path.join(linkDirectory, "ao");
		const io = nodeCliLinkIo();
		const req = request({ appCliPath, linkDirectory, dataDir });
		expect((await linkCli(io, req)).ok).toBe(true);
		await rm(linkPath);
		await symlink(userCli, linkPath);
		expect(await inspectCliLink(io, req)).toMatchObject({ ok: true, status: { current: { kind: "foreign", target: userCli } } });
		expect(await linkCli(io, { ...req, confirmReplacement: true, expectedTarget: userCli })).toMatchObject({ code: "foreign" });
		expect(await unlinkCli(io, { ...req, confirmReplacement: true, expectedTarget: userCli })).toMatchObject({ code: "foreign" });
		expect(await readlink(linkPath)).toBe(userCli);
	});

	it("keeps the old link and marker when replacement fails", async () => {
		const { linkDirectory, dataDir, apps } = await layout();
		const oldCli = await executable(path.join(apps, "old"), "ao", "1.0.0");
		const appCliPath = await executable(path.join(apps, "new"), "ao", "2.0.0");
		const io = nodeCliLinkIo();
		const linkPath = path.join(linkDirectory, "ao");
		await io.symlink(oldCli, linkPath);
		await io.writeText(path.join(dataDir, CLI_LINK_MARKER_FILE), JSON.stringify({ version: 1, linkPath, targetPath: oldCli }));
		const failing: CliLinkIo = { ...io, rename: async () => { throw Object.assign(new Error("disk failed"), { code: "EIO" }); } };
		const result = await linkCli(failing, request({ appCliPath, linkDirectory, dataDir, confirmReplacement: true, expectedTarget: oldCli }));
		expect(result).toMatchObject({ ok: false, code: "io" });
		expect(await readlink(linkPath)).toBe(oldCli);
		expect(await readFile(path.join(dataDir, CLI_LINK_MARKER_FILE), "utf8")).toContain(oldCli);
	});

	it("does not mutate the link when staged version verification fails", async () => {
		const { linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(apps, "ao", "1.0.0");
		const io = nodeCliLinkIo();
		let calls = 0;
		const failing: CliLinkIo = { ...io, version: async (file) => {
			if (++calls === 2) throw new Error("timeout");
			return io.version(file);
		} };
		expect(await linkCli(failing, request({ appCliPath, linkDirectory, dataDir }))).toMatchObject({ ok: false, code: "version" });
		expect(await lstat(path.join(linkDirectory, "ao")).catch(() => null)).toBeNull();
	});

	it("does not create a link when writing its marker fails", async () => {
		const { linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(apps, "ao", "1.0.0");
		const io = nodeCliLinkIo();
		const failing: CliLinkIo = { ...io, writeText: async () => { throw Object.assign(new Error("marker denied"), { code: "EACCES" }); } };
		expect(await linkCli(failing, request({ appCliPath, linkDirectory, dataDir }))).toMatchObject({ ok: false, code: "permission" });
		expect(await lstat(path.join(linkDirectory, "ao")).catch(() => null)).toBeNull();
	});

	it("refuses translocated and mounted macOS app bundles", async () => {
		const { linkDirectory, dataDir } = await layout();
		for (const appCliPath of ["/private/var/folders/tmp/AppTranslocation/id/AO.app/Contents/Resources/daemon/ao", "/Volumes/AO/AO.app/Contents/Resources/daemon/ao"]) {
			expect(await inspectCliLink(nodeCliLinkIo(), request({ appCliPath, linkDirectory, dataDir }))).toMatchObject({ ok: false, code: "unsupported" });
		}
	});

	it("reports the executable a fresh login shell finds first", async () => {
		const { root, linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(apps, "ao", "1.0.0");
		const earlier = path.join(root, "earlier");
		await executable(earlier, "ao", "other");
		const result = await inspectCliLink(nodeCliLinkIo(), request({
			appCliPath, linkDirectory, dataDir, shellPath: `${earlier}:${linkDirectory}`,
		}));
		expect(result.ok && result.status.shadowedBy).toBe(path.join(earlier, "ao"));
		expect(await linkCli(nodeCliLinkIo(), request({
			appCliPath, linkDirectory, dataDir, shellPath: `${earlier}:${linkDirectory}`,
		}))).toMatchObject({ ok: false, code: "unsupported" });
		expect(await lstat(path.join(linkDirectory, "ao")).catch(() => null)).toBeNull();
	});

	it("selects a writable supported directory on the login PATH without changing the protected directory", async () => {
		const { root, linkDirectory, dataDir, apps } = await layout();
		const protectedDirectory = path.join(root, "protected");
		await mkdir(protectedDirectory);
		const io = nodeCliLinkIo();
		const restricted: CliLinkIo = { ...io, canWrite: async (directory) => directory === protectedDirectory ? false : io.canWrite(directory) };
		const shellPath = `${protectedDirectory}:${linkDirectory}`;
		expect(await selectCliLinkDirectory(restricted, dataDir, shellPath, [protectedDirectory, linkDirectory])).toBe(linkDirectory);
		const appCliPath = await executable(apps, "ao", "1.0.0");
		expect(await linkCli(restricted, request({ appCliPath, linkDirectory, dataDir, shellPath }))).toMatchObject({ ok: true, linkPath: path.join(linkDirectory, "ao") });
		expect(await lstat(path.join(protectedDirectory, "ao")).catch(() => null)).toBeNull();
	});

	it("selects the directory where a command already points at this app", async () => {
		const { root, linkDirectory, dataDir, apps } = await layout();
		const later = path.join(root, "later");
		await mkdir(later);
		const appCliPath = await executable(apps, "ao", "1.0.0");
		await symlink(appCliPath, path.join(later, "ao"));
		const shellPath = `${linkDirectory}:${later}`;
		expect(await selectCliLinkDirectory(nodeCliLinkIo(), dataDir, shellPath, [linkDirectory, later], appCliPath)).toBe(later);
		expect(await inspectCliLink(nodeCliLinkIo(), request({ appCliPath, linkDirectory: later, dataDir, shellPath })))
			.toMatchObject({ ok: true, status: { current: { kind: "linked", managed: false } } });
		expect(await selectCliLinkDirectory(nodeCliLinkIo(), dataDir, shellPath, [linkDirectory, later])).toBe(linkDirectory);
	});

	function firstLaunch() {
		const state = { pending: true, asked: 0 };
		return {
			state,
			pending: async () => {
				state.asked += 1;
				return state.pending;
			},
			spend: async () => {
				state.pending = false;
			},
		};
	}

	it("links on a first launch only when the login shell PATH has no ao", async () => {
		const { root, linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(apps, "ao", "1.0.0");
		const other = path.join(root, "other");
		await executable(other, "ao", "9.9.9");
		const io = nodeCliLinkIo();
		const base = request({ appCliPath, linkDirectory, dataDir });
		const link = path.join(linkDirectory, "ao");

		const idle = firstLaunch();
		expect(await linkCliOnFirstLaunch(io, { ...base, isPackaged: false, shellPath: linkDirectory }, idle)).toBeNull();
		expect(await linkCliOnFirstLaunch(io, base, idle)).toBeNull();
		expect(idle.state).toEqual({ pending: true, asked: 0 });

		const taken = firstLaunch();
		expect(await linkCliOnFirstLaunch(io, { ...base, shellPath: `${linkDirectory}:${other}` }, taken)).toBeNull();
		expect(taken.state.pending).toBe(false);
		expect(await linkCliOnFirstLaunch(io, { ...base, shellPath: linkDirectory }, taken)).toBeNull();
		expect(await lstat(link).catch(() => null)).toBeNull();
		expect(await readFile(path.join(other, "ao"), "utf8")).toContain("9.9.9");

		const fresh = firstLaunch();
		expect(await linkCliOnFirstLaunch(io, { ...base, shellPath: `${appCliPath}:${linkDirectory}` }, fresh)).toMatchObject({ ok: true, changed: true, linkPath: link });
		expect(fresh.state.pending).toBe(false);
		expect(await readlink(link)).toBe(appCliPath);
		expect(JSON.parse(await readFile(path.join(dataDir, CLI_LINK_MARKER_FILE), "utf8"))).toMatchObject({ linkPath: link, targetPath: appCliPath });
	});

	it("keeps the first launch attempt when the app CLI does not answer", async () => {
		const { linkDirectory, dataDir, apps } = await layout();
		const appCliPath = path.join(apps, "ao");
		await writeFile(appCliPath, "#!/bin/sh\nexit 3\n");
		await chmod(appCliPath, 0o755);
		const attempt = firstLaunch();
		expect(await linkCliOnFirstLaunch(nodeCliLinkIo(), { ...request({ appCliPath, linkDirectory, dataDir }), shellPath: linkDirectory }, attempt)).toMatchObject({ ok: false, code: "version" });
		expect(attempt.state.pending).toBe(true);
		expect(await lstat(path.join(linkDirectory, "ao")).catch(() => null)).toBeNull();
	});

	it.skipIf(process.getuid?.() === 0)("does not link on a first launch beside a PATH folder it cannot read", async () => {
		const { root, linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(apps, "ao", "1.0.0");
		const closed = path.join(root, "closed");
		await mkdir(closed);
		await chmod(closed, 0o000);
		const attempt = firstLaunch();
		try {
			expect(await linkCliOnFirstLaunch(nodeCliLinkIo(), { ...request({ appCliPath, linkDirectory, dataDir }), shellPath: `${closed}:${linkDirectory}` }, attempt)).toBeNull();
		} finally {
			await chmod(closed, 0o755);
		}
		expect(attempt.state.pending).toBe(false);
		expect(await lstat(path.join(linkDirectory, "ao")).catch(() => null)).toBeNull();
	});

	it("keeps an existing AO managed link in its original directory for repair and unlink", async () => {
		const { root, linkDirectory, dataDir, apps } = await layout();
		const alternative = path.join(root, "alternative");
		await mkdir(alternative);
		const appCliPath = await executable(apps, "ao", "1.0.0");
		const io = nodeCliLinkIo();
		const req = request({ appCliPath, linkDirectory, dataDir, shellPath: `${linkDirectory}:${alternative}` });
		expect((await linkCli(io, req)).ok).toBe(true);
		expect(await selectCliLinkDirectory(io, dataDir, `${alternative}:${linkDirectory}`, [alternative, linkDirectory])).toBe(linkDirectory);
		expect(await unlinkCli(io, { ...req, confirmReplacement: true, expectedTarget: appCliPath })).toMatchObject({ ok: true, changed: true });
		expect(await lstat(path.join(alternative, "ao")).catch(() => null)).toBeNull();
	});

	it("links into a directory absent from the login PATH only when asked, never on first launch", async () => {
		const { root, linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(apps, "ao", "1.0.0");
		const req = request({ appCliPath, linkDirectory, dataDir, shellPath: path.join(root, "other") });
		const attempt = firstLaunch();
		expect(await linkCliOnFirstLaunch(nodeCliLinkIo(), req, attempt)).toBeNull();
		expect(attempt.state.pending).toBe(false);
		expect(await lstat(path.join(linkDirectory, "ao")).catch(() => null)).toBeNull();
		expect(await linkCli(nodeCliLinkIo(), req)).toMatchObject({ ok: true, changed: true });
		expect(await inspectCliLink(nodeCliLinkIo(), req)).toMatchObject({ ok: true, status: { current: { kind: "linked" }, onPath: false } });
	});

	it("picks the startup file and line for the login shell", () => {
		const home = "/home/u";
		const directory = "/home/u/.local/bin";
		expect(cliLinkPathSetup(directory, home, { SHELL: "/bin/zsh" }, "darwin")).toEqual({ file: "/home/u/.zshrc", line: 'export PATH="$PATH:$HOME/.local/bin"' });
		expect(cliLinkPathSetup(directory, home, { SHELL: "/bin/zsh", ZDOTDIR: "/home/u/.zsh" }, "darwin")).toMatchObject({ file: "/home/u/.zsh/.zshrc" });
		expect(cliLinkPathSetup(directory, home, { SHELL: "/usr/bin/fish" }, "linux")).toEqual({ file: "/home/u/.config/fish/config.fish", line: "fish_add_path --append --path $HOME/.local/bin" });
		expect(cliLinkPathSetup(directory, home, { SHELL: "/bin/bash" }, "linux")).toMatchObject({ file: "/home/u/.bashrc" });
		expect(cliLinkPathSetup(directory, home, { SHELL: "/bin/bash" }, "darwin")).toBeUndefined();
		expect(cliLinkPathSetup(directory, home, {}, "linux")).toBeUndefined();
		expect(cliLinkPathSetup(directory, home, { SHELL: "/bin/zsh", ZDOTDIR: "relative" }, "darwin")).toBeUndefined();
		expect(cliLinkPathSetup('/opt/a"; touch /tmp/x; "', home, { SHELL: "/bin/zsh" }, "darwin")).toBeUndefined();
	});

	it("adds the link folder to PATH once, and only for a command Orchestrator installed that runs first", async () => {
		const { root, linkDirectory, dataDir, apps } = await layout();
		const appCliPath = await executable(apps, "ao", "1.0.0");
		const other = path.join(root, "other");
		const startupFile = path.join(root, ".zshrc");
		const io = nodeCliLinkIo();
		const req = request({ appCliPath, linkDirectory, dataDir, shellPath: other, home: root, shellEnv: { SHELL: "/bin/zsh" } });
		expect(await addCliLinkToPath(io, req)).toMatchObject({ ok: false, code: "unsupported" });
		expect((await linkCli(io, req)).ok).toBe(true);
		await executable(other, "ao", "9.9.9");
		expect(await addCliLinkToPath(io, req)).toMatchObject({ ok: false, code: "unsupported" });
		expect(await lstat(startupFile).catch(() => null)).toBeNull();
		await rm(path.join(other, "ao"));
		expect(await addCliLinkToPath(io, req)).toMatchObject({ ok: true, status: { pathSetup: { file: startupFile, added: true } } });
		expect(await addCliLinkToPath(io, req)).toMatchObject({ ok: true, status: { pathSetup: { added: true } } });
		expect(await readFile(startupFile, "utf8")).toBe('\n# Added by Orchestrator\nexport PATH="$PATH:$HOME/bin"\n');
	});

	it("rejects a stale target changed since the confirmation dialog opened", async () => {
		const { linkDirectory, dataDir, apps } = await layout();
		const oldCli = await executable(path.join(apps, "old"), "ao", "1.0.0");
		const appCliPath = await executable(path.join(apps, "new"), "ao", "2.0.0");
		const linkPath = path.join(linkDirectory, "ao");
		const io = nodeCliLinkIo();
		await io.symlink(oldCli, linkPath);
		await io.writeText(path.join(dataDir, CLI_LINK_MARKER_FILE), JSON.stringify({ version: 1, linkPath, targetPath: oldCli }));
		const req = request({ appCliPath, linkDirectory, dataDir, confirmReplacement: true, expectedTarget: "a different target" });
		expect(await linkCli(io, req)).toMatchObject({ ok: false, code: "confirmation-required" });
		expect(await unlinkCli(io, req)).toMatchObject({ ok: false, code: "confirmation-required" });
		expect(await readlink(linkPath)).toBe(oldCli);
	});

	it("creates a missing link directory before linking", async () => {
		const { root, dataDir, apps } = await layout();
		const appCliPath = await executable(apps, "ao", "1.0.0");
		const linkDirectory = path.join(root, "absent", "bin");
		expect(await linkCli(nodeCliLinkIo(), request({ appCliPath, dataDir, linkDirectory }))).toMatchObject({ ok: true, changed: true });
		expect(await readlink(path.join(linkDirectory, "ao"))).toBe(appCliPath);
	});
});
