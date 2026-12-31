// Wires lending this computer's screen to the person's own Cloud sessions
// (ADR 0010) into the app: the device store, the lend socket, the cards, the
// menu-bar item and the Settings row's IPC. Kept out of main.ts so it can be
// tested without Electron.
import type { MessageBoxOptions } from "electron";
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import type { CloudLendView } from "../shared/cloud-lend";
import type { AppLocale } from "../shared/ui-locale";
import { startCloudLend, type GrantChoice, type LendSocket, type SessionRef } from "./cloud-lend";
import { createCloudLendDevice, type CloudLendDeviceDeps } from "./cloud-lend-device";
import { showCard } from "./cloud-lend-ui";

type IpcMainLike = {
	handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
};

export type CloudLendMainOptions = Omit<CloudLendDeviceDeps, "name"> & {
	ipcMain: IpcMainLike;
	/** Only the app's own shell windows may read or switch the row. */
	trustedSender(sender: unknown): boolean;
	controlPlane(): Promise<string | null>;
	computerName(): Promise<string>;
	connect(url: string, headers: Record<string, string>): LendSocket;
	computerUse(route: "tools" | "call", hostId: string, body: unknown, signal: AbortSignal): Promise<unknown>;
	showMessageBox(options: MessageBoxOptions): Promise<{ response: number }>;
	locale(): AppLocale;
	inUse(sessions: SessionRef[], stop: () => void): void;
	/** Tells every shell window the row's status changed. */
	changed(): void;
	log(message: string, error?: unknown): void;
};

export function installCloudLend(options: CloudLendMainOptions) {
	let name = "Computer";
	const device = createCloudLendDevice({ ...options, name: () => name });
	let lend: ReturnType<typeof startCloudLend> | undefined;
	let account: string | null | undefined;
	let state: CloudLendView["state"] = "off";
	let disposed = false;

	const start = () => {
		lend?.dispose();
		lend = startCloudLend({
			controlPlane: options.controlPlane,
			device: () => device.device(),
			name: () => name,
			rows: () => device.rows(),
			connect: options.connect,
			ask: (card, signal) => showCard(card, signal, options.locale(), options.showMessageBox) as Promise<GrantChoice>,
			confirm: (card, signal) => showCard(card, signal, options.locale(), options.showMessageBox) as Promise<boolean>,
			computerUse: options.computerUse,
			revoked: () => void device.forget()
				.catch((error: unknown) => options.log("[cloud-lend] could not save that this computer was removed", error))
				.then(() => {
					state = "off";
					options.changed();
				}),
			inUse: (sessions) => options.inUse(sessions, () => lend?.stopUse()),
			state: (next) => {
				state = next;
				options.changed();
			},
			log: options.log,
		});
	};

	const view = async (): Promise<CloudLendView> => {
		const status = await device.status();
		return { ...status, state: status.screen ? state : "off" };
	};

	/** Starts, or restarts after the signed-in account changed. */
	const refresh = async () => {
		const [current] = await Promise.all([options.account(), device.load()]);
		if (disposed) return;
		if (current !== account || !lend) {
			account = current;
			state = "off";
			start();
		} else {
			lend.update();
		}
		options.changed();
	};

	const trusted = (event: unknown) => {
		if (!options.trustedSender((event as { sender?: unknown })?.sender)) {
			throw new AoError("CLOUD_LEND_UNTRUSTED", "Only Orchestrator's own windows can change lending.");
		}
	};
	options.ipcMain.handle("cloudLend:status", (event) => {
		trusted(event);
		return view();
	});
	options.ipcMain.handle("cloudLend:setScreen", async (event, on) => {
		trusted(event);
		try {
			const saved = device.setScreen(on === true);
			// Off stops lending now, before it is saved and even if it can't be.
			if (on !== true) lend?.update();
			await saved;
		} catch (error) {
			const code = (error as { code?: string }).code ?? "CLOUD_LEND_FAILED";
			return { ...(await view()), error: { code, message: (error as Error).message } };
		}
		await refresh();
		return view();
	});

	const ready = options.computerName()
		.then((computer) => { name = computer || name; })
		.catch(() => undefined)
		.then(refresh)
		.catch((error: unknown) => options.log("[cloud-lend] could not start", error));

	return {
		ready,
		/** Sign-in changed: a new account never uses the old one's socket. */
		refresh: () => void refresh().catch((error: unknown) => options.log("[cloud-lend] refresh failed", error)),
		wake: () => lend?.wake(),
		dispose() {
			disposed = true;
			lend?.dispose();
			lend = undefined;
		},
	};
}
