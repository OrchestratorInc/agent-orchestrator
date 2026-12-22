// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { ExpectedIpcError, captureMainError, installIpcGuard } from "./main-error-capture";

afterEach(() => { vi.restoreAllMocks(); });

it("records only a bounded category and reason", () => {
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	captureMainError({ category: "ipc", reason: "handler", error: new Error("cookie"), detail: "secret", callSite: "/private/work" });
	captureMainError({ category: "daemon", reason: "exited", error: new ExpectedIpcError("prompt") });
	expect(errors).toHaveBeenCalledExactlyOnceWith("Local application error", "ipc", "handler");
});

it("checks sender authority on every invocation and event", async () => {
	const handle = vi.fn();
	const on = vi.fn();
	const ipc = { handle, on } as unknown as IpcMain;
	const trusted = {} as IpcMainInvokeEvent;
	installIpcGuard(ipc, (_, event) => event === trusted);
	const run = vi.fn(() => "accepted");
	ipc.handle("session:launch", run);
	ipc.on("appState:firstRunLaunch", run);
	const invoke = handle.mock.calls[0]![1];
	const listen = on.mock.calls[0]![1];
	const untrusted = { returnValue: true };
	await expect(invoke(untrusted, "approve")).rejects.toThrow("Untrusted IPC sender");
	listen(untrusted, "approve");
	expect(untrusted.returnValue).toBe(false);
	expect(run).not.toHaveBeenCalled();
	await expect(invoke(trusted, "go")).resolves.toBe("accepted");
	listen(trusted, "go");
	expect(run).toHaveBeenCalledTimes(2);
});
