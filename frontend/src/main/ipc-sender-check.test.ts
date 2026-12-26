// @vitest-environment node
import { EventEmitter } from "node:events";
import type { IpcMain, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { installIpcSenderCheck } from "./ipc-sender-check";

type Sender = { mainFrame: object };

function setup() {
	const app: Sender = { mainFrame: {} };
	const panel: Sender = { mainFrame: {} };
	const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
	const listeners = new EventEmitter();
	const on = (channel: string, listener: (...args: unknown[]) => void) => listeners.on(channel, listener);
	const off = (channel: string, listener: (...args: unknown[]) => void) => listeners.off(channel, listener);
	const ipcMain = {
		handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => void handlers.set(channel, handler),
		on,
		addListener: on,
		off,
		removeListener: off,
	} as unknown as IpcMain;
	installIpcSenderCheck(ipcMain, (contents) => contents === (app as unknown as WebContents));
	return {
		app,
		panel,
		ipcMain,
		listeners,
		invoke: (channel: string, sender: Sender, senderFrame: object | null = sender.mainFrame) => handlers.get(channel)?.({ sender, senderFrame }, "input"),
		send: (channel: string, sender: Sender, senderFrame: object | null = sender.mainFrame) => listeners.emit(channel, { sender, senderFrame }, "input"),
	};
}

describe("installIpcSenderCheck", () => {
	it("answers a request only from the top frame of an app page", () => {
		const { app, panel, ipcMain, invoke } = setup();
		const handler = vi.fn(() => "answer");
		ipcMain.handle("clipboard:readText", handler);

		expect(invoke("clipboard:readText", app)).toBe("answer");
		expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sender: app }), "input");
		expect(() => invoke("clipboard:readText", panel)).toThrow("Untrusted request.");
		expect(() => invoke("clipboard:readText", app, {})).toThrow("Untrusted request.");
		expect(() => invoke("clipboard:readText", app, null)).toThrow("Untrusted request.");
		expect(handler).toHaveBeenCalledTimes(1);
	});

	it.each([["on", "off"], ["addListener", "removeListener"]] as const)("hears a message only from the top frame of an app page, from %s until %s", (add, remove) => {
		const { app, panel, ipcMain, listeners, send } = setup();
		const listener = vi.fn();
		ipcMain[add]("browser:setBounds", listener);

		send("browser:setBounds", panel);
		send("browser:setBounds", app, {});
		expect(listener).not.toHaveBeenCalled();
		send("browser:setBounds", app);
		expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sender: app }), "input");

		ipcMain[remove]("browser:setBounds", listener);
		expect(listeners.listenerCount("browser:setBounds")).toBe(0);
	});

	it("leaves the Browser panel's own channels to their handlers", () => {
		const { panel, ipcMain, listeners, invoke, send } = setup();
		const listener = vi.fn();
		ipcMain.handle("browser:annotation:submit", () => "submitted");
		ipcMain.on("browser:annotation:state", listener);

		expect(invoke("browser:annotation:submit", panel)).toBe("submitted");
		send("browser:annotation:state", panel);
		expect(listener).toHaveBeenCalledOnce();
		ipcMain.off("browser:annotation:state", listener);
		expect(listeners.listenerCount("browser:annotation:state")).toBe(0);
	});
});
