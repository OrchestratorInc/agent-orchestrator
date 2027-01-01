import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import type { ComposerBot } from "../chat/botMentions";
import { createCloudClient } from "./client";
import { useCloudComposerBots } from "./useCloudComposerBots";

describe("the orchestrators a Cloud chat can mention", () => {
	it("are the ones Cloud lists for this chat, read only when it offers them", async () => {
		const listMentionCandidates = vi.fn(async (_orgId: string, sessionId: string) => {
			if (sessionId === "denied") throw new Error("403");
			return { people: [], teams: [], orchestrators: sessionId === "none" ? undefined : [{ projectId: `p-${sessionId}`, name: "Nova", look: "violet" }] };
		});
		const client = { listMentionCandidates } as unknown as Parameters<typeof useCloudComposerBots>[0];
		let bots: readonly ComposerBot[] | undefined;
		function Chat({ session, enabled = true }: { session: string; enabled?: boolean }) {
			bots = useCloudComposerBots(client, "org", session, enabled);
			return null;
		}
		let renderer: ReactTestRenderer | undefined;
		const show = (session: string, enabled?: boolean) => act(async () => {
			const chat = <Chat session={session} enabled={enabled} />;
			if (renderer) renderer.update(chat);
			else renderer = create(chat);
		});
		await show("a", false);
		expect(bots).toBeUndefined();
		expect(listMentionCandidates).not.toHaveBeenCalled();
		await show("a");
		expect(bots).toEqual([{ projectId: "p-a", name: "Nova", look: "violet" }]);
		// Another chat never shows the last one's list, even when it can't read its own.
		await show("denied");
		expect(bots).toBeUndefined();
		await show("none");
		expect(bots).toBeUndefined();
		await act(async () => renderer!.unmount());
	});

	it("have names that tell apart a private and a shared one called the same", async () => {
		const client = { listMentionCandidates: async () => ({ orchestrators: [
			{ projectId: "3f2a91bc-1", name: "Nova", look: "violet" }, { projectId: "77d0e4aa-2", name: "nova", look: "blue" }, { projectId: "p-3", name: "Atlas", look: "red" },
			{ projectId: "c4d5e6f7-4", name: "Nova (3f2a91bc)", look: "green" },
		] }) } as unknown as Parameters<typeof useCloudComposerBots>[0];
		let bots: readonly ComposerBot[] | undefined;
		function Chat() {
			bots = useCloudComposerBots(client, "org", "chat", true);
			return null;
		}
		let renderer: ReactTestRenderer | undefined;
		await act(async () => { renderer = create(<Chat />); });
		expect(bots?.map(({ projectId, name, sharedName }) => [projectId, name, sharedName])).toEqual([
			["3f2a91bc-1", "Nova (3f2a91bc)", "Nova"], ["77d0e4aa-2", "nova (77d0e4aa)", "nova"], ["p-3", "Atlas", undefined],
			// A name made to look like another's words keeps its own.
			["c4d5e6f7-4", "Nova (3f2a91bc) (c4d5e6f7)", "Nova (3f2a91bc)"],
		]);
		await act(async () => renderer!.unmount());
	});

	it("are all of them, not only the first", async () => {
		const orchestrators = Array.from({ length: 11 }, (_, index) => ({ projectId: `p-${index}`, name: `Nova ${index}`, look: "violet" }));
		// Cloud lists as many as the request's limit, which is 10 when it names none.
		const fetch = (async (url: string) => new Response(
			JSON.stringify({ people: [], teams: [], orchestrators: orchestrators.slice(0, Number(new URL(url).searchParams.get("limit") ?? 10)) }),
			{ status: 200, headers: { "Content-Type": "application/json" } },
		)) as unknown as typeof globalThis.fetch;
		const client = createCloudClient({ baseUrl: "https://api.example.test/", getToken: async () => "token", newKey: () => "key", fetch });
		let bots: readonly ComposerBot[] | undefined;
		function Chat() {
			bots = useCloudComposerBots(client, "org", "chat", true);
			return null;
		}
		let renderer: ReactTestRenderer | undefined;
		await act(async () => { renderer = create(<Chat />); });
		await vi.waitFor(() => expect(bots).toEqual(orchestrators));
		await act(async () => renderer!.unmount());
	});
});
