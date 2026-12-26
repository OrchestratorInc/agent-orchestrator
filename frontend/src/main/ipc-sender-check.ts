import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent, WebContents } from "electron";
import { AoError } from "../../../packages/shared/telemetry/ao-error";

/** Sent by the Browser panel's and the privacy guide's preloads; their handlers check the sender themselves. */
const OTHER_PAGE_CHANNELS: ReadonlySet<string> = new Set([
	"browser:annotation:cancel",
	"browser:annotation:capture",
	"browser:annotation:discard",
	"browser:annotation:state",
	"browser:annotation:submit",
	"dictation:cancel",
	"dictation:start",
	"dictation:stop",
	"privacyGuide:startDrag",
]);

/**
 * Every ipcMain handler and listener registered after this answers only the
 * top frame of the app's own pages, except on OTHER_PAGE_CHANNELS.
 */
export function installIpcSenderCheck(
	ipcMain: Pick<IpcMain, "handle" | "on" | "off" | "addListener" | "removeListener">,
	isAppPage: (contents: WebContents) => boolean,
): void {
	const fromApp = (event: IpcMainEvent | IpcMainInvokeEvent) =>
		isAppPage(event.sender) && event.senderFrame === event.sender.mainFrame;

	const handle = ipcMain.handle.bind(ipcMain);
	ipcMain.handle = (channel, listener) =>
		handle(channel, OTHER_PAGE_CHANNELS.has(channel) ? listener : (event, ...args) => {
			if (!fromApp(event)) throw new AoError("IPC_UNTRUSTED_SENDER", "Untrusted request.");
			return listener(event, ...args);
		});

	type Listener = Parameters<IpcMain["on"]>[1];
	const checked = new WeakMap<Listener, Listener>();
	const on = ipcMain.on.bind(ipcMain);
	ipcMain.on = (channel, listener) => {
		if (OTHER_PAGE_CHANNELS.has(channel)) return on(channel, listener);
		const wrapped: Listener = checked.get(listener) ?? ((event, ...args) => {
			if (fromApp(event)) listener(event, ...args);
		});
		checked.set(listener, wrapped);
		return on(channel, wrapped);
	};
	const off = ipcMain.off.bind(ipcMain);
	ipcMain.off = (channel, listener) =>
		off(channel, OTHER_PAGE_CHANNELS.has(channel) ? listener : (checked.get(listener) ?? listener));
	ipcMain.addListener = ipcMain.on;
	ipcMain.removeListener = ipcMain.off;
}
