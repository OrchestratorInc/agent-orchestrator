import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useArtifactPageEdits } from "./useArtifactPageEdits";

const file = vi.hoisted(() => ({ content: "", version: 0 }));

vi.mock("./useSessionWorkspaceFiles", () => ({
	fetchArtifactSource: async () => ({ content: file.content, fingerprint: `v${file.version}` }),
	updateSessionArtifactFile: async ({ content, expectedFileFingerprint }: { content: string; expectedFileFingerprint: string }) => {
		if (expectedFileFingerprint !== `v${file.version}`) throw new Error("stale");
		file.content = content;
		file.version += 1;
		return { fileFingerprint: `v${file.version}` };
	},
}));

beforeEach(() => {
	file.content = "page";
	file.version = 1;
});

it("adds a rebased change to the agent's newer file, and never undoes the agent's part", async () => {
	const { result, rerender } = renderHook(({ revision }) => useArtifactPageEdits({ path: "a.html", revision, sessionId: "s" }), { initialProps: { revision: "r1" } });
	const add = (text: string, rebase?: "adopt") => act(async () => {
		result.current.change({ apply: (source) => `${source}${text}`, rebase, shown: () => true, onRefused: () => undefined });
	});
	act(() => result.current.hold());
	await waitFor(() => expect(result.current.content).toBe("page"));
	await add("+mine");
	await waitFor(() => expect(file.content).toBe("page+mine"));

	act(() => result.current.setTyping(true));
	file.content = "agent";
	file.version += 1;
	rerender({ revision: "r2" });
	await waitFor(() => expect(result.current.content).toBe("agent"));
	await add("+one", "adopt");
	await waitFor(() => expect(file.content).toBe("agent+one"));

	act(() => result.current.setTyping(false));
	await add("+two");
	await waitFor(() => expect(file.content).toBe("agent+one+two"));

	for (let times = 0; times < 4; times += 1) await act(async () => result.current.stepHistory(false));
	await waitFor(() => expect(file.content).toBe("agent"));
});
