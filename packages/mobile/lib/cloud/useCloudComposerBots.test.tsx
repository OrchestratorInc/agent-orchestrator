import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import type { ComposerBot } from "../chat/botMentions";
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
});
