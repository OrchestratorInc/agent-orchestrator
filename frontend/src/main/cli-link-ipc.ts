import { ipcMain } from "electron";
import { homedir } from "node:os";
import path from "node:path";
import { nodeCliLinkIo } from "./cli-link-fs";
import { CLI_LINK_DIRECTORY, addCliLinkToPath, inspectCliLink, linkCli, linkCliOnFirstLaunch, selectCliLinkDirectory, unlinkCli, type CliLinkFirstLaunch, type CliLinkRequest, type CliLinkResult } from "../shared/cli-link";
import { bundledDaemonBinaryName } from "../shared/daemon-launch";

export function registerCliLinkIpc(input: {
	isPackaged: () => boolean;
	resourcesPath: string;
	appImage: string | undefined;
	dataDir: string;
	appVersion: string;
	shellEnv: () => Record<string, string | undefined>;
	firstLaunch: CliLinkFirstLaunch;
}): (loginShellPath: string | undefined) => Promise<CliLinkResult | null> {
	const io = nodeCliLinkIo();
	const request = async (confirmReplacement = false, expectedTarget?: string | null): Promise<CliLinkRequest> => {
		const shellEnv = input.shellEnv();
		const shellPath = shellEnv.PATH;
		const appCliPath = path.join(input.resourcesPath, "daemon", bundledDaemonBinaryName(process.platform));
		return {
			platform: process.platform,
			isPackaged: input.isPackaged(),
			appImage: input.appImage,
			appCliPath,
			linkDirectory: await selectCliLinkDirectory(io, input.dataDir, shellPath, [
				path.join(homedir(), ".local", "bin"),
				CLI_LINK_DIRECTORY,
				...(process.platform === "darwin" ? ["/opt/homebrew/bin"] : []),
				path.join(homedir(), "bin"),
			], appCliPath),
			dataDir: input.dataDir,
			appVersion: input.appVersion,
			shellPath,
			home: homedir(),
			shellEnv,
			allowSystemLinkDir: true,
			confirmReplacement,
			expectedTarget,
		};
	};
	ipcMain.handle("cliLink:inspect", async () => inspectCliLink(io, await request()));
	ipcMain.handle("cliLink:link", async (_event, confirm: unknown, target: unknown) => linkCli(io, await request(confirm === true, typeof target === "string" || target === null ? target : undefined)));
	ipcMain.handle("cliLink:addToPath", async () => addCliLinkToPath(io, await request()));
	ipcMain.handle("cliLink:unlink", async (_event, confirm: unknown, target: unknown) => {
		const result = await unlinkCli(io, await request(confirm === true, typeof target === "string" || target === null ? target : undefined));
		if (result.ok) await input.firstLaunch.spend().catch(() => undefined);
		return result;
	});
	return async (loginShellPath) => loginShellPath && (await input.firstLaunch.pending())
		? linkCliOnFirstLaunch(io, { ...(await request()), shellPath: loginShellPath }, input.firstLaunch)
		: null;
}
