import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "../ui/tooltip";
import { ChatWorkspace } from "./ChatWorkspace";
import { toSnapshot } from "./CloudSessionChatSurface";
const session = { id: "s1", workspaceId: "p", workspaceName: "p", title: "t", provider: "claude-code", kind: "worker", mode: "chat", status: "idle", runtimeConnected: true, updatedAt: "2026-09-22T00:00:00Z", prs: [] } as never;
const words = "Stopped 1 background task: background work can run for up to 2 hours after the last message.";
const ev = (sequence: number, type: string, payload: Record<string, unknown>, at = "2026-10-01T00:00:0" + (sequence % 10) + "Z") => ({ sessionId: "s1", sequence, type, payload, createdAt: at }) as never;
const notice = { id: "background_work_limit", kind: "system", status: "completed", summary: words, detail: { event: "approval_mode.substituted", code: "background_work_limit" } };
const turnId = "11111111-1111-4111-8111-111111111111";
const events = [
	ev(1, "chat.user_message", { text: "watch CI", turnId }),
	ev(2, "chat.turn_started", { turnId, attempt: 1 }),
	ev(3, "chat.activity", { turnId, attempt: 1, activity: { id: "c1", kind: "command", status: "completed", summary: "npm test", detail: { command: "npm test" } } }),
	ev(4, "chat.assistant_delta", { turnId, attempt: 1, text: "I am watching CI.", stream: "stdout" }),
	ev(5, "chat.turn_completed", { turnId, attempt: 1 }),
	ev(6, "chat.activity", { turnId, attempt: 1, activity: notice }, "2026-10-01T02:00:06Z"),
	ev(7, "chat.activity", { turnId, attempt: 1, activity: notice }, "2026-10-01T02:00:07Z"),
];
it("desktop", () => {
	const snapshot = toSnapshot(session, events as never);
	console.log(JSON.stringify(snapshot.items.map((i: any) => [i.kind, i.summary ?? i.text])), JSON.stringify((snapshot as any).turns ?? (snapshot as any).activeTurn));
	const { container } = render(<TooltipProvider><ChatWorkspace snapshot={snapshot} /></TooltipProvider>);
	console.log("DOM:", container.textContent);
	expect(screen.queryAllByText(words)).toHaveLength(1);
	const el = screen.getByText(words);
	require("fs").writeFileSync("/tmp/dom.txt", container.textContent + "\n" + (() => { let r = [], n: any = el; for (let i = 0; i < 14 && n; i++, n = n.parentElement) r.push(n.tagName + " " + n.className + " h=" + n.getAttribute("aria-hidden") + " " + (n.style?.cssText ?? "")); return r.join("\n"); })());
});
