import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { app } from "electron";
import { bundledDaemonBinaryName } from "../shared/daemon-launch";
import { type DesktopCLIRequest, desktopCLIReply } from "./cloud-auth";
import type { ControlPlaneUrlResolver } from "./cloud-control-plane-url";

export function startDesktopCLIAuth(
	dataDir: string,
	authDir: string,
	controlPlaneUrl: ControlPlaneUrlResolver,
	windowsDevBinary?: string,
): () => void {
	// Only the app's own executable may read the private stdio channel.
	const name = bundledDaemonBinaryName(process.platform);
	const binary = app.isPackaged
		? path.join(process.resourcesPath, "daemon", name)
		: windowsDevBinary ?? path.join(app.getAppPath(), "daemon", name);
	const helper = spawn(binary, ["desktop-auth-bridge", dataDir], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
	const stop = () => helper.stdin.destroy();
	helper.on("error", stop);
	helper.stdin.on("error", stop);
	helper.stdout.on("error", stop);
	const requests = createInterface({ input: helper.stdout });
	requests.on("line", async (line) => {
		let timer: NodeJS.Timeout | undefined;
		try {
			const request = JSON.parse(line) as DesktopCLIRequest;
			const reply = await Promise.race([
				desktopCLIReply(authDir, controlPlaneUrl, request),
				new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 5000); }),
			]);
			helper.stdin.write(JSON.stringify(reply ?? {}) + "\n");
		} catch {
			helper.stdin.write("{}\n");
		} finally {
			clearTimeout(timer);
		}
	});
	return stop;
}
