import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError, type CloudCpClient } from "../lib/cloud-cp";
import { CLOUD_SESSION_ACTIVE_WINDOW_MS, noteCloudSessionInput, resetCloudSessionUseForTests } from "../lib/cloud-session-use";
import { resetCloudWorkerStartingForTests } from "../lib/cloud-worker-starting";
import { cloudWorkspaceReviewSummaryQueryOptions, SESSION_PAUSED_CODE, useCloudWorkspaceReviewPolling } from "./useCloudWorkspaceReview";

const review = { workspaceVersion: "v1", files: [], truncated: false, sections: { unstaged: [], staged: [], untracked: [], committed: [] }, commits: [], summary: { files: 0, additions: 0, deletions: 0 } };
const paused = () => new CloudCpError("The session is paused.", { status: 409, code: SESSION_PAUSED_CODE });

function SummaryProbe({ client }: { client: CloudCpClient }) {
	const inUse = useCloudWorkspaceReviewPolling({ baseUrl: "https://cloud.test", orgId: "org-1", sessionId: "session-1" });
	useQuery(cloudWorkspaceReviewSummaryQueryOptions({ client, baseUrl: "https://cloud.test", orgId: "org-1", sessionId: "session-1", visible: true, inUse }));
	return null;
}

function renderProbe(client: CloudCpClient) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
	return render(createElement(SummaryProbe, { client }), { wrapper });
}

async function flush(ms = 0) {
	await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

describe("the Cloud review summary's polling", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		resetCloudSessionUseForTests();
		resetCloudWorkerStartingForTests();
		vi.spyOn(document, "hasFocus").mockReturnValue(true);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("polls only while the person is using the session, and reads again at once when they come back", async () => {
		const getWorkspaceReview = vi.fn().mockResolvedValue(review);
		noteCloudSessionInput("session-1");
		renderProbe({ getWorkspaceReview } as unknown as CloudCpClient);
		await flush();
		expect(getWorkspaceReview).toHaveBeenCalledTimes(1);
		await flush(5_000);
		expect(getWorkspaceReview).toHaveBeenCalledTimes(2);

		// Nobody at it for the idle threshold: the view keeps what it read and asks nothing more.
		await flush(CLOUD_SESSION_ACTIVE_WINDOW_MS);
		const whileUsed = getWorkspaceReview.mock.calls.length;
		await flush(10 * 60_000);
		expect(getWorkspaceReview).toHaveBeenCalledTimes(whileUsed);

		// Input brings it back: read at once, then polled again.
		await act(async () => { noteCloudSessionInput("session-1"); });
		await flush();
		expect(getWorkspaceReview).toHaveBeenCalledTimes(whileUsed + 1);
		await flush(5_000);
		expect(getWorkspaceReview).toHaveBeenCalledTimes(whileUsed + 2);
	});

	it("does not poll a window that is not focused", async () => {
		const getWorkspaceReview = vi.fn().mockResolvedValue(review);
		noteCloudSessionInput("session-1");
		renderProbe({ getWorkspaceReview } as unknown as CloudCpClient);
		await flush();
		expect(getWorkspaceReview).toHaveBeenCalledTimes(1);
		vi.mocked(document.hasFocus).mockReturnValue(false);
		await act(async () => { window.dispatchEvent(new Event("blur")); });
		await flush(60_000);
		expect(getWorkspaceReview).toHaveBeenCalledTimes(1);
	});

	it("stops polling once the control plane says the session is paused, until it is read again", async () => {
		const getWorkspaceReview = vi.fn().mockResolvedValueOnce(review).mockRejectedValueOnce(paused()).mockResolvedValue(review);
		noteCloudSessionInput("session-1");
		renderProbe({ getWorkspaceReview } as unknown as CloudCpClient);
		await flush();
		await flush(5_000);
		expect(getWorkspaceReview).toHaveBeenCalledTimes(2);
		// Paused: no more reads while the person keeps using the window.
		await flush(60_000);
		expect(getWorkspaceReview).toHaveBeenCalledTimes(2);
	});

	it("reads the summary on a timer only while visible, in use and not paused", () => {
		const options = (inUse: boolean | undefined, visible?: boolean) =>
			cloudWorkspaceReviewSummaryQueryOptions({ client: {} as CloudCpClient, baseUrl: "b", orgId: "o", sessionId: "s", inUse, visible }).refetchInterval;
		expect(options(true)({ state: { error: null } })).toBe(5_000);
		expect(options(undefined)({ state: { error: null } })).toBe(5_000);
		expect(options(false)({ state: { error: null } })).toBe(false);
		expect(options(true, false)({ state: { error: null } })).toBe(false);
		expect(options(true)({ state: { error: paused() } })).toBe(false);
	});
});
