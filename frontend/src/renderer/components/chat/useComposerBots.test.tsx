import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it } from "vitest";
import { workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import { useComposerBots } from "./useComposerBots";

const orchestrator = (id: string, createdAt: string, over: object = {}) => ({ id, kind: "orchestrator", status: "idle", createdAt, updatedAt: createdAt, ...over });
const ended = { status: "terminated", isTerminated: true };
const movedTo = { orgId: "org", sessionId: "c1" };
const project = (id: string, sessions: object[]) => ({ id, name: id, path: `/code/${id}`, sessions, identity: { name: id, color: "blue", setUp: true, nameSet: true } });

it("offers the other orchestrators of this computer, without those that moved away", () => {
	const client = new QueryClient();
	client.setQueryData(workspaceQueryKeyForHost(undefined), [
		project("me", [orchestrator("m1", "2026-12-25T01:00:00Z")]),
		project("here", [orchestrator("h1", "2026-12-25T01:00:00Z")]),
		project("ended", [orchestrator("e1", "2026-12-25T01:00:00Z", ended)]),
		project("in-cloud", [orchestrator("c1", "2026-12-25T01:00:00Z", ended), orchestrator("c2", "2026-12-25T02:00:00Z", { ...ended, movedTo })]),
		project("back", [orchestrator("b1", "2026-12-25T01:00:00Z", { ...ended, movedTo }), orchestrator("b2", "2026-12-25T02:00:00Z")]),
	]);
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	const { result } = renderHook(() => useComposerBots("me", true), { wrapper });
	expect(result.current?.map((bot) => bot.id)).toEqual(["here", "ended", "back"]);
});
