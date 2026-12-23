import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSummary } from "../types/workspace";
import { dismissNotificationToasts, notificationMarker, sessionProvider, showNotificationToast } from "./notification-toast";

describe("notification toasts", () => {
	beforeEach(() => useUiStore.setState({ developerMode: true, notificationsRevamp: true }));
	afterEach(() => {
		useUiStore.getState().clearGlobalToast();
		useUiStore.setState({ developerMode: false, notificationsRevamp: false });
	});

	it("shows nothing without the Notifications revamp", () => {
		useUiStore.setState({ notificationsRevamp: false });
		showNotificationToast({ id: "n0", type: "needs_input", title: "Needs input" }, undefined);
		useUiStore.setState({ developerMode: false, notificationsRevamp: true });
		showNotificationToast({ id: "n0", type: "needs_input", title: "Needs input" }, undefined);
		expect(useUiStore.getState().globalToasts).toEqual([]);
	});

	it("marks each kind of event the way the sidebar does", () => {
		expect(notificationMarker("needs_input")).toBe("input");
		expect(notificationMarker("agent_failed")).toBe("attention");
		expect(notificationMarker("review_changes_requested")).toBe("attention");
		expect(notificationMarker("ready_to_merge")).toBe("ready");
		expect(notificationMarker("pr_merged")).toBe("merged");
		expect(notificationMarker("pr_closed_unmerged")).toBe("closed");
		expect(notificationMarker("agent_completed")).toBe("done");
		expect(notificationMarker("turn_finished")).toBe("done");
		expect(notificationMarker("something_new")).toBe("info");
	});

	it("shows the daemon's title and body with the agent's tile, once per notification", () => {
		const open = vi.fn();
		showNotificationToast({ id: "n1", type: "agent_failed", title: "Agent failed", body: "Exit code 1", provider: "codex" }, open);
		showNotificationToast({ id: "n1", type: "agent_failed", title: "Agent failed", body: "Exit code 1", provider: "codex" }, open);

		const toasts = useUiStore.getState().globalToasts;
		expect(toasts).toHaveLength(1);
		expect(toasts[0]).toMatchObject({
			title: "Agent failed",
			body: "Exit code 1",
			tone: "error",
			dedupeKey: "notification:n1",
			art: { kind: "tile", marker: "attention", provider: "codex" },
		});
		toasts[0]?.onOpen?.();
		expect(open).toHaveBeenCalledOnce();
	});

	it("stays up until the person removes it: no timer", () => {
		showNotificationToast({ id: "n5", type: "pr_merged", title: "PR merged" }, undefined);
		expect(useUiStore.getState().globalToasts[0]?.durationMs).toBe(0);
	});

	it("takes notification popups down without reading them, leaving other toasts", () => {
		const read = vi.fn();
		showNotificationToast({ id: "n6", type: "needs_input", title: "Needs input" }, undefined, read);
		showNotificationToast({ id: "n7", type: "needs_input", title: "Needs input" }, undefined, read);
		useUiStore.getState().showGlobalToast("Copied", undefined, { dedupeKey: "copied" });

		dismissNotificationToasts(["notification:n6"]);
		expect(useUiStore.getState().globalToasts.map((toast) => toast.dedupeKey)).toEqual(["notification:n7", "copied"]);
		dismissNotificationToasts();
		expect(useUiStore.getState().globalToasts.map((toast) => toast.dedupeKey)).toEqual(["copied"]);
		expect(read).not.toHaveBeenCalled();
	});

	it("reads the notification when its toast is closed by hand", () => {
		const read = vi.fn();
		showNotificationToast({ id: "n4", type: "needs_input", title: "Needs input" }, undefined, read);
		useUiStore.getState().globalToasts[0]?.onDismiss?.();
		expect(read).toHaveBeenCalledOnce();
	});

	it("only announces a notification with nowhere to open", () => {
		showNotificationToast({ id: "n3", type: "agent_completed", title: "Done" }, undefined);
		expect(useUiStore.getState().globalToasts[0]?.onOpen).toBeUndefined();
	});

	it("names the remote host before the title, as the bell does", () => {
		showNotificationToast({ id: "n2", type: "pr_merged", title: "PR merged", hostLabel: "studio" }, () => undefined);
		expect(useUiStore.getState().globalToasts[0]).toMatchObject({ title: "studio: PR merged", body: undefined, tone: "success" });
	});

	it("finds a session's agent in the workspace list already loaded", () => {
		const queryClient = new QueryClient();
		queryClient.setQueryData(workspaceQueryKey, [{ sessions: [{ id: "s1", provider: "codex" }] }] as unknown as WorkspaceSummary[]);
		expect(sessionProvider(queryClient, "s1")).toBe("codex");
		expect(sessionProvider(queryClient, "missing")).toBeUndefined();
		expect(sessionProvider(queryClient, undefined)).toBeUndefined();
	});
});
