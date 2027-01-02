import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { NewTaskLink } from "../../shared/deep-links";
import { workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { aoBridge } from "../lib/bridge";
import { newChatDraftScope, prepareChatComposerDelivery, readChatSessionDraft, writeChatAttachments, writeChatComposerText } from "../lib/chat-drafts";
import { useUiStore } from "../stores/ui-store";
import { STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { NewTaskLinkHost } from "./NewTaskLinkHost";

const scope = newChatDraftScope();
const draft = () => readChatSessionDraft(scope).composer;
let queued: NewTaskLink | null;
let arrive: () => void;

function renderHost() {
	const queryClient = new QueryClient();
	queryClient.setQueryData(workspaceQueryKey, [{ id: "web-app" }, { id: "cloud-app", kind: "cloud" }]);
	render(<QueryClientProvider client={queryClient}><NewTaskLinkHost /></QueryClientProvider>);
}

const openLink = (link: NewTaskLink) => act(async () => {
	queued = link;
	arrive();
});

beforeEach(() => {
	window.localStorage.clear();
	queued = null;
	useUiStore.setState({ newTaskLinks: {}, newTaskRequest: null, settingsModal: null, newChatSending: false });
	vi.spyOn(aoBridge.app, "takePendingNewTaskLink").mockImplementation(async () => {
		const link = queued;
		queued = null;
		return link;
	});
	vi.spyOn(aoBridge.app, "onNewTaskLink").mockImplementation((listener) => {
		arrive = listener;
		return () => {
			arrive = () => undefined;
		};
	});
});

it("fills an empty box from a link queued before it mounted, on the project it names", async () => {
	queued = { prompt: "Set it up", projectId: "web-app" };
	renderHost();
	await waitFor(() => expect(draft().text).toBe("Set it up"));
	expect(useUiStore.getState().newTaskRequest).toMatchObject({ projectId: "web-app" });
	expect(screen.queryByRole("dialog")).toBeNull();
});

it.each(["missing", "cloud-app"])("starts from no project when the link names %s", async (projectId) => {
	renderHost();
	await openLink({ prompt: "Set it up", projectId });
	expect(useUiStore.getState().newTaskRequest).toMatchObject({ projectId: STANDALONE_WORKSPACE_ID });
});

it("keeps a draft unless the person replaces it, and then drops its files too", async () => {
	writeChatComposerText(scope, "Mine");
	writeChatAttachments(scope, [{ id: "1", path: ".ao/attachments/private.txt", name: "private.txt", mimeType: "text/plain", bytes: 1 }]);
	renderHost();
	await openLink({ prompt: "Theirs" });
	expect(draft().text).toBe("Mine");
	await openLink({ prompt: "A third one" });
	expect(screen.getByText("Theirs")).toBeVisible();
	await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
	expect(draft()).toMatchObject({ text: "Mine", attachments: [{ id: "1" }] });
	expect(await screen.findByText("A third one")).toBeVisible();
	await userEvent.click(screen.getByRole("button", { name: "Replace draft" }));
	expect(draft()).toMatchObject({ text: "A third one", attachments: [] });
});

it("leaves the draft alone when the link's warning cannot be saved", async () => {
	writeChatComposerText(scope, "Mine");
	renderHost();
	await openLink({ prompt: "Theirs" });
	const setItem = window.localStorage.setItem.bind(window.localStorage);
	const full = vi.spyOn(window.localStorage, "setItem").mockImplementation((key, value) => {
		if (key === "ao.newTask.link.v1") throw new DOMException("full", "QuotaExceededError");
		setItem(key, value);
	});
	await userEvent.click(screen.getByRole("button", { name: "Replace draft" }));
	expect(full).toHaveBeenCalledWith("ao.newTask.link.v1", expect.anything());
	full.mockRestore();
	expect(draft().text).toBe("Mine");
	expect(useUiStore.getState()).toMatchObject({ newTaskLinks: {}, newTaskRequest: null });
});

it("asks before it closes Settings", async () => {
	useUiStore.setState({ settingsModal: { scope: "global" } });
	renderHost();
	await openLink({ prompt: "Theirs" });
	expect(draft().text).toBe("");
	await userEvent.click(screen.getByRole("button", { name: "Open task" }));
	expect(useUiStore.getState().settingsModal).toBeNull();
	expect(draft().text).toBe("Theirs");
});

it("leaves a task that is being sent alone", async () => {
	prepareChatComposerDelivery(scope, { kind: "send", clientMessageId: "cid-1", requestText: "Mine", composerText: "Mine", attachments: [] });
	renderHost();
	await openLink({ prompt: "Theirs" });
	expect(screen.queryByRole("dialog")).toBeNull();
	expect(draft().text).not.toBe("Theirs");
	expect(useUiStore.getState().newTaskRequest).toBeNull();
});
