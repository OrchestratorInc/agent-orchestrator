import { createHmac } from "node:crypto";
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import type { QuitRisk } from "../shared/quit-risk";
import type { RunFileInfo } from "../shared/daemon-discovery";
import type { DaemonStatus } from "../shared/daemon-status";

type DesktopDaemon = {
	keepAlive: boolean;
	appRunId: string;
	status: DaemonStatus;
	readRunInfo(): Promise<RunFileInfo | null>;
};

async function ownedPort(options: DesktopDaemon): Promise<number | null> {
	if (options.keepAlive || options.status.state !== "ready" || !options.status.port) return null;
	const info = await options.readRunInfo();
	if (!info || info.port !== options.status.port) {
		throw new Error("Daemon ownership changed before desktop quit");
	}
	if (info.owner !== "app") return null;
	if (!info.appRunId || info.appRunId !== options.appRunId) {
		throw new Error("Daemon app ownership changed before desktop quit");
	}
	return info.port;
}

export type QuitCheck = QuitRisk & { workIds: string[] | null };

export async function readQuitRisk(options: DesktopDaemon & { ownerKey: string }, request: typeof fetch): Promise<QuitCheck> {
	const port = await ownedPort(options);
	if (!port) return { sessions: [], incomplete: false, workIds: null };
	const response = await request(`http://127.0.0.1:${port}/shutdown`, {
		headers: { "X-AO-Quit-Check": createHmac("sha256", options.ownerKey).update(`ao-desktop-quit/inventory/${options.appRunId}`).digest("hex") },
		redirect: "error",
		signal: AbortSignal.timeout(1500),
	});
	if (!response.ok) throw new AoError("QUIT_CHECK_FAILED", `HTTP ${response.status}`);
	const check = await response.json() as QuitCheck;
	const readable = check.incomplete ? check.workIds === null : Array.isArray(check.workIds);
	if (!readable || !Array.isArray(check.sessions) || typeof check.incomplete !== "boolean") {
		throw new AoError("QUIT_CHECK_INVALID", "Missing desktop quit check");
	}
	return check;
}

export async function requestDesktopShutdown(options: DesktopDaemon & {
	preserveAgents(): boolean;
	requestShutdown(port: number, body: { stopAgents: boolean; appRunId: string }): Promise<{ ok: boolean; status: number }>;
}): Promise<boolean> {
	const port = await ownedPort(options);
	if (!port) return false;
	const response = await options.requestShutdown(port, {
		stopAgents: !options.preserveAgents(),
		appRunId: options.appRunId,
	});
	if (!response.ok) throw new Error(`Agent shutdown returned HTTP ${response.status}`);
	return true;
}
