import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonSessionSender, MaybeSentError } from "./ArtifactChatDock";

const post = vi.fn();
vi.mock("../../lib/host-clients", () => ({ clientForSessionHost: () => ({ POST: post }) }));

describe("daemonSessionSender", () => {
	afterEach(() => post.mockReset());

	it("tells a send with no answer, or one failed past the daemon's checks, from one the daemon refused", async () => {
		const send = daemonSessionSender("sess-1", undefined, "failed");
		post.mockRejectedValueOnce(new TypeError("Failed to fetch"));
		await expect(send("hi")).rejects.toBeInstanceOf(MaybeSentError);
		post.mockResolvedValueOnce({ error: { code: "INTERNAL", message: "boom" }, response: { status: 500 } });
		await expect(send("hi")).rejects.toBeInstanceOf(MaybeSentError);
		post.mockResolvedValueOnce({ error: { code: "SESSION_NOT_FOUND", message: "No such session." }, response: { status: 404 } });
		const refused = await send("hi").catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(Error);
		expect(refused).not.toBeInstanceOf(MaybeSentError);
		post.mockResolvedValueOnce({ data: { ok: true }, response: { status: 200 } });
		await expect(send("hi")).resolves.toBeUndefined();
	});
});
