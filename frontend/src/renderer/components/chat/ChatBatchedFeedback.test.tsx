import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { chatFixture } from "../../lib/chat-fixture";
import { renderChat as render } from "../../test/render-chat";
import { ChatWorkspace } from "./ChatWorkspace";

const at = (second: number) => `2026-12-12T10:00:${String(second).padStart(2, "0")}Z`;
const comment = (id: string, turnId: string, sequence: number, file: string) => ({
	kind: "message" as const, id, turnId, sequence, revision: 0, role: "user" as const, origin: "automation" as const, streaming: false, createdAt: at(sequence),
	clientMessageId: `review-feedback:${id}`,
	text: `The following 1 unresolved review comment(s) are on PR #5 as of just now.\n\n1. ${file}:1 (@alice):\nfix this\n   Thread ID: T-${id}\n\nAddress each comment and push fixes.\nPR: https://github.com/acme/shop/pull/5`,
});

// A turn the queue drained carries the user's typed message first (it leads the
// batch) and AO's PR feedback with it: the bubble, then one collapsed row.
describe("PR feedback sent with the user's message", () => {
	it("draws the user's message, then the comments that went with it as one row", () => {
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					latestSequence: 11,
					turns: [{ id: "leader", state: "running", providerTurnId: "p1", requestedAt: at(0), startedAt: at(1) }],
					items: [
						{ kind: "message", id: "typed", turnId: "leader", sequence: 9, revision: 0, role: "user", origin: "human", text: "please also bump the version", streaming: false, createdAt: at(9) },
						comment("c2", "f2", 10, "b.go"),
						comment("c3", "f3", 11, "c.go"),
					],
					batchedDeliveries: [{ turnId: "f2", deliveredWithTurnId: "leader" }, { turnId: "f3", deliveredWithTurnId: "leader" }],
				}}
			/>,
		);
		const typed = screen.getByText("please also bump the version");
		const rows = screen.getAllByTestId("pull-request-feedback");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toHaveTextContent("2 comments from alice on #5");
		expect(typed.compareDocumentPosition(rows[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});
});
