import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cloud = vi.hoisted(() => ({ enabled: true, status: "authenticated" as "authenticated" | "unauthenticated", repo: "https://github.com/acme/api" as string | undefined }));
vi.mock("../../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: cloud.enabled, localEnabled: true, client: "", loading: false }) }));
vi.mock("../../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: cloud.status }) }));
const get = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/api-client", async (importOriginal) => ({ ...(await importOriginal<object>()), apiClient: { GET: get } }));
const signIn = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../../lib/bridge", async (importOriginal) => {
	const actual = await importOriginal<{ aoBridge: Record<string, unknown> }>();
	return { aoBridge: { ...actual.aoBridge, cloud: { ...(actual.aoBridge.cloud as object), signIn } } };
});

import { ContinueInCloudButton } from "../ContinueInCloudButton";
import { resetCloudSuggestionsStore, useCloudSuggestionsStore } from "../../../lib/cloud-suggestions/store";
import { useUiStore } from "../../../stores/ui-store";
import { renderWithApp, workerSession } from "./helpers";

beforeEach(() => {
	resetCloudSuggestionsStore();
	cloud.enabled = true;
	cloud.status = "authenticated";
	cloud.repo = "https://github.com/acme/api";
	signIn.mockClear();
	get.mockImplementation(async () => ({ data: { status: "ok", project: { repo: cloud.repo } } }));
	useUiStore.setState({ moveSessionTarget: null });
});

describe("Continue in cloud", () => {
	it("opens the move for a running local worker on GitHub", async () => {
		const session = workerSession("w1");
		renderWithApp(<ContinueInCloudButton session={session} />, [session]);
		await userEvent.click(await screen.findByRole("button", { name: "Continue in cloud" }));
		expect(useUiStore.getState().moveSessionTarget?.id).toBe("w1");
	});

	it("signs in first when signed out, then the host continues into the move", async () => {
		cloud.status = "unauthenticated";
		const session = workerSession("w1");
		renderWithApp(<ContinueInCloudButton session={session} />, [session]);
		await userEvent.click(await screen.findByRole("button", { name: "Continue in cloud" }));
		expect(signIn).toHaveBeenCalledTimes(1);
		expect(useCloudSuggestionsStore.getState().signingIn).toMatchObject({ key: "header:w1", surface: "session_header", sessionIds: ["w1"] });
		expect(useUiStore.getState().moveSessionTarget).toBeNull();
		expect(screen.getByRole("button", { name: "Continue in cloud" })).toBeDisabled();
	});

	it.each([
		["the project has no GitHub remote", () => { cloud.repo = "https://gitlab.com/acme/api"; }, workerSession("w1")],
		["the project has no remote", () => { cloud.repo = undefined; }, workerSession("w1")],
		["Cloud is off", () => { cloud.enabled = false; }, workerSession("w1")],
		["the session is an orchestrator", () => undefined, workerSession("o1", { kind: "orchestrator" })],
		["the session is on a remote host", () => undefined, workerSession("w1", { hostId: "host-2" })],
		["the session already moved", () => undefined, workerSession("w1", { movedTo: { orgId: "o", sessionId: "c" } })],
		["the session ended", () => undefined, workerSession("w1", { isTerminated: true })],
	])("is hidden when %s", async (_case, arrange, session) => {
		arrange();
		renderWithApp(<ContinueInCloudButton session={session} />, [session]);
		await Promise.resolve();
		expect(screen.queryByRole("button", { name: "Continue in cloud" })).not.toBeInTheDocument();
	});
});
