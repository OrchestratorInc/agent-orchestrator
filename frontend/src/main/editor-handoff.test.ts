// @vitest-environment node
import path from "node:path";
import os from "node:os";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { createEditorHandoff, type EditorHandoffDeps } from "./editor-handoff";

function deps(overrides: Partial<EditorHandoffDeps> = {}): EditorHandoffDeps {
	return {
		platform: "darwin",
		env: { PATH: "/bin" },
		homeDir: "/Users/tester",
		resolveWorkspace: vi.fn().mockResolvedValue("/worktrees/ao-1"),
		resolveArtifactDir: vi.fn().mockResolvedValue("/ao/data/artifacts/ao-1"),
		readPreference: vi.fn().mockResolvedValue("cursor"),
		writePreference: vi.fn().mockResolvedValue(undefined),
		launch: vi.fn().mockResolvedValue(undefined),
		openDirectory: vi.fn().mockResolvedValue(undefined),
		revealPath: vi.fn().mockResolvedValue(undefined),
		realPath: vi.fn(async (candidatePath: string) => candidatePath),
		isExecutable: (candidatePath) => candidatePath === "/bin/code",
		isDirectory: (candidatePath) => candidatePath === "/Applications/Cursor.app",
		...overrides,
	};
}

// Simulate Windows paths consistently on every test host.
function winDeps(overrides: Partial<EditorHandoffDeps> = {}): EditorHandoffDeps {
	return deps({
		platform: "win32",
		env: {
			PATH: path.win32.join("C", "bin"),
			LOCALAPPDATA: path.win32.join("C:", "Users", "tester", "AppData", "Local"),
			ProgramFiles: path.win32.join("C:", "Program Files"),
			PATHEXT: ".COM;.EXE;.BAT;.CMD",
			ComSpec: "C:\\Windows\\System32\\cmd.exe",
		},
		homeDir: path.win32.join("C:", "Users", "tester"),
		isDirectory: () => false,
		...overrides,
	});
}

function installedExecutables(...expectedPaths: string[]) {
	const expected = new Set(expectedPaths);
	return (candidatePath: string) => expected.has(candidatePath);
}

describe("editor handoff", () => {
	it("detects Dock-installed apps and keeps Finder and Terminal as safe fallbacks", async () => {
		const handoff = createEditorHandoff(deps());
		const state = await handoff.getState("ao-1");
		expect(state).toMatchObject({ preferredEditorId: "cursor", workspaceAvailable: true });
		expect(state.targets.map(({ id }) => id)).toEqual(["cursor", "vscode", "file-manager", "terminal"]);
	});

	it("ignores the Cursor Agent CLI shim when the Cursor IDE is not installed", async () => {
		const shim = "/Users/tester/.local/bin/cursor";
		const input = deps({
			env: { PATH: "/Users/tester/.local/bin" },
			isExecutable: (value) => value === shim,
			isDirectory: () => false,
			readFileHead: (value) => value === shim ? "echo \"Error: No Cursor IDE installation found.\"" : undefined,
		});
		const state = await createEditorHandoff(input).getState("ao-1");
		expect(state.targets.map(({ id }) => id)).not.toContain("cursor");
		// The IDE app bundle still wins when installed alongside the shim.
		const withApp = await createEditorHandoff({ ...input, isDirectory: (value) => value === "/Applications/Cursor.app" }).getState("ao-1");
		expect(withApp.targets.map(({ id }) => id)).toContain("cursor");
	});

	it("finds a real Cursor CLI later on PATH than the agent shim", async () => {
		const shim = "/home/tester/.local/bin/cursor";
		const input = deps({
			platform: "linux",
			env: { PATH: "/home/tester/.local/bin:/usr/bin" },
			isExecutable: (value) => value === shim || value === "/usr/bin/cursor",
			isDirectory: () => false,
			readFileHead: (value) => value === shim ? "echo \"Error: No Cursor IDE installation found.\"" : "#!/bin/sh",
		});
		await createEditorHandoff(input).open({ sessionId: "ao-1", targetId: "cursor" });
		expect(input.launch).toHaveBeenCalledWith("/usr/bin/cursor", ["/worktrees/ao-1"], "/worktrees/ao-1");
	});

	it.each(["/Applications", "/Users/tester/Applications"])("discovers Ghostty in %s without a CLI on PATH and sends the exact workspace as a folder-open event", async (root) => {
		const workspace = "/work trees/it's $safe; $(touch nope)";
		const input = deps({
			isExecutable: () => false,
			isDirectory: (value) => value === `${root}/Ghostty.app`,
			resolveWorkspace: vi.fn().mockResolvedValue(workspace),
		});
		const handoff = createEditorHandoff(input);
		expect((await handoff.getState("ao-1")).targets).toContainEqual({ id: "ghostty", name: "Ghostty", kind: "terminal" });
		await handoff.open({ sessionId: "ao-1", targetId: "ghostty" });
		expect(input.launch).toHaveBeenCalledWith("/usr/bin/open", ["-a", `${root}/Ghostty.app`, workspace], workspace);
		expect(input.writePreference).not.toHaveBeenCalled();
	});

	it.each([
		["iterm2", "iTerm", (dir: string) => ["-a", "/Applications/iTerm.app", dir]],
		["wezterm", "WezTerm", (dir: string) => ["-n", "-a", "/Applications/WezTerm.app", "--args", "start", "--cwd", dir]],
		["kitty", "kitty", (dir: string) => ["-n", "-a", "/Applications/kitty.app", "--args", "--directory", dir]],
		["alacritty", "Alacritty", (dir: string) => ["-n", "-a", "/Applications/Alacritty.app", "--args", "--working-directory", dir]],
	] as const)("opens a detected macOS %s app in the workspace", async (id, app, args) => {
		const input = deps({ isExecutable: () => false, isDirectory: (value) => value === `/Applications/${app}.app` });
		await createEditorHandoff(input).open({ sessionId: "ao-1", targetId: id });
		expect(input.launch).toHaveBeenCalledWith("/usr/bin/open", args("/worktrees/ao-1"), "/worktrees/ao-1");
	});

	it.each([
		["ghostty", ["--working-directory=/worktrees/ao-1"]],
		["wezterm", ["start", "--cwd", "/worktrees/ao-1"]],
		["kitty", ["--directory", "/worktrees/ao-1"]],
		["alacritty", ["--working-directory", "/worktrees/ao-1"]],
		["gnome-terminal", ["--working-directory=/worktrees/ao-1"]],
		["konsole", ["--workdir", "/worktrees/ao-1"]],
		["xfce4-terminal", ["--working-directory=/worktrees/ao-1"]],
	] as const)("discovers and launches Linux %s with its directory argument", async (id, args) => {
		const input = deps({ platform: "linux", isExecutable: installedExecutables(`/bin/${id}`), isDirectory: () => false });
		const handoff = createEditorHandoff(input);
		expect((await handoff.getState("ao-1")).targets.some((target) => target.id === id)).toBe(true);
		await handoff.open({ sessionId: "ao-1", targetId: id });
		expect(input.launch).toHaveBeenCalledWith(`/bin/${id}`, args, "/worktrees/ao-1");
	});

	it.each([false, true])("lists GNOME once when x-terminal-emulator is installed: %s", async (alternatives) => {
		const input = deps({ platform: "linux", env: { PATH: "/usr/bin" }, isDirectory: () => false,
			isExecutable: installedExecutables("/usr/bin/gnome-terminal", ...(alternatives ? ["/usr/bin/x-terminal-emulator"] : [])) });
		const handoff = createEditorHandoff(input);
		const terminals = (await handoff.getState("ao-1")).targets.filter((target) => target.kind === "terminal");
		expect(terminals).toEqual([{ id: "gnome-terminal", name: "GNOME Terminal", kind: "terminal" }]);
		await handoff.open({ sessionId: "ao-1", targetId: "gnome-terminal" });
		expect(input.launch).toHaveBeenCalledWith("/usr/bin/gnome-terminal", ["--working-directory=/worktrees/ao-1"], "/worktrees/ao-1");
	});

	it("keeps the generic Linux menu fallback when no named terminal resolves", async () => {
		const input = deps({ platform: "linux", isDirectory: () => false, isExecutable: installedExecutables("/bin/x-terminal-emulator") });
		const handoff = createEditorHandoff(input);
		expect((await handoff.getState("ao-1")).targets.filter((target) => target.kind === "terminal"))
			.toEqual([{ id: "terminal", name: "Terminal", kind: "terminal" }]);
		await handoff.open({ sessionId: "ao-1", targetId: "terminal" });
		expect(input.launch).toHaveBeenCalledWith("/bin/x-terminal-emulator", [], "/worktrees/ao-1");
	});

	it("retains distinct named Linux terminals and the generic target for existing callers", async () => {
		const input = deps({ platform: "linux", isDirectory: () => false,
			isExecutable: installedExecutables("/bin/gnome-terminal", "/bin/kitty", "/bin/x-terminal-emulator") });
		const handoff = createEditorHandoff(input);
		expect((await handoff.getState("ao-1")).targets.filter((target) => target.kind === "terminal").map((target) => target.id))
			.toEqual(["kitty", "gnome-terminal"]);
		await handoff.open({ sessionId: "ao-1", targetId: "terminal" });
		expect(input.launch).toHaveBeenCalledWith("/bin/x-terminal-emulator", [], "/worktrees/ao-1");
		await handoff.openArtifacts({ sessionId: "ao-1", targetId: "terminal" });
		expect(input.launch).toHaveBeenLastCalledWith("/bin/x-terminal-emulator", [], "/ao/data/artifacts/ao-1");
	});

	it("restores the generic Linux menu fallback when the named terminal is removed", async () => {
		let installed = true;
		const handoff = createEditorHandoff(deps({ platform: "linux", isDirectory: () => false,
			isExecutable: (value) => value === "/bin/x-terminal-emulator" || (installed && value === "/bin/gnome-terminal") }));
		expect((await handoff.getState("ao-1")).targets.filter((target) => target.kind === "terminal").map((target) => target.id)).toEqual(["gnome-terminal"]);
		installed = false;
		expect((await handoff.getState("ao-1")).targets.filter((target) => target.kind === "terminal").map((target) => target.id)).toEqual(["terminal"]);
	});

	it("discovers Windows Terminal from PATH", async () => {
		const input = winDeps({ isExecutable: installedExecutables("C\\bin\\wt.exe") });
		await createEditorHandoff(input).open({ sessionId: "ao-1", targetId: "windows-terminal" });
		expect(input.launch).toHaveBeenCalledWith("C\\bin\\wt.exe", ["-d", "/worktrees/ao-1"], "/worktrees/ao-1");
	});

	it("rechecks terminal installation before launch and never launches a removed target", async () => {
		let installed = true;
		const input = deps({ isDirectory: (value) => installed && value === "/Applications/Ghostty.app" });
		const handoff = createEditorHandoff(input);
		expect((await handoff.getState("ao-1")).targets.some((target) => target.id === "ghostty")).toBe(true);
		installed = false;
		await expect(handoff.open({ sessionId: "ao-1", targetId: "ghostty" })).rejects.toThrow("not available");
		expect(input.launch).not.toHaveBeenCalled();
	});

	it.each(["Warp", "Future Terminal"])("discovers %s from OS capabilities without adding its name to the registry", async (name) => {
		const appPath = `/Volumes/Tools/${name}.app`;
		const app = { bundleId: `org.example.${name.replaceAll(" ", "-")}`, name, appPath };
		const discoverTerminalApps = vi.fn().mockResolvedValue([app]);
		const workspace = "/work trees/it's $safe; $(touch nope)";
		const input = deps({ discoverTerminalApps, isDirectory: (value) => value === appPath,
			resolveWorkspace: vi.fn().mockResolvedValue(workspace), readIcon: vi.fn().mockResolvedValue("data:image/png;base64,dGVzdA==") });
		const handoff = createEditorHandoff(input);
		const state = await handoff.getState("ao-1", { refreshTerminals: true });
		const target = state.targets.find((target) => target.name === name)!;
		expect(target).toMatchObject({ kind: "terminal", iconDataUrl: "data:image/png;base64,dGVzdA==" });
		expect(target.id).toMatch(/^terminal-app:[a-f0-9]{64}$/);
		expect(JSON.stringify(state)).not.toContain(appPath);
		await handoff.open({ sessionId: "ao-1", targetId: target.id });
		expect(input.launch).toHaveBeenCalledWith("/usr/bin/open", ["-a", appPath, workspace], workspace);
		expect(input.writePreference).not.toHaveBeenCalled();
		discoverTerminalApps.mockResolvedValue([]);
		await handoff.getState("ao-1", { refreshTerminals: true });
		await expect(handoff.open({ sessionId: "ao-1", targetId: target.id })).rejects.toThrow("not available");
		expect(input.launch).toHaveBeenCalledTimes(1);
	});

	it("prefers extracted bundle icons over Electron's generic file icon", async () => {
		const iconDataUrl = "data:image/png;base64,YWN0dWFs";
		const readIcon = vi.fn().mockResolvedValue("data:image/png;base64,cGxhY2Vob2xkZXI=");
		const input = deps({ readIcon, isDirectory: () => true, discoverTerminalApps: vi.fn().mockResolvedValue([
			{ bundleId: "dev.warp.Warp-Stable", name: "Warp", appPath: "/Applications/Warp.app", iconDataUrl },
		]) });
		const { targets } = await createEditorHandoff(input).getState("ao-1", { refreshTerminals: true });
		expect(targets.find((target) => target.name === "Warp")).toMatchObject({ iconDataUrl });
		expect(readIcon).not.toHaveBeenCalledWith("/Applications/Warp.app");
	});

	it("discovers new installations on menu refresh and deduplicates existing built-in targets", async () => {
		const discoverTerminalApps = vi.fn().mockResolvedValue([]);
		const handoff = createEditorHandoff(deps({ discoverTerminalApps, isDirectory: () => true }));
		expect((await handoff.getState("ao-1", { refreshTerminals: true })).targets.some((target) => target.name === "Warp")).toBe(false);
		discoverTerminalApps.mockResolvedValue([
			{ bundleId: "com.apple.Terminal", name: "Terminal", appPath: "/System/Applications/Utilities/Terminal.app" },
			{ bundleId: "com.mitchellh.ghostty", name: "Ghostty", appPath: "/Applications/Ghostty.app" },
			{ bundleId: "dev.warp.Warp-Stable", name: "Warp", appPath: "/Applications/Warp.app" },
		]);
		const { targets } = await handoff.getState("ao-1", { refreshTerminals: true });
		for (const name of ["Terminal", "Ghostty", "Warp"]) expect(targets.filter((target) => target.name === name)).toHaveLength(1);
	});

	it("resolves known terminal adapters in nonstandard install locations", async () => {
		const appPath = "/Volumes/External Apps/WezTerm.app";
		const input = deps({ isDirectory: (value) => value === appPath, discoverTerminalApps: vi.fn().mockResolvedValue([
			{ bundleId: "com.github.wez.wezterm", name: "WezTerm", appPath },
		]) });
		const handoff = createEditorHandoff(input);
		await handoff.getState("ao-1", { refreshTerminals: true });
		await handoff.open({ sessionId: "ao-1", targetId: "wezterm" });
		expect(input.launch).toHaveBeenCalledWith("/usr/bin/open", ["-n", "-a", appPath, "--args", "start", "--cwd", "/worktrees/ao-1"], "/worktrees/ao-1");
	});

	it("preserves safe fallbacks when OS discovery fails and rejects unregistered dynamic IDs", async () => {
		const handoff = createEditorHandoff(deps({ discoverTerminalApps: vi.fn().mockRejectedValue(new Error("Timed out")) }));
		expect((await handoff.getState("ao-1", { refreshTerminals: true })).targets.some((target) => target.id === "terminal")).toBe(true);
		await expect(handoff.open({ sessionId: "ao-1", targetId: `terminal-app:${"a".repeat(64)}` })).rejects.toThrow("not available");
		await expect(handoff.open({ sessionId: "ao-1", targetId: "terminal-app:/tmp/untrusted" as never })).rejects.toThrow("not supported");
	});

	it("never runs macOS discovery on Linux or Windows", async () => {
		const discoverTerminalApps = vi.fn();
		for (const platform of ["linux", "win32"] as const) await createEditorHandoff(deps({ platform, discoverTerminalApps })).getState("ao-1", { refreshTerminals: true });
		expect(discoverTerminalApps).not.toHaveBeenCalled();
	});

	it("caches discovery across sessions and polling, refreshing only for an explicit menu request", async () => {
		const app = { bundleId: "org.example.shell", name: "Shell", appPath: "/Applications/Shell.app" };
		const discoverTerminalApps = vi.fn().mockResolvedValue([app]);
		const handoff = createEditorHandoff(deps({ discoverTerminalApps, isDirectory: () => true }));
		await handoff.getState("ao-1");
		expect(discoverTerminalApps).not.toHaveBeenCalled();
		await handoff.getState("ao-1", { refreshTerminals: true });
		for (let i = 0; i < 10; i++) {
			expect((await handoff.getState(`ao-${i}`)).targets.some((target) => target.name === "Shell")).toBe(true);
		}
		expect(discoverTerminalApps).toHaveBeenCalledTimes(1);
		await handoff.getState("ao-2", { refreshTerminals: true });
		expect(discoverTerminalApps).toHaveBeenCalledTimes(2);
	});

	it("warms discovery once at startup so a plain read already lists discovered apps", async () => {
		const app = { bundleId: "org.example.shell", name: "Shell", appPath: "/Applications/Shell.app" };
		const discoverTerminalApps = vi.fn().mockResolvedValue([app]);
		const handoff = createEditorHandoff(deps({ discoverTerminalApps, isDirectory: () => true }));
		await Promise.all([handoff.warmTerminals(), handoff.warmTerminals()]);
		expect(discoverTerminalApps).toHaveBeenCalledTimes(1);
		expect((await handoff.getState("ao-1")).targets.some((target) => target.name === "Shell")).toBe(true);
		expect(discoverTerminalApps).toHaveBeenCalledTimes(1);
	});

	it("never blocks editor/Finder launches or readiness checks on an in-flight terminal refresh", async () => {
		let finish!: (apps: []) => void;
		const discoverTerminalApps = vi.fn(() => new Promise<[]>((resolve) => { finish = resolve; }));
		const input = deps({ discoverTerminalApps });
		const handoff = createEditorHandoff(input);
		await handoff.open({ sessionId: "ao-1" });
		await handoff.open({ sessionId: "ao-1", targetId: "file-manager" });
		expect(discoverTerminalApps).not.toHaveBeenCalled();
		const refresh = handoff.getState("ao-1", { refreshTerminals: true });
		const secondRefresh = handoff.getState("ao-2", { refreshTerminals: true });
		await handoff.open({ sessionId: "ao-1", targetId: "cursor" });
		await handoff.open({ sessionId: "ao-1", targetId: "file-manager" });
		await handoff.open({ sessionId: "ao-1", targetId: "terminal" });
		expect((await handoff.getState("ao-3")).workspaceAvailable).toBe(true);
		expect(input.launch).toHaveBeenCalledTimes(3);
		expect(input.openDirectory).toHaveBeenCalledTimes(2);
		expect(discoverTerminalApps).toHaveBeenCalledTimes(1);
		finish([]);
		await Promise.all([refresh, secondRefresh]);
	});

	it("keeps the previous discovery snapshot after a failed refresh but never launches a removed cached app", async () => {
		let installed = true;
		const app = { bundleId: "org.example.shell", name: "Shell", appPath: "/Applications/Shell.app" };
		const discoverTerminalApps = vi.fn().mockResolvedValue([app]);
		const input = deps({ discoverTerminalApps, isDirectory: (value) => installed && value === app.appPath });
		const handoff = createEditorHandoff(input);
		const state = await handoff.getState("ao-1", { refreshTerminals: true });
		const target = state.targets.find((target) => target.name === "Shell")!;
		discoverTerminalApps.mockRejectedValue(new Error("Timed out"));
		expect((await handoff.getState("ao-1", { refreshTerminals: true })).targets).toContainEqual(target);
		await handoff.open({ sessionId: "ao-1", targetId: target.id });
		expect(discoverTerminalApps).toHaveBeenCalledTimes(2);
		installed = false;
		await expect(handoff.open({ sessionId: "ao-1", targetId: target.id })).rejects.toThrow("not available");
		expect(input.launch).toHaveBeenCalledTimes(1);
	});

	it("copies the resolved workspace verbatim without launching an app or changing preferences", async () => {
		const copyText = vi.fn();
		const input = deps({ copyText });
		await createEditorHandoff(input).copyWorkspacePath("ao-1");
		expect(copyText).toHaveBeenCalledWith("/worktrees/ao-1");
		expect(input.launch).not.toHaveBeenCalled();
		expect(input.writePreference).not.toHaveBeenCalled();
	});

	it("does not copy a stale workspace when resolution fails", async () => {
		const copyText = vi.fn();
		const input = deps({ copyText, resolveWorkspace: vi.fn().mockRejectedValue(new Error("Workspace removed")) });
		await expect(createEditorHandoff(input).copyWorkspacePath("ao-1")).rejects.toThrow("Workspace removed");
		expect(copyText).not.toHaveBeenCalled();
	});

	it("returns native Finder and terminal icons without exposing installation paths and caches icon reads", async () => {
		const iconDataUrl = "data:image/png;base64,dGVzdA==";
		const readIcon = vi.fn().mockResolvedValue(iconDataUrl);
		const handoff = createEditorHandoff(deps({ readIcon, isDirectory: (value) => value === "/Applications/Ghostty.app" }));
		const state = await handoff.getState("ao-1");
		expect(readIcon).toHaveBeenCalledWith("/System/Library/CoreServices/Finder.app");
		expect(readIcon).toHaveBeenCalledWith("/System/Applications/Utilities/Terminal.app");
		expect(readIcon).toHaveBeenCalledWith("/Applications/Ghostty.app");
		for (const id of ["file-manager", "terminal", "ghostty"]) {
			expect(state.targets.find((target) => target.id === id)).toMatchObject({ iconDataUrl });
		}
		expect(JSON.stringify(state)).not.toContain(".app");
		await handoff.getState("ao-2");
		expect(readIcon).toHaveBeenCalledTimes(4);
	});

	it("reads File Explorer's icon from explorer.exe on Windows and none for xdg-open on Linux", async () => {
		const iconDataUrl = "data:image/png;base64,dGVzdA==";
		const winIcon = vi.fn().mockResolvedValue(iconDataUrl);
		const winState = await createEditorHandoff(winDeps({ readIcon: winIcon, env: { SystemRoot: "D:\\Win" } })).getState("ao-1");
		expect(winIcon).toHaveBeenCalledWith("D:\\Win\\explorer.exe");
		expect(winState.targets.find((target) => target.id === "file-manager")).toMatchObject({ name: "File Explorer", iconDataUrl });
		expect(JSON.stringify(winState)).not.toContain("explorer.exe");

		const linuxIcon = vi.fn().mockResolvedValue(iconDataUrl);
		const linuxState = await createEditorHandoff(deps({ platform: "linux", readIcon: linuxIcon })).getState("ao-1");
		expect(linuxState.targets.find((target) => target.id === "file-manager")).not.toHaveProperty("iconDataUrl");
	});

	it.each([
		["cursor", "Cursor"], ["vscode", "Visual Studio Code"], ["zed", "Zed"], ["antigravity", "Antigravity IDE"],
	])("derives %s branding from its discovered app without an editor icon mapping", async (id, appName) => {
		const iconDataUrl = "data:image/png;base64,dGVzdA==";
		const readIcon = vi.fn().mockResolvedValue(iconDataUrl);
		const input = deps({ readIcon, isDirectory: (value) => value === `/Applications/${appName}.app` });
		const state = await createEditorHandoff(input).getState("ao-1");
		expect(readIcon).toHaveBeenCalledWith(`/Applications/${appName}.app`);
		expect(state.targets.find((target) => target.id === id)).toMatchObject({ iconDataUrl });
		expect(JSON.stringify(state)).not.toContain(".app");
	});

	it("uses the actual app bundle when a CLI symlink points to a relocated editor", async () => {
		const readIcon = vi.fn().mockResolvedValue("data:image/png;base64,dGVzdA==");
		const input = deps({ readIcon, realPath: vi.fn(async (value) => value === "/bin/code" ? "/opt/Custom Editor.app/Contents/Resources/app/bin/code" : value) });
		await createEditorHandoff(input).getState("ao-1");
		expect(readIcon).toHaveBeenCalledWith("/opt/Custom Editor.app");
		expect(readIcon).not.toHaveBeenCalledWith("/bin/code");
	});

	it("gets native executable icons on platforms without app bundles", async () => {
		const readIcon = vi.fn().mockResolvedValue("data:image/png;base64,dGVzdA==");
		const state = await createEditorHandoff(deps({ platform: "linux", isDirectory: () => false, readIcon })).getState("ao-1");
		expect(readIcon).toHaveBeenCalledWith("/bin/code");
		expect(state.targets.find((target) => target.id === "vscode")).toHaveProperty("iconDataUrl");
	});

	it("keeps targets usable when native icon lookup fails and retries the lookup", async () => {
		const readIcon = vi.fn().mockRejectedValue(new Error("No icon"));
		const handoff = createEditorHandoff(deps({ readIcon }));
		const state = await handoff.getState("ao-1");
		expect(state.workspaceAvailable).toBe(true);
		expect(state.targets.every((target) => !target.iconDataUrl)).toBe(true);
		readIcon.mockResolvedValue("data:image/png;base64,dGVzdA==");
		expect((await handoff.getState("ao-1")).targets.find((target) => target.id === "terminal")).toHaveProperty("iconDataUrl");
	});

	it.each(["data:image/png;base64,", "https://example.test/icon.png"])("omits an empty or non-native icon: %s", async (icon) => {
		const handoff = createEditorHandoff(deps({ readIcon: vi.fn().mockResolvedValue(icon) }));
		expect((await handoff.getState("ao-1")).targets.every((target) => !target.iconDataUrl)).toBe(true);
	});

	it("opens Neovim in macOS Terminal with shell-safe workspace quoting", async () => {
		const workspacePath = "/work trees/it's & safe";
		const input = deps({
			resolveWorkspace: vi.fn().mockResolvedValue(workspacePath),
			isExecutable: (candidatePath) => candidatePath === "/bin/nvim",
			isDirectory: () => false,
		});
		const handoff = createEditorHandoff(input);

		const state = await handoff.getState("ao-1");
		expect(state.targets.map(({ id }) => id)).toContain("neovim");
		await handoff.open({ sessionId: "ao-1", targetId: "neovim" });

		expect(input.launch).toHaveBeenCalledWith(
			"/usr/bin/osascript",
			["-e", `tell application "Terminal"\nactivate\ndo script "exec '/bin/nvim' '/work trees/it'\\\\''s & safe'"\nend tell`],
			workspacePath,
		);
	});

	it.each([
		["x-terminal-emulator", ["-e"]],
		["gnome-terminal", ["--"]],
		["konsole", ["-e"]],
		["xfce4-terminal", ["--execute"]],
		["kitty", []],
		["alacritty", ["-e"]],
	] as const)("opens Neovim through the Linux %s launcher", async (terminalCommand, argsBeforeCommand) => {
		const workspacePath = "/work trees/ao-1";
		const input = deps({
			platform: "linux",
			env: { PATH: "/bin" },
			resolveWorkspace: vi.fn().mockResolvedValue(workspacePath),
			isExecutable: (candidatePath) => ["/bin/nvim", `/bin/${terminalCommand}`].includes(candidatePath),
			isDirectory: () => false,
		});
		const handoff = createEditorHandoff(input);

		await handoff.open({ sessionId: "ao-1", targetId: "neovim" });

		expect(input.launch).toHaveBeenCalledWith(
			`/bin/${terminalCommand}`,
			[...argsBeforeCommand, "/bin/nvim", workspacePath],
			workspacePath,
		);
	});

	it("opens Neovim through Command Prompt on Windows without expanding workspace percent sequences", async () => {
		const workspacePath = "C:\\work trees\\%TEMP% & fix";
		const input = deps({
			platform: "win32",
			env: {
				PATH: "C:\\bin",
				PATHEXT: ".EXE",
				ComSpec: "C:\\Windows\\System32\\cmd.exe",
			},
			homeDir: "C:\\Users\\tester",
			resolveWorkspace: vi.fn().mockResolvedValue(workspacePath),
			isExecutable: (candidatePath) => candidatePath === "C:\\bin\\nvim.exe",
			isDirectory: () => false,
		});
		const handoff = createEditorHandoff(input);

		await handoff.open({ sessionId: "ao-1", targetId: "neovim" });

		expect(input.launch).toHaveBeenCalledWith(
			"C:\\Windows\\System32\\cmd.exe",
			["/d", "/s", "/v:off", "/c", `"start "" "C:\\bin\\nvim.exe" ".""`],
			workspacePath,
		);
	});

	it("opens Command Prompt on Windows in its own console without passing the workspace path to cmd.exe", async () => {
		const workspacePath = "C:\\work trees\\%TEMP% & fix";
		const input = winDeps({ resolveWorkspace: vi.fn().mockResolvedValue(workspacePath), isExecutable: () => false });
		const handoff = createEditorHandoff(input);

		expect((await handoff.getState("ao-1")).targets).toContainEqual({ id: "terminal", name: "Command Prompt", kind: "terminal" });
		await handoff.open({ sessionId: "ao-1", targetId: "terminal" });

		expect(input.launch).toHaveBeenCalledWith(
			"C:\\Windows\\System32\\cmd.exe",
			["/d", "/s", "/v:off", "/c", `"start "" "C:\\Windows\\System32\\cmd.exe""`],
			workspacePath,
		);
	});

	it("falls back to cmd.exe for the Windows Command Prompt when ComSpec is unset", async () => {
		const input = winDeps({ env: { PATH: "C:\\bin" }, isExecutable: () => false });
		await createEditorHandoff(input).open({ sessionId: "ao-1", targetId: "terminal" });
		expect(input.launch).toHaveBeenCalledWith("cmd.exe", ["/d", "/s", "/v:off", "/c", `"start "" "cmd.exe""`], "/worktrees/ao-1");
	});

	it("reports a missing workspace without hiding the available targets", async () => {
		const missing = Object.assign(new Error("Session workspace is not available."), {
			code: "SESSION_WORKSPACE_NOT_FOUND",
		});
		const handoff = createEditorHandoff(deps({
			resolveWorkspace: vi.fn().mockRejectedValue(missing),
		}));
		const state = await handoff.getState("ao-1");
		expect(state.workspaceAvailable).toBe(false);
		expect(state.unavailableReason).toBe("Session workspace is not available.");
		expect(state.unavailableCode).toBe("SESSION_WORKSPACE_NOT_FOUND");
		expect(state.targets).toHaveLength(4);
	});

	it("opens only the workspace root and persists a chosen editor", async () => {
		const input = deps();
		const handoff = createEditorHandoff(input);
		await expect(handoff.open({ sessionId: "ao-1", targetId: "vscode" })).resolves.toMatchObject({
			id: "vscode",
			kind: "editor",
		});
		expect(input.launch).toHaveBeenCalledWith("/bin/code", ["/worktrees/ao-1"], "/worktrees/ao-1");
		expect(input.writePreference).toHaveBeenCalledWith("vscode");
	});

	it("opens Finder without changing the editor preference", async () => {
		const input = deps();
		const handoff = createEditorHandoff(input);
		await handoff.open({ sessionId: "ao-1", targetId: "file-manager" });
		expect(input.openDirectory).toHaveBeenCalledWith("/worktrees/ao-1");
		expect(input.writePreference).not.toHaveBeenCalled();
	});

	it("opens the artifact directory in Finder and Terminal without the workspace", async () => {
		const input = deps();
		const handoff = createEditorHandoff(input);
		await expect(handoff.openArtifacts({ sessionId: "ao-1", targetId: "file-manager" })).resolves.toMatchObject({ kind: "file_manager" });
		await expect(handoff.openArtifacts({ sessionId: "ao-1", targetId: "terminal" })).resolves.toMatchObject({ kind: "terminal" });
		expect(input.openDirectory).toHaveBeenCalledWith("/ao/data/artifacts/ao-1");
		expect(input.launch).toHaveBeenCalledWith("/usr/bin/open", ["-a", "Terminal", "/ao/data/artifacts/ao-1"], "/ao/data/artifacts/ao-1");
		expect(input.resolveWorkspace).not.toHaveBeenCalled();
		expect(input.writePreference).not.toHaveBeenCalled();
	});

	it("reveals one artifact in Finder and opens Terminal in its folder", async () => {
		const input = deps();
		const handoff = createEditorHandoff(input);
		await handoff.openArtifacts({ sessionId: "ao-1", targetId: "file-manager", path: "plans/notes.md" });
		await handoff.openArtifacts({ sessionId: "ao-1", targetId: "terminal", path: "plans/notes.md" });
		expect(input.revealPath).toHaveBeenCalledWith("/ao/data/artifacts/ao-1/plans/notes.md");
		expect(input.openDirectory).not.toHaveBeenCalled();
		expect(input.launch).toHaveBeenCalledWith("/usr/bin/open", ["-a", "Terminal", "/ao/data/artifacts/ao-1/plans"], "/ao/data/artifacts/ao-1/plans");
	});

	it.each(["../ao-2/secret.md", "/etc/passwd", "plans/../../x.md", ""])("refuses an artifact path outside the artifact directory: %j", async (artifactPath) => {
		const input = deps();
		const handoff = createEditorHandoff(input);
		await expect(handoff.openArtifacts({ sessionId: "ao-1", targetId: "file-manager", path: artifactPath })).rejects.toThrow(
			"That artifact is not valid.",
		);
		expect(input.revealPath).not.toHaveBeenCalled();
	});

	it("opens a browser-renderable artifact in the default browser", async () => {
		const openInBrowser = vi.fn(async () => undefined);
		const handoff = createEditorHandoff(deps({ openInBrowser }));
		await handoff.openArtifactInBrowser({ sessionId: "ao-1", path: "plans/report.html" });
		expect(openInBrowser).toHaveBeenCalledWith("/ao/data/artifacts/ao-1/plans/report.html");
	});

	it.each(["clip.mov", "spinner.apng", "talk.opus", "diagram.SVG"])("opens %j, a format the viewer previews, in the browser", async (artifactPath) => {
		const openInBrowser = vi.fn(async () => undefined);
		const handoff = createEditorHandoff(deps({ openInBrowser }));
		await handoff.openArtifactInBrowser({ sessionId: "ao-1", path: artifactPath });
		expect(openInBrowser).toHaveBeenCalledWith(`/ao/data/artifacts/ao-1/${artifactPath}`);
	});

	it.each([
		["../ao-2/page.html", "That artifact is not valid."],
		["/etc/page.html", "That artifact is not valid."],
		["plans/notes.md", "This file does not open in a browser."],
		["tool.command", "This file does not open in a browser."],
	])("refuses to open %j in the browser", async (artifactPath, message) => {
		const openInBrowser = vi.fn(async () => undefined);
		const handoff = createEditorHandoff(deps({ openInBrowser }));
		await expect(handoff.openArtifactInBrowser({ sessionId: "ao-1", path: artifactPath })).rejects.toThrow(message);
		expect(openInBrowser).not.toHaveBeenCalled();
	});

	it("refuses a page that is a symlink to a file a browser does not render", async () => {
		const openInBrowser = vi.fn(async () => undefined);
		const handoff = createEditorHandoff(deps({
			openInBrowser,
			realPath: vi.fn(async (candidatePath: string) => candidatePath.replace("page.html", "run.sh")),
		}));
		await expect(handoff.openArtifactInBrowser({ sessionId: "ao-1", path: "page.html" })).rejects.toThrow("This file does not open in a browser.");
		expect(openInBrowser).not.toHaveBeenCalled();
	});

	it("refuses an artifact whose symlinks resolve outside the artifact directory", async () => {
		const input = deps({
			realPath: vi.fn(async (candidatePath: string) => candidatePath.replace("/ao/data/artifacts/ao-1/plans", "/elsewhere")),
		});
		const handoff = createEditorHandoff(input);
		await expect(handoff.openArtifacts({ sessionId: "ao-1", targetId: "terminal", path: "plans/notes.md" })).rejects.toThrow(
			"That artifact is not valid.",
		);
		expect(input.launch).not.toHaveBeenCalled();
	});

	it("says when the artifact is gone", async () => {
		const input = deps({
			realPath: vi.fn(async (candidatePath: string) => {
				if (candidatePath.endsWith("notes.md")) throw new Error("ENOENT");
				return candidatePath;
			}),
		});
		const handoff = createEditorHandoff(input);
		await expect(handoff.openArtifacts({ sessionId: "ao-1", targetId: "file-manager", path: "notes.md" })).rejects.toThrow(
			"That artifact no longer exists.",
		);
	});

	it("refuses to open artifacts in an editor", async () => {
		const input = deps();
		const handoff = createEditorHandoff(input);
		await expect(handoff.openArtifacts({ sessionId: "ao-1", targetId: "vscode" as never })).rejects.toThrow(
			"That open target is not supported.",
		);
		expect(input.resolveArtifactDir).not.toHaveBeenCalled();
	});

	it("lists installed editors with the stored preference outside any session", async () => {
		const input = deps({ readPreference: vi.fn().mockResolvedValue("zed") });
		const handoff = createEditorHandoff(input);
		await expect(handoff.getEditors()).resolves.toEqual({
			editors: [
				{ id: "cursor", name: "Cursor", kind: "editor" },
				{ id: "vscode", name: "VS Code", kind: "editor" },
			],
			preferredEditorId: "zed",
		});
		expect(input.resolveWorkspace).not.toHaveBeenCalled();
	});

	it("stores an installed editor as the preference without launching it", async () => {
		const input = deps();
		const handoff = createEditorHandoff(input);
		await expect(handoff.setPreferredEditor("vscode")).resolves.toBe("vscode");
		expect(input.writePreference).toHaveBeenCalledWith("vscode");
		expect(input.launch).not.toHaveBeenCalled();
	});

	it("refuses unknown or uninstalled editors as the preference", async () => {
		const input = deps();
		const handoff = createEditorHandoff(input);
		await expect(handoff.setPreferredEditor("file-manager")).rejects.toThrow("That editor is not supported.");
		await expect(handoff.setPreferredEditor("zed")).rejects.toThrow("That editor is not installed. Choose another option.");
		expect(input.writePreference).not.toHaveBeenCalled();
	});

	it("does not silently replace a missing preferred editor", async () => {
		const handoff = createEditorHandoff(deps({
			isExecutable: () => false,
			isDirectory: () => false,
		}));
		await expect(handoff.open({ sessionId: "ao-1" })).rejects.toThrow(
			"That editor is not installed. Choose another option.",
		);
	});

	it("turns a launcher failure into a visible path-free error", async () => {
		const input = deps({ launch: vi.fn().mockRejectedValue(new Error("/private/path failed")) });
		const handoff = createEditorHandoff(input);
		await expect(handoff.open({ sessionId: "ao-1", targetId: "vscode" })).rejects.toThrow(
			"Could not open VS Code. Check that it is installed and try again.",
		);
	});

	it.each(["Antigravity IDE", "Antigravity"])(
		"finds Antigravity IDE on macOS via %s.app bundle and launches with open -a",
		async (bundleName) => {
			const input = deps({
				platform: "darwin",
				isExecutable: () => false,
				isDirectory: (candidatePath) => candidatePath === `/Applications/${bundleName}.app`,
			});
			const handoff = createEditorHandoff(input);
			const state = await handoff.getState("ao-1");
			const antigravity = state.targets.find(({ id }) => id === "antigravity");
			expect(antigravity).toEqual({ id: "antigravity", name: "Antigravity IDE", kind: "editor" });

			await handoff.open({ sessionId: "ao-1", targetId: "antigravity" });
			expect(input.launch).toHaveBeenCalledWith(
				"/usr/bin/open",
				["-a", bundleName, "/worktrees/ao-1"],
				"/worktrees/ao-1",
			);
		},
	);

	it.each(["antigravity-ide", "antigravity"])(
		"finds Antigravity IDE on Linux via %s on PATH",
		async (command) => {
			const input = deps({
				platform: "linux",
				env: { PATH: "/usr/bin" },
				isExecutable: (candidatePath) => candidatePath === `/usr/bin/${command}`,
				isDirectory: () => false,
			});
			const handoff = createEditorHandoff(input);
			const state = await handoff.getState("ao-1");
			const antigravity = state.targets.find(({ id }) => id === "antigravity");
			expect(antigravity).toEqual({ id: "antigravity", name: "Antigravity IDE", kind: "editor" });

			await handoff.open({ sessionId: "ao-1", targetId: "antigravity" });
			expect(input.launch).toHaveBeenCalledWith(
				`/usr/bin/${command}`,
				["/worktrees/ao-1"],
				"/worktrees/ao-1",
			);
		},
	);
});

describe("editor handoff (win32 fallback discovery)", () => {
	// Cursor's Windows per-user install keeps its .cmd shim under
	// resources\app\bin (the VS Code fork layout), not a top-level bin dir.
	const cursorBin = path.win32.join("C:", "Users", "tester", "AppData", "Local", "Programs", "Cursor", "resources", "app", "bin", "cursor.cmd");
	const vscodeSystemBin = path.win32.join("C:", "Program Files", "Microsoft VS Code", "bin", "code.cmd");
	const vscodeAgentExec = path.win32.join("C:", "Program Files", "Microsoft VS Code", "bin", "code.exe");

	it("finds an editor that is present only in the per-user LOCALAPPDATA install dir", async () => {
		const handoff = createEditorHandoff(winDeps({ isExecutable: installedExecutables(cursorBin) }));
		const state = await handoff.getState("ao-1");
		const cursor = state.targets.find(({ id }) => id === "cursor");
		expect(cursor).toBeDefined();
	});

	it("finds Antigravity IDE when present in LOCALAPPDATA install dir", async () => {
		const antigravityBin = path.win32.join("C:", "Users", "tester", "AppData", "Local", "Programs", "Antigravity IDE", "bin", "antigravity-ide.cmd");
		const handoff = createEditorHandoff(winDeps({ isExecutable: installedExecutables(antigravityBin) }));
		const state = await handoff.getState("ao-1");
		const antigravity = state.targets.find(({ id }) => id === "antigravity");
		expect(antigravity).toEqual({ id: "antigravity", name: "Antigravity IDE", kind: "editor" });
	});

	it("prefers a Windows-native .cmd shim over a bare extension-less sh script on PATH", async () => {
		// VS Code/Cursor ship a bare `code` sh script and a `code.cmd` batch
		// side by side; spawn must use the .cmd so cmd.exe can run it.
		const dir = path.win32.join("C", "bin");
		const shScript = path.win32.join(dir, "code");
		const cmdShim = path.win32.join(dir, "code.cmd");
		const input = winDeps({ isExecutable: installedExecutables(shScript, cmdShim) });
		const handoff = createEditorHandoff(input);
		await handoff.open({ sessionId: "ao-1", targetId: "vscode" });
		expect(input.launch).toHaveBeenCalledWith(cmdShim, ["/worktrees/ao-1"], "/worktrees/ao-1");
	});

	it("finds an editor installed only in a system Program Files dir", async () => {
		const handoff = createEditorHandoff(winDeps({ isExecutable: installedExecutables(vscodeSystemBin) }));
		const state = await handoff.getState("ao-1");
		const vscode = state.targets.find(({ id }) => id === "vscode");
		expect(vscode).toBeDefined();
	});

	it("prefers a PATH install over the fallback install dirs", async () => {
		const pathCode = path.win32.join("C", "bin", "code.cmd");
		const input = winDeps({ isExecutable: installedExecutables(pathCode, vscodeAgentExec) });
		const handoff = createEditorHandoff(input);
		await handoff.open({ sessionId: "ao-1", targetId: "vscode" });
		expect(input.launch).toHaveBeenCalledWith(pathCode, ["/worktrees/ao-1"], "/worktrees/ao-1");
	});

	it("resolves a .cmd shim from an install dir via PATHEXT", async () => {
		const handoff = createEditorHandoff(winDeps({ isExecutable: installedExecutables(vscodeSystemBin) }));
		const state = await handoff.getState("ao-1");
		expect(state.targets.some(({ id }) => id === "vscode")).toBe(true);
	});

	it("safely ignores nonexistent fallback roots (unset env vars) instead of throwing", async () => {
		const input = winDeps({
			env: {
				PATH: path.win32.join("C", "bin"),
				PATHEXT: ".COM;.EXE;.BAT;.CMD",
			},
			isExecutable: () => false,
		});
		const handoff = createEditorHandoff(input);
		const state = await handoff.getState("ao-1");
		expect(state.targets).toEqual([
			{ id: "file-manager", name: "File Explorer", kind: "file_manager" },
			{ id: "terminal", name: "Command Prompt", kind: "terminal" },
		]);
	});

	it("leaves editors unavailable on win32 when neither PATH nor install dirs match", async () => {
		const handoff = createEditorHandoff(winDeps({ isExecutable: () => false }));
		const state = await handoff.getState("ao-1");
		expect(state.targets.some(({ id }) => id === "vscode")).toBe(false);
		expect(state.targets.some(({ id }) => id === "cursor")).toBe(false);
	});

	it("does not scan install dirs on non-win32 platforms", async () => {
		const macHandoff = createEditorHandoff(deps({ isExecutable: () => false, isDirectory: () => false }));
		const state = await macHandoff.getState("ao-1");
		expect(state.targets.some(({ id }) => id === "vscode")).toBe(false);
	});

	it("still resolves an editor on linux via its extra search dirs (not the win32 fallback)", async () => {
		const code = path.posix.join("/usr/local/bin", "code");
		const input = deps({
			platform: "linux",
			env: { PATH: "/bin" },
			isExecutable: (candidatePath) => candidatePath === code,
			isDirectory: () => false,
		});
		const state = await createEditorHandoff(input).getState("ao-1");
		expect(state.targets.some(({ id }) => id === "vscode")).toBe(true);
	});

	it("re-resolves editors installed after handoff creation instead of freezing at startup", async () => {
		const installed = new Set<string>();
		const input = winDeps({
			isExecutable: (candidatePath) => installed.has(candidatePath),
			isDirectory: () => false,
		});
		const handoff = createEditorHandoff(input);
		expect((await handoff.getState("ao-1")).targets.some(({ id }) => id === "cursor")).toBe(false);

		installed.add(cursorBin);
		expect((await handoff.getState("ao-1")).targets.some(({ id }) => id === "cursor")).toBe(true);
	});

	it("indexes Windows PATH and fallback dirs once per scan, preserving exact/shim precedence, skipping ambiguous collisions, and falling back on EACCES", async () => {
		const antigravityDir = path.win32.join("C:", "Users", "tester", "AppData", "Local", "Programs", "Antigravity IDE", "bin");
		const dirMap: Record<string, string[] | null | undefined> = {
			"C:\\shim-dir": ["cursor.cmd", "Code.cmd", "code.CmD"],
			"C:\\case-dir": ["code", "code.CmD", "cursor.CMD", "unrelated.txt"],
			"C:\\CASE-DIR": ["fleet.cmd"],
			"C:\\exact-dir": ["zed.CMD", "zed.cmd", "windsurf.EXE", "windsurf.cmd"],
			"C:\\": ["subl.cmd"],
			"C:\\restricted": undefined,
			[antigravityDir]: ["antigravity.cmd"],
		};
		const readDir = vi.fn((dirPath: string): string[] | null | undefined =>
			Object.prototype.hasOwnProperty.call(dirMap, dirPath) ? dirMap[dirPath] : null,
		);
		const isExecutable = vi.fn(installedExecutables(
			"C:\\shim-dir\\cursor.cmd", "C:\\shim-dir\\Code.cmd", "C:\\shim-dir\\code.CmD",
			"C:\\case-dir\\code", "C:\\case-dir\\code.CmD", "C:\\case-dir\\cursor.CMD",
			"C:\\CASE-DIR\\fleet.cmd",
			"C:\\exact-dir\\zed.CMD", "C:\\exact-dir\\zed.cmd", "C:\\exact-dir\\windsurf.EXE", "C:\\exact-dir\\windsurf.cmd",
			"C:\\subl.cmd",
			"C:\\restricted\\wt.exe",
			path.win32.join(antigravityDir, "antigravity.cmd"),
		));
		const env: NodeJS.ProcessEnv = {
			PATH: "C:\\missing;C:\\shim-dir;C:\\case-dir;c:/case-dir/;C:\\case-dir\\;C:\\CASE-DIR;C:\\foo\\\\bar;C:\\foo\\bar\\;C:\\exact-dir;C:;C:\\\\;\\;\\\\;\\\\server\\share;//server/share/;\\\\?\\C:\\;\\\\?\\C:;C:\\restricted",
			LOCALAPPDATA: path.win32.join("C:", "Users", "tester", "AppData", "Local"),
			PATHEXT: ".COM;.EXE;.BAT;.CMD",
			ComSpec: "C:\\Windows\\System32\\cmd.exe",
		};
		const input = winDeps({
			env,
			readDir,
			isExecutable,
			readFileHead: (value) => value === "C:\\shim-dir\\cursor.cmd" ? "Error: No Cursor IDE installation found." : undefined,
		});
		const handoff = createEditorHandoff(input);
		expect((await handoff.getState("ao-1")).targets.map(({ id }) => id)).toEqual([
			"cursor", "vscode", "windsurf", "zed", "sublime", "fleet", "antigravity", "file-manager", "terminal", "windows-terminal",
		]);
		const scanned = readDir.mock.calls.map(([dir]) => dir);
		for (const uniqueDir of ["C:\\missing", "C:\\case-dir", "C:\\CASE-DIR", "C:\\foo\\\\bar", "C:\\", "\\", "\\\\", "\\\\server\\share", "\\\\?\\C:\\", "\\\\?\\C:", "C:\\restricted", antigravityDir]) {
			expect(scanned.filter((dir) => dir === uniqueDir)).toHaveLength(1);
		}
		for (const skippedDir of ["C:", "C:\\\\", "c:/case-dir/", "C:\\case-dir\\", "//server/share/"]) {
			expect(scanned).not.toContain(skippedDir);
		}
		expect(scanned.filter((dir) => dir.toLowerCase().startsWith("c:\\foo"))).toHaveLength(1);
		expect(isExecutable.mock.calls.some(([p]) => p.startsWith("C:\\missing") || p.endsWith("unrelated.txt"))).toBe(false);

		await handoff.open({ sessionId: "ao-1", targetId: "cursor" });
		expect(input.launch).toHaveBeenLastCalledWith("C:\\case-dir\\cursor.CMD", ["/worktrees/ao-1"], "/worktrees/ao-1");
		await handoff.open({ sessionId: "ao-1", targetId: "vscode" });
		expect(input.launch).toHaveBeenLastCalledWith("C:\\case-dir\\code.CmD", ["/worktrees/ao-1"], "/worktrees/ao-1");
		await handoff.open({ sessionId: "ao-1", targetId: "windsurf" });
		expect(input.launch).toHaveBeenLastCalledWith("C:\\exact-dir\\windsurf.EXE", ["/worktrees/ao-1"], "/worktrees/ao-1");
		await handoff.open({ sessionId: "ao-1", targetId: "zed" });
		expect(input.launch).toHaveBeenLastCalledWith("C:\\exact-dir\\zed.cmd", ["/worktrees/ao-1"], "/worktrees/ao-1");
		await handoff.open({ sessionId: "ao-1", targetId: "sublime" });
		expect(input.launch).toHaveBeenLastCalledWith("C:\\subl.cmd", ["/worktrees/ao-1"], "/worktrees/ao-1");
		await handoff.open({ sessionId: "ao-1", targetId: "fleet" });
		expect(input.launch).toHaveBeenLastCalledWith("C:\\CASE-DIR\\fleet.cmd", ["/worktrees/ao-1"], "/worktrees/ao-1");
		await handoff.open({ sessionId: "ao-1", targetId: "windows-terminal" });
		expect(input.launch).toHaveBeenLastCalledWith("C:\\restricted\\wt.exe", ["-d", "/worktrees/ao-1"], "/worktrees/ao-1");

		readDir.mockClear();
		expect((await handoff.getEditors()).editors.map(({ id }) => id)).toEqual(["cursor", "vscode", "windsurf", "zed", "sublime", "fleet", "antigravity"]);
		expect(readDir.mock.calls.filter(([dir]) => dir === "C:\\case-dir")).toHaveLength(1);
		expect(readDir.mock.calls.filter(([dir]) => dir === antigravityDir)).toHaveLength(1);
	});

	it.runIf(process.platform === "win32")("uses defaultReadDir and defaultIsExecutable against real Windows PATH entries", async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "ao-win-path-index-"));
		try {
			const missingDir = path.join(root, "missing");
			const fileEntry = path.join(root, "not-a-dir");
			const subdirDir = path.join(root, "subdir-trap");
			const realBinDir = path.join(root, "real-bin");
			await writeFile(fileEntry, "plain file");
			await mkdir(path.join(subdirDir, "code.cmd"), { recursive: true });
			await mkdir(realBinDir, { recursive: true });
			const realCode = path.join(realBinDir, "code.cmd");
			await writeFile(realCode, "@echo off\r\n");
			const input = winDeps({
				env: {
					PATH: [missingDir, fileEntry, subdirDir, realBinDir].join(";"),
					PATHEXT: ".COM;.EXE;.BAT;.CMD",
					ComSpec: "C:\\Windows\\System32\\cmd.exe",
				},
				isExecutable: undefined,
				isDirectory: undefined,
			});
			const handoff = createEditorHandoff(input);
			expect((await handoff.getState("ao-1")).targets.map(({ id }) => id)).toEqual(["vscode", "file-manager", "terminal"]);
			await handoff.open({ sessionId: "ao-1", targetId: "vscode" });
			expect(input.launch).toHaveBeenCalledWith(realCode, ["/worktrees/ao-1"], "/worktrees/ao-1");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("shared terminal command", () => {
	it("preserves terminal launcher argv on Linux and Windows", async () => {
		const { terminalCommand } = await import("./terminal-command");
		expect(terminalCommand(["/bin/nvim", "/work tree"], "linux", { PATH: "/bin" }, (p) => p === "/bin/gnome-terminal"))
			.toEqual({ command: "/bin/gnome-terminal", args: ["--", "/bin/nvim", "/work tree"] });
		expect(terminalCommand(["C:\\a&b\\nvim.exe", "."], "win32", {}, () => false))
			.toEqual({ command: "cmd.exe", args: ["/d", "/s", "/v:off", "/c", '"start "" "C:\\a&b\\nvim.exe" ".""'] });
	});
});

describe("chat path actions", () => {
	it.skipIf(process.platform === "win32")("checks existing symlink parents before copying missing relative paths", async () => {
		const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "ao-missing-path-")));
		const workspace = path.join(root, "workspace");
		try {
			await mkdir(path.join(workspace, "nested", "deeper"), { recursive: true });
			await mkdir(path.join(root, "outside", "dir"), { recursive: true });
			await symlink(path.join(workspace, "nested", "deeper"), path.join(workspace, "deep-link"));
			await symlink(path.join(root, "outside", "dir"), path.join(workspace, "outside-link"));
			const copyText = vi.fn();
			const input = deps({ resolveWorkspace: async () => workspace, realPath: realpath, copyText });
			const handoff = createEditorHandoff(input);
			for (const reference of ["deep-link/../../missing.ts", "deep-link/../../missing-dir/nested/file.ts"]) {
				await handoff.pathAction({ sessionId: "ao-1", path: reference, action: "copy" });
				expect(input.copyText).toHaveBeenLastCalledWith(`${workspace}/${reference}`);
			}
			// Creating the leaf must not change whether the same reference is accepted.
			await writeFile(path.join(workspace, "missing.ts"), "now present");
			await handoff.pathAction({ sessionId: "ao-1", path: "deep-link/../../missing.ts", action: "copy" });
			expect(input.copyText).toHaveBeenLastCalledWith(`${workspace}/deep-link/../../missing.ts`);
			const alias = path.join(root, "workspace-alias");
			await symlink(workspace, alias);
			await createEditorHandoff(deps({ resolveWorkspace: async () => alias, realPath: realpath, copyText })).pathAction({
				sessionId: "ao-1", path: "deep-link/../../another-missing.ts", action: "copy",
			});
			expect(copyText).toHaveBeenLastCalledWith(`${alias}/deep-link/../../another-missing.ts`);
			copyText.mockClear();
			for (const reference of ["outside-link/../missing.ts", "outside-link/../missing-dir/file.ts"]) {
				await expect(handoff.pathAction({ sessionId: "ao-1", path: reference, action: "copy" })).rejects.toThrow("outside");
			}
			expect(input.copyText).not.toHaveBeenCalled();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["EACCES", "ELOOP", "ENOTDIR"])("does not treat %s as a missing copy target", async (code) => {
		const input = deps({ copyText: vi.fn(), realPath: vi.fn(async (value) => {
			if (value === "/worktrees/ao-1") return value;
			throw Object.assign(new Error("cannot resolve"), { code });
		}) });
		await expect(createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: "link/file.ts", action: "copy" })).rejects.toThrow("could not be resolved");
		expect(input.copyText).not.toHaveBeenCalled();
	});

	it("resolves existing Windows parents before checking missing copy paths", async () => {
		const workspace = "C:\\worktrees\\ao-1";
		const reference = "deep-link/../../new-dir/file.ts";
		const input = winDeps({ resolveWorkspace: async () => workspace, copyText: vi.fn(), realPath: vi.fn(async (value) => {
			if (value === workspace || value === `${workspace}\\deep-link\\..\\..`) return workspace;
			throw Object.assign(new Error("missing"), { code: "ENOENT" });
		}) });
		await createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: reference, action: "copy" });
		expect(input.copyText).toHaveBeenCalledExactlyOnceWith(`${workspace}\\deep-link\\..\\..\\new-dir\\file.ts`);
	});

	it.skipIf(process.platform === "win32")("resolves symlinks before parent components for absolute and relative native paths", async () => {
		const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "ao-path-actions-")));
		const workspace = path.join(root, "workspace");
		const outside = path.join(root, "outside");
		try {
			await mkdir(workspace);
			await mkdir(path.join(outside, "dir"), { recursive: true });
			await writeFile(path.join(workspace, "file.ts"), "workspace");
			await writeFile(path.join(outside, "file.ts"), "outside");
			await symlink(path.join(outside, "dir"), path.join(workspace, "link"));
			await mkdir(path.join(workspace, "nested", "deeper"), { recursive: true });
			await symlink(path.join(workspace, "nested", "deeper"), path.join(workspace, "deep-link"));
			for (const action of ["reveal", "open"] as const) {
				for (const reference of [`${workspace}/link/../file.ts`, "~/link/../file.ts"]) {
					const input = deps({ homeDir: workspace, resolveWorkspace: async () => workspace, realPath: realpath });
					await createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: reference, action, editorId: "vscode" });
					if (action === "reveal") expect(input.revealPath).toHaveBeenCalledExactlyOnceWith(path.join(outside, "file.ts"));
					else expect(input.launch).toHaveBeenCalledExactlyOnceWith("/bin/code", ["--new-window", path.join(outside, "file.ts")], outside);
				}
				const input = deps({ resolveWorkspace: async () => workspace, realPath: realpath });
				await expect(createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: "link/../file.ts", action, editorId: "vscode" })).rejects.toThrow("outside");
				expect(input.revealPath).not.toHaveBeenCalled();
				expect(input.launch).not.toHaveBeenCalled();
				// Lexically this escapes, but following the link first stays inside.
				const inside = deps({ resolveWorkspace: async () => workspace, realPath: realpath });
				await createEditorHandoff(inside).pathAction({ sessionId: "ao-1", path: "deep-link/../../file.ts", action, editorId: "vscode" });
				if (action === "reveal") expect(inside.revealPath).toHaveBeenCalledExactlyOnceWith(path.join(workspace, "file.ts"));
				else expect(inside.launch).toHaveBeenCalledExactlyOnceWith("/bin/code", ["--new-window", path.join(workspace, "file.ts")], workspace);
			}
			const input = deps({ homeDir: workspace, resolveWorkspace: async () => workspace, realPath: realpath, copyText: vi.fn() });
			const handoff = createEditorHandoff(input);
			await expect(handoff.pathAction({ sessionId: "ao-1", path: "link/../file.ts", action: "copy" })).rejects.toThrow("outside");
			expect(input.copyText).not.toHaveBeenCalled();
			await handoff.pathAction({ sessionId: "ao-1", path: "~/link/../file.ts", action: "copy" });
			expect(input.copyText).toHaveBeenLastCalledWith(`${workspace}/link/../file.ts`);
			await handoff.pathAction({ sessionId: "ao-1", path: "deep-link/../../file.ts", action: "copy" });
			expect(input.copyText).toHaveBeenLastCalledWith(`${workspace}/deep-link/../../file.ts`);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		["src/link/../file.ts", "C:\\worktrees\\ao-1\\src\\link\\..\\file.ts"],
		["D:/src/link/../file.ts", "D:\\src\\link\\..\\file.ts"],
		["/src/link/../file.ts", "C:\\src\\link\\..\\file.ts"],
	])("preserves Windows components and root semantics when copying %s", async (reference, expected) => {
		const input = winDeps({ resolveWorkspace: async () => "C:\\worktrees\\ao-1", copyText: vi.fn() });
		await createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: reference, action: "copy" });
		expect(input.copyText).toHaveBeenCalledExactlyOnceWith(expected);
	});

	it("copies an absolute workspace path without requiring the file to exist", async () => {
		const input = deps({ copyText: vi.fn(), realPath: vi.fn(async (value) => {
			if (value === "/worktrees/ao-1") return value;
			throw Object.assign(new Error("missing"), { code: "ENOENT" });
		}) });
		await createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: "src/new file.ts", action: "copy" });
		expect(input.copyText).toHaveBeenCalledExactlyOnceWith("/worktrees/ao-1/src/new file.ts");
		expect(input.realPath).toHaveBeenCalledWith("/worktrees/ao-1/src/new file.ts");
	});

	it.each(["/other-project/src/a.ts", "~/notes/a.ts"])("reveals the actual absolute path %s without matching its tail", async (reference) => {
		const input = deps();
		await createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: reference, action: "reveal" });
		expect(input.revealPath).toHaveBeenCalledExactlyOnceWith(reference.replace("~", "/Users/tester"));
		expect(input.launch).not.toHaveBeenCalled();
	});

	it.each(["cursor", "vscode"] as const)("opens one file in %s, keeping spaces and shell syntax as path data", async (editorId) => {
		const input = deps();
		const target = "/worktrees/ao-1/src/it's $(touch nope).ts";
		await createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: target, action: "open", editorId });
		expect(input.launch).toHaveBeenCalledExactlyOnceWith(
			editorId === "cursor" ? "/usr/bin/open" : "/bin/code",
			editorId === "cursor" ? ["-n", "-a", "Cursor", "--args", "--new-window", target] : ["--new-window", target],
			"/worktrees/ao-1/src",
		);
		expect(input.writePreference).not.toHaveBeenCalled();
	});

	it("opens a folder in an editor with the folder as its working directory", async () => {
		const target = "/worktrees/ao-1/src";
		const input = deps({ isDirectory: (value) => value === target });
		await createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: "src", action: "open", editorId: "vscode" });
		expect(input.launch).toHaveBeenCalledWith("/bin/code", ["--new-window", target], target);
	});

	it.each(["javascript:alert(1)", "https://example.com/a.ts", "C:/remote/a.ts", "//server/share", "\\\\server\\share", "../outside.ts", "bad\0path"])("rejects invalid or escaping relative references: %s", async (reference) => {
		const input = deps();
		await expect(createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: reference, action: "reveal" })).rejects.toThrow();
		expect(input.revealPath).not.toHaveBeenCalled();
		expect(input.launch).not.toHaveBeenCalled();
	});

	it("rejects relative symlinks escaping the workspace", async () => {
		const input = deps({ realPath: vi.fn(async (value) => value.endsWith("link.ts") ? "/outside/secret.ts" : value) });
		await expect(createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: "link.ts", action: "reveal" })).rejects.toThrow("outside");
		expect(input.revealPath).not.toHaveBeenCalled();
	});

	it("reports missing paths and missing editors without launching anything", async () => {
		const input = deps({ realPath: vi.fn().mockRejectedValue(new Error("ENOENT")) });
		await expect(createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: "missing.ts", action: "reveal" })).rejects.toThrow("no longer exists");
		await expect(createEditorHandoff(deps()).pathAction({ sessionId: "ao-1", path: "src/a.ts", action: "open", editorId: "zed" })).rejects.toThrow("not installed");
		expect(input.launch).not.toHaveBeenCalled();
	});

	it("does not launch if the local session cannot resolve", async () => {
		const input = deps({ resolveWorkspace: vi.fn().mockRejectedValue(new Error("Session unavailable")) });
		await expect(createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: "/tmp/a.ts", action: "reveal" })).rejects.toThrow("Session unavailable");
		expect(input.revealPath).not.toHaveBeenCalled();
	});

	it("opens a Windows file rather than its parent in Neovim", async () => {
		const input = winDeps({
			env: { PATH: "C:\\bin", PATHEXT: ".EXE", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
			resolveWorkspace: vi.fn().mockResolvedValue("C:\\worktrees\\ao-1"),
			isExecutable: installedExecutables("C:\\bin\\nvim.exe"),
		});
		await createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: "src/a b.ts", action: "open", editorId: "neovim" });
		expect(input.launch).toHaveBeenCalledWith("C:\\Windows\\System32\\cmd.exe", ["/d", "/s", "/v:off", "/c", '"start "" "C:\\bin\\nvim.exe" "C:\\worktrees\\ao-1\\src\\a b.ts""'], "C:\\worktrees\\ao-1\\src");
		await expect(createEditorHandoff(input).pathAction({ sessionId: "ao-1", path: "src/%TEMP%.ts", action: "open", editorId: "neovim" })).rejects.toThrow("safely");
		expect(input.launch).toHaveBeenCalledTimes(1);
	});
});
